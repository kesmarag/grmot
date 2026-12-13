//! GRMOT for the browser (webapp/): a thin C-ABI layer over the GRMOT core
//! (`grmot::fault::FaultModel`, the same code as the Python package).
//!
//! JavaScript passes every input as one array of f64 written into the module
//! memory (`alloc`), calls a function, and reads the result array
//! (`result_ptr` / `result_len`) or the error message (`error_ptr` /
//! `error_len`, UTF-8).  No other tool (wasm-bindgen) is needed.
//!
//! Input layout (all f64):
//!
//! * model `M`: dip, strike, rake (rad), x, y, z of the reference point (km),
//!   df, fmax, max_nx, max_ny, Lx, Ly, decay, kmin, vmin (<= 0: automatic),
//!   n_layers, then n_layers x (rho, alpha, beta, h)
//! * sources `S`: n, then per sub-fault: L, W, xi, eta, vr, theta, n_stf,
//!   n_stf x (t, slip)
//! * receivers `R`: n, then n x (x, y)
//!
//! The work of one simulation can be shared among several Web Workers: each
//! calls [`spectra`] for some of the frequencies, and the receivers are then
//! shared for [`synthesize`].
//!
//! Built by `webapp/podman_build.sh` (or `webapp/build_wasm.sh`) into
//! `webapp/web/grmot.wasm`.

// the library of the `grmot` crate is called `_core` (the Python module name)
use _core::fault::{FaultModel, SubFault};
use num_complex::Complex64 as C64;
use std::cell::RefCell;

thread_local! {
    static RESULT: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    static ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

struct Reader<'a> {
    v: &'a [f64],
    i: usize,
}

impl<'a> Reader<'a> {
    fn f(&mut self) -> Result<f64, String> {
        let x = *self.v.get(self.i).ok_or("input array too short")?;
        self.i += 1;
        Ok(x)
    }
    fn n(&mut self) -> Result<usize, String> {
        let x = self.f()?;
        if !(x >= 0.0 && x.fract() == 0.0 && x < 1e9) {
            return Err(format!("expected a count, got {x}"));
        }
        Ok(x as usize)
    }
    fn model(&mut self) -> Result<FaultModel, String> {
        let angles = (self.f()?, self.f()?, self.f()?);
        let loc = (self.f()?, self.f()?, self.f()?);
        let fpars = (self.f()?, self.f()?);
        let conf = (self.f()? as i64, self.f()? as i64, self.f()?, self.f()?, self.f()?);
        let kmin = self.f()?;
        let vmin = self.f()?;
        let nl = self.n()?;
        let mut medium = Vec::with_capacity(nl);
        for _ in 0..nl {
            medium.push((self.f()?, self.f()?, self.f()?, self.f()?));
        }
        FaultModel::new(
            angles,
            loc,
            fpars,
            &medium,
            conf,
            kmin,
            if vmin > 0.0 { Some(vmin) } else { None },
        )
    }
    fn sources(&mut self) -> Result<Vec<SubFault>, String> {
        let n = self.n()?;
        let mut out = Vec::with_capacity(n);
        for _ in 0..n {
            let (length, width, xi, eta, vr, theta) =
                (self.f()?, self.f()?, self.f()?, self.f()?, self.f()?, self.f()?);
            let ns = self.n()?;
            let mut stf = Vec::with_capacity(ns);
            for _ in 0..ns {
                stf.push((self.f()?, self.f()?));
            }
            out.push(SubFault { length, width, xi, eta, vr, theta, stf });
        }
        Ok(out)
    }
    fn receivers(&mut self) -> Result<Vec<(f64, f64)>, String> {
        let n = self.n()?;
        (0..n).map(|_| Ok((self.f()?, self.f()?))).collect()
    }
    fn indices(&mut self) -> Result<Vec<usize>, String> {
        let n = self.n()?;
        (0..n).map(|_| self.n()).collect()
    }
    fn end(&self) -> Result<(), String> {
        if self.i != self.v.len() {
            return Err(format!("{} unread input values", self.v.len() - self.i));
        }
        Ok(())
    }
}

fn run(ptr: *const f64, len: usize, f: impl FnOnce(&mut Reader) -> Result<Vec<f64>, String>) -> i32 {
    // SAFETY: JavaScript wrote `len` f64 values at `ptr`, a buffer from `alloc`.
    let v = unsafe { std::slice::from_raw_parts(ptr, len) };
    let mut r = Reader { v, i: 0 };
    match f(&mut r).and_then(|out| r.end().map(|_| out)) {
        Ok(out) => {
            RESULT.with(|x| *x.borrow_mut() = out);
            0
        }
        Err(e) => {
            ERROR.with(|x| *x.borrow_mut() = e);
            1
        }
    }
}

/// Room for `n` f64 values; free it with [`dealloc`].
#[no_mangle]
pub extern "C" fn alloc(n: usize) -> *mut f64 {
    let mut v = vec![0.0f64; n];
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// Free a buffer from [`alloc`].
///
/// # Safety
/// `ptr` and `n` must come from one call of [`alloc`].
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut f64, n: usize) {
    drop(Vec::from_raw_parts(ptr, n, n));
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const f64 {
    RESULT.with(|x| x.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    RESULT.with(|x| x.borrow().len())
}

/// Free the memory of the last result.
#[no_mangle]
pub extern "C" fn result_clear() {
    RESULT.with(|x| *x.borrow_mut() = Vec::new());
}

#[no_mangle]
pub extern "C" fn error_ptr() -> *const u8 {
    ERROR.with(|x| x.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn error_len() -> usize {
    ERROR.with(|x| x.borrow().len())
}

/// `M S` -> `[n_freq, M0 (N m), n_pieces, n_pieces x (source, layer, length)]`:
/// the seismic moment with the rigidity of each layer and how the
/// sub-faults are split at the interfaces.
#[no_mangle]
pub extern "C" fn info(ptr: *const f64, len: usize) -> i32 {
    run(ptr, len, |r| {
        let m = r.model()?;
        let s = r.sources()?;
        m.check_sources(&s)?;
        let split = m.split_info(&s);
        let mut out = vec![m.n_freq() as f64, m.seismic_moment(&s), split.len() as f64];
        for (i, l, len) in split {
            out.extend([i as f64, l as f64, len]);
        }
        Ok(out)
    })
}

/// `M S R [n, k_1 .. k_n]` -> displacement spectra at the frequencies
/// f = k df: `n x n_receivers x (re x, im x, re y, im y, re z, im z)`.
#[no_mangle]
pub extern "C" fn spectra(ptr: *const f64, len: usize) -> i32 {
    run(ptr, len, |r| {
        let mut m = r.model()?;
        let s = r.sources()?;
        let rec = r.receivers()?;
        let idx = r.indices()?;
        m.keep_frequencies(&idx)?;
        let sp = m.spectra(&s, &rec)?;
        let mut out = Vec::with_capacity(idx.len() * rec.len() * 6);
        for per_f in &sp {
            for u in per_f {
                for c in u {
                    out.extend([c.re, c.im]);
                }
            }
        }
        Ok(out)
    })
}

/// `M [n_rec, n_samples, taper] spectra` (all frequencies, layout of
/// [`spectra`]) -> traces `n_rec x 9 x n_samples` (displacement, velocity,
/// acceleration; x north, y east, z up), as `FaultModel::simulate`.
#[no_mangle]
pub extern "C" fn synthesize(ptr: *const f64, len: usize) -> i32 {
    run(ptr, len, |r| {
        let m = r.model()?;
        let nrec = r.n()?;
        let ns = r.n()?;
        let taper = r.f()?;
        let nf = m.n_freq();
        let mut sp = Vec::with_capacity(nf);
        for _ in 0..nf {
            let mut per_f = Vec::with_capacity(nrec);
            for _ in 0..nrec {
                let mut u = [C64::new(0.0, 0.0); 3];
                for c in u.iter_mut() {
                    *c = C64::new(r.f()?, r.f()?);
                }
                per_f.push(u);
            }
            sp.push(per_f);
        }
        m.synthesize(&sp, nrec, ns, taper)
    })
}

/// `M S R [n_samples, taper]` -> the whole simulation in one call (one
/// thread): same output as [`synthesize`].
#[no_mangle]
pub extern "C" fn simulate(ptr: *const f64, len: usize) -> i32 {
    run(ptr, len, |r| {
        let m = r.model()?;
        let s = r.sources()?;
        let rec = r.receivers()?;
        let ns = r.n()?;
        let taper = r.f()?;
        m.simulate(&s, &rec, ns, taper)
    })
}
