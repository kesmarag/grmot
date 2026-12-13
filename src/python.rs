//! Python bindings (feature "python", on by default): the `grmot._core`
//! extension module.  The public, documented Python API lives in
//! `grmot/fault.py`, which wraps [`FaultCore`] and converts the raw output
//! buffer to NumPy arrays.

use crate::fault::{point_source_spectrum, FaultModel, SubFault};
use crate::layered::{surface_response, Layer};
use num_complex::Complex64 as C64;
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::PyByteArray;

type SourceTuple = ((f64, f64, f64, f64, f64, f64), Vec<(f64, f64)>);

fn to_subfaults(sources: Vec<SourceTuple>) -> Vec<SubFault> {
    sources
        .into_iter()
        .map(|((length, width, xi, eta, vr, theta), stf)| SubFault {
            length,
            width,
            xi,
            eta,
            vr,
            theta,
            stf,
        })
        .collect()
}

/// Low-level fault object. Use `grmot.Fault` instead.
#[pyclass(module = "grmot._core")]
struct FaultCore {
    model: FaultModel,
}

#[pymethods]
impl FaultCore {
    #[new]
    #[pyo3(signature = (angles, loc, fpars, medium, conf, kmin=6.0, vmin=None))]
    fn new(
        angles: (f64, f64, f64),
        loc: (f64, f64, f64),
        fpars: (f64, f64),
        medium: Vec<(f64, f64, f64, f64)>,
        conf: (i64, i64, f64, f64, f64),
        kmin: f64,
        vmin: Option<f64>,
    ) -> PyResult<Self> {
        let model = FaultModel::new(angles, loc, fpars, &medium, conf, kmin, vmin)
            .map_err(PyValueError::new_err)?;
        Ok(FaultCore { model })
    }

    /// Returns (bytearray of float64 with shape (n_rec, 9, n_samples), n_rec, n_samples).
    fn simulate<'py>(
        &self,
        py: Python<'py>,
        sources: Vec<SourceTuple>,
        receivers: Vec<(f64, f64)>,
        n_samples: usize,
        taper: f64,
    ) -> PyResult<(Bound<'py, PyByteArray>, usize, usize)> {
        let srcs = to_subfaults(sources);
        let nrec = receivers.len();
        let out = py
            .allow_threads(|| self.model.simulate(&srcs, &receivers, n_samples, taper))
            .map_err(PyValueError::new_err)?;
        // SAFETY: reinterpreting an f64 slice as bytes is always valid.
        let bytes = unsafe { std::slice::from_raw_parts(out.as_ptr() as *const u8, out.len() * 8) };
        Ok((PyByteArray::new(py, bytes), nrec, n_samples))
    }

    /// Check sources without simulating (raises ValueError on problems).
    fn check_sources(&self, sources: Vec<SourceTuple>) -> PyResult<()> {
        self.model
            .check_sources(&to_subfaults(sources))
            .map_err(PyValueError::new_err)
    }

    /// Seismic moment (N m) using the shear modulus of each layer.
    fn seismic_moment(&self, sources: Vec<SourceTuple>) -> PyResult<f64> {
        let srcs = to_subfaults(sources);
        self.model
            .check_sources(&srcs)
            .map_err(PyValueError::new_err)?;
        Ok(self.model.seismic_moment(&srcs))
    }

    /// Layer index of every piece of every sub-fault: list of
    /// (source index, layer, down-dip length of the piece).
    fn source_layers(&self, sources: Vec<SourceTuple>) -> PyResult<Vec<(usize, usize, f64)>> {
        let srcs = to_subfaults(sources);
        self.model
            .check_sources(&srcs)
            .map_err(PyValueError::new_err)?;
        Ok(self.model.split_info(&srcs))
    }

    /// Compute the kernels of the given source layers in advance.
    fn precompute(&self, py: Python<'_>, layers: Vec<usize>) -> PyResult<()> {
        py.allow_threads(|| self.model.precompute(&layers))
            .map_err(PyValueError::new_err)
    }

    fn times(&self, n_samples: usize) -> Vec<f64> {
        self.model.times(n_samples)
    }

    #[getter]
    fn frequencies(&self) -> Vec<f64> {
        self.model.freqs.iter().map(|f| f.f).collect()
    }

    /// (nx, ny) wavenumber half-sizes used at each frequency.
    #[getter]
    fn grid_sizes(&self) -> Vec<(usize, usize)> {
        self.model.freqs.iter().map(|f| (f.nx, f.ny)).collect()
    }

    #[getter]
    fn z_halfspace(&self) -> f64 {
        self.model.z_hs()
    }

    /// Depths of the interfaces (km).
    #[getter]
    fn interfaces(&self) -> Vec<f64> {
        self.model.z_top[1..].to_vec()
    }

    #[getter]
    fn cache_bytes(&self) -> usize {
        self.model.cache_bytes()
    }

    #[getter]
    fn cached_layers(&self) -> Vec<usize> {
        self.model.cached_layers()
    }

    /// Unit vectors of the fault plane as columns (down-dip, anti-strike, normal).
    #[getter]
    fn frame(&self) -> [[f64; 3]; 3] {
        self.model.frame
    }
}

/// Surface response of a layered half-space for a source in the half-space
/// (for testing): ((Q00, Q01, Q10, Q11), Q_sh).
#[pyfunction]
fn _surface_response(
    medium: Vec<(f64, f64, f64, f64)>,
    w: C64,
    k: f64,
) -> ((C64, C64, C64, C64), C64) {
    let layers: Vec<Layer> = medium
        .iter()
        .map(|&(rho, alpha, beta, h)| Layer {
            rho,
            alpha,
            beta,
            h,
        })
        .collect();
    let (q, sh) = surface_response(&layers, w, k * k);
    ((q.0[0][0], q.0[0][1], q.0[1][0], q.0[1][1]), sh)
}

/// Surface displacement (north, east, up) of one wavenumber component of a
/// point source (unit slip x area) at depth z0 (for testing).
#[pyfunction]
fn _point_source_spectrum(
    angles: (f64, f64, f64),
    medium: Vec<(f64, f64, f64, f64)>,
    z0: f64,
    w: C64,
    kx: f64,
    ky: f64,
) -> PyResult<(C64, C64, C64)> {
    let u = point_source_spectrum(angles, &medium, z0, w, kx, ky).map_err(PyValueError::new_err)?;
    Ok((u[0], u[1], u[2]))
}

#[pymodule]
fn _core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<FaultCore>()?;
    m.add_function(wrap_pyfunction!(_surface_response, m)?)?;
    m.add_function(wrap_pyfunction!(_point_source_spectrum, m)?)?;
    m.add("__version__", env!("CARGO_PKG_VERSION"))?;
    Ok(())
}
