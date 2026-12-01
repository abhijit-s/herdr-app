//! HERDR: process-wide frame counters, read by the app's bench file
//! (`HERDR_APP_BENCH`). Relaxed atomics, so counting costs nothing that shows.

use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

/// Frames sent to the GPU, drawn or not.
pub static PRESENTS: AtomicU64 = AtomicU64::new(0);
/// Times a window's paused display link resumed (macOS).
pub static LINK_STARTS: AtomicU64 = AtomicU64::new(0);

/// Counts one present.
pub fn presented() {
    PRESENTS.fetch_add(1, Relaxed);
}

/// Counts one display link start.
pub fn link_started() {
    LINK_STARTS.fetch_add(1, Relaxed);
}
