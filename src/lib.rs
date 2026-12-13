//! GRMOT core (Rust): the discrete-wavenumber engine.
//!
//! * [`fault`]: kinematic finite faults in a layered half-space
//!   ([`fault::FaultModel`]);
//! * [`layered`]: generalized reflection / transmission coefficients;
//! * [`linalg`]: small complex matrices.
//!
//! With the default feature `python` the crate is also the Python extension
//! module `grmot._core` (see `python.rs`).  Without it (`default-features =
//! false`) it is a plain Rust library, e.g. for the WebAssembly build of
//! grmot-webapp.

// `!(x > 0.0)` is used on purpose in input validation: unlike `x <= 0.0` it
// also rejects NaN.  Index loops mirror the mathematical notation of the
// wavenumber grids, and `(i + 1) / 2` is the full-grid -> quadrant index map.
#![allow(
    clippy::neg_cmp_op_on_partial_ord,
    clippy::needless_range_loop,
    clippy::manual_div_ceil
)]

pub mod fault;
pub mod layered;
pub mod linalg;

#[cfg(feature = "python")]
mod python;
