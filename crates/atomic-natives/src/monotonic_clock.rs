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
	use super::{monotonic_clock_ms, read_ms};
	use std::time::{Duration, Instant};

	/// Two readings a known interval apart differ by that interval, as `Instant` measures it.
	fn assert_counts_milliseconds(read: impl Fn() -> f64) {
		let started = Instant::now();
		let first = read();
		std::thread::sleep(Duration::from_millis(50));
		let second = read();
		let elapsed = started.elapsed().as_secs_f64() * 1000.0;
		assert!(first > 0.0, "{first}");
		assert!(second >= first + 49.0, "{first} then {second}");
		assert!(second - first <= elapsed + 1.0, "{first} then {second}, {elapsed} ms elapsed");
	}

	#[test]
	fn counts_milliseconds_and_never_moves_back() {
		assert_counts_milliseconds(|| read_ms().unwrap());
		assert_counts_milliseconds(|| monotonic_clock_ms().unwrap());
	}

	/// Linux counts from boot: `/proc/uptime` reads the same clock, in seconds.
	#[cfg(target_os = "linux")]
	#[test]
	fn counts_from_boot_on_linux() {
		let uptime: f64 = std::fs::read_to_string("/proc/uptime")
			.unwrap()
			.split_whitespace()
			.next()
			.unwrap()
			.parse()
			.unwrap();
		let now = monotonic_clock_ms().unwrap();
		assert!((now - uptime * 1000.0).abs() < 2000.0, "{now} ms, uptime {uptime} s");
	}
}
