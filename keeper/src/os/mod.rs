//! The operating-system layer: every call that differs between Unix and
//! Windows lives behind this module, so the server and record keep one logic.
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;
