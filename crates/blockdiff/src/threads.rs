//! The threads Atomic's background CPU work runs on, such as a save's block hashing and its secret scan: how many a job
//! starts, and the below-normal priority each of them runs at.

/// The CPUs the process may use: [`std::thread::available_parallelism`], which follows its CPU affinity and, on Linux,
/// its cgroup CPU quota, or 1 when the system can't tell.
pub fn available_cpus() -> usize {
	std::thread::available_parallelism().map_or(1, usize::from)
}

/// How many threads a job splits `units` pieces of work over: `requested`, or `available` (the CPUs the process may
/// use) when there is no request. Never more than `available`, never more than `units` when there is any work, and
/// never fewer than one, so a job with no work still gets one thread.
pub fn worker_threads(requested: Option<usize>, units: u64, available: usize) -> usize {
	requested
		.unwrap_or(available)
		.min(available)
		.min(usize::try_from(units).unwrap_or(usize::MAX))
		.max(1)
}

/// Lowers the calling thread's scheduling priority below normal, so that background work leaves the CPU to the
/// engine's own threads whenever both want it: nice 10 on Linux, the utility quality of service on macOS, and
/// `THREAD_PRIORITY_BELOW_NORMAL` on Windows. Best effort: where the system refuses, the priority stays as it was.
pub fn lower_thread_priority() {
	#[cfg(target_os = "linux")]
	// SAFETY: `setpriority` with this thread's id changes only this thread's nice value.
	unsafe {
		let tid = libc::syscall(libc::SYS_gettid) as libc::id_t;
		libc::setpriority(libc::PRIO_PROCESS, tid, 10);
	}
	#[cfg(target_vendor = "apple")]
	// SAFETY: sets the quality of service of the calling thread only.
	unsafe {
		libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
	}
	#[cfg(windows)]
	// SAFETY: `GetCurrentThread` returns a pseudo-handle to the calling thread, valid for this call.
	unsafe {
		use windows_sys::Win32::System::Threading::{
			GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
		};
		SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_job_uses_every_cpu_by_default_and_never_more_than_the_cpus_or_its_units() {
		assert_eq!(worker_threads(None, 1000, 8), 8);
		assert_eq!(worker_threads(Some(3), 1000, 8), 3);
		// A cap above what the process may use doesn't add threads.
		assert_eq!(worker_threads(Some(64), 1000, 8), 8);
		assert_eq!(worker_threads(Some(usize::MAX), u64::MAX, 8), 8);
		assert_eq!(worker_threads(None, 3, 8), 3);
		assert_eq!(worker_threads(Some(64), 0, 8), 1);
	}
}
