//! The system's monotonic clock, which every process of a boot reads alike. Under Bun, JavaScript's own monotonic
//! clocks (`process.hrtime`, `performance.now`) count from the process's start, so a reading one process records can't
//! be compared with one another process takes.

use napi_derive::napi;

/// Milliseconds on the system's monotonic clock: Linux `CLOCK_BOOTTIME`, macOS `CLOCK_MONOTONIC`, Windows interrupt
/// time. It counts from boot, keeps counting while the machine sleeps, never steps when the wall clock is set, and is
/// the same in every process of this boot.
#[napi(js_name = "monotonicClockMs")]
pub fn monotonic_clock_ms() -> napi::Result<f64> {
	read_ms().map_err(|error| napi::Error::new(napi::Status::GenericFailure, error))
}

#[cfg(target_os = "linux")]
fn read_ms() -> Result<f64, String> {
	clock_ms(libc::CLOCK_BOOTTIME)
}

#[cfg(all(unix, not(target_os = "linux")))]
fn read_ms() -> Result<f64, String> {
	clock_ms(libc::CLOCK_MONOTONIC)
}

#[cfg(unix)]
fn clock_ms(clock: libc::clockid_t) -> Result<f64, String> {
	let mut now = libc::timespec { tv_sec: 0, tv_nsec: 0 };
	// SAFETY: `now` is a valid, writable timespec for the duration of the call.
	if unsafe { libc::clock_gettime(clock, &mut now) } != 0 {
		return Err(format!("clock_gettime failed: {}", std::io::Error::last_os_error()));
	}
	Ok(now.tv_sec as f64 * 1000.0 + now.tv_nsec as f64 / 1_000_000.0)
}

#[cfg(windows)]
fn read_ms() -> Result<f64, String> {
	let mut hundred_ns: u64 = 0;
	// SAFETY: `hundred_ns` is a valid, writable u64 for the duration of the call.
	unsafe {
		windows_sys::Win32::System::WindowsProgramming::QueryInterruptTimePrecise(&mut hundred_ns)
	};
	Ok(hundred_ns as f64 / 10_000.0)
}

#[cfg(test)]
mod tests {
	use super::read_ms;

	#[test]
	fn never_moves_back() {
		let first = read_ms().unwrap();
		std::thread::sleep(std::time::Duration::from_millis(5));
		let second = read_ms().unwrap();
		assert!(first > 0.0);
		assert!(second >= first + 4.0, "{first} then {second}");
	}
}
