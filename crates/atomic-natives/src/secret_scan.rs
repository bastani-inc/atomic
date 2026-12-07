//! Finds listed secret values in a disk image: every encoded form of every value in one pass over each range.
//!
//! The caller lists the byte patterns to look for (every form of every value), the parts of the image to read, and the
//! ranges a save or a publish would upload. One Aho-Corasick automaton finds every pattern in a single read of each
//! part, so the cost of a scan doesn't grow with the number of patterns. A match counts when it, widened by its
//! pattern's `edge` on both sides, overlaps an uploaded byte: a form that leaves out the encoded characters it shares
//! with its neighbours is widened by what it left out. The parts are read in 8 MiB windows on up to 8 threads of the
//! scan's own, one fewer than the machine's cores, each of which asks the operating system for below-normal priority so
//! the scan gives way to other work; the call waits for them on Tokio's blocking pool like the blockdiff bindings. The
//! result is the counted match that starts first.

use std::fs::File;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use aho_corasick::AhoCorasick;
use blockdiff::{BlockdiffError, dup_target_fd};
use napi::bindgen_prelude::{Buffer, Env, JsObjectValue, PromiseRaw, ToNapiValue, Unknown};
use napi_derive::napi;

use crate::task::CancelToken;

/// How much of the image one read covers, besides the overlap with the next read.
const SCAN_WINDOW_BYTES: u64 = 8 * 1024 * 1024;
/// The most threads one scan reads and matches on, each with its own window buffer.
const MAX_SCAN_THREADS: usize = 8;

/// How many threads a scan reads and matches on, on a machine with `cores` cores: one fewer than that, leaving room for
/// other work, at most `MAX_SCAN_THREADS` and at least one.
fn scan_threads(cores: usize) -> usize {
	cores.saturating_sub(1).clamp(1, MAX_SCAN_THREADS)
}

/// Asks the operating system to run the calling thread below normal priority, so the scan gives way to other work: its
/// nice value up by 10 (to 19 at most) on Linux, where each thread has its own; the utility QoS class on macOS;
/// `THREAD_PRIORITY_BELOW_NORMAL` on Windows; nothing elsewhere. Best effort: if the operating system refuses, the
/// thread keeps the priority it had. Only a thread that ends with the scan calls it, since an unprivileged Linux thread
/// can't take its nice value back down.
fn lower_thread_priority() {
	#[cfg(target_os = "linux")]
	// SAFETY: with `who` 0, getpriority and setpriority read and set the calling thread's nice value (Linux keeps one per
	// thread; no gettid, which the glibc the release links against doesn't have); errno is this thread's own.
	unsafe {
		*libc::__errno_location() = 0;
		let nice = libc::getpriority(libc::PRIO_PROCESS, 0);
		if nice != -1 || *libc::__errno_location() == 0 {
			libc::setpriority(libc::PRIO_PROCESS, 0, (nice + 10).min(19));
		}
	}
	#[cfg(target_vendor = "apple")]
	// SAFETY: sets only the calling thread's QoS class.
	unsafe {
		libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
	}
	#[cfg(windows)]
	// SAFETY: GetCurrentThread is a pseudo-handle to the calling thread; nothing needs closing.
	unsafe {
		use windows_sys::Win32::System::Threading::{
			GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
		};
		SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
	}
}
/// How many matches a window reports between two checks of the scan's signal.
const MATCHES_PER_SIGNAL_CHECK: usize = 4096;

/// Runs `work` on `threads` threads of its own, each of which first asks for below-normal priority
/// (`lower_thread_priority`), and returns once every one has finished. The calling thread only waits, so it keeps its
/// priority.
fn on_scan_threads(threads: usize, work: impl Fn() + Sync) {
	std::thread::scope(|scope| {
		for _ in 0..threads {
			scope.spawn(|| {
				lower_thread_priority();
				work();
			});
		}
	});
}

fn stopped() -> BlockdiffError {
	BlockdiffError::io("the scan was stopped", std::io::Error::from(std::io::ErrorKind::Interrupted))
}

/// A byte range of the image, in image offsets.
#[napi(object)]
pub struct SecretScanRange {
	pub offset: i64,
	pub length: i64,
}

/// What to scan and what to look for.
#[napi(object, object_to_js = false)]
pub struct SecretScanOptions<'env> {
	/// The image to read, by path. Omit when passing `fd`.
	pub file: Option<String>,
	/// An open descriptor of the image (a Windows `HANDLE` on Windows), read with positioned reads and never
	/// reopened. It is duplicated, so the caller keeps and closes its own.
	pub fd: Option<i64>,
	/// The parts of the image to read. Each is checked against the image's size before anything is read, and one that
	/// ends past it rejects.
	pub reads: Vec<SecretScanRange>,
	/// The ranges that count as uploaded. A match counts only when it, widened by its pattern's edge, overlaps one.
	pub changed: Vec<SecretScanRange>,
	/// Every byte pattern to look for.
	pub patterns: Vec<Buffer>,
	/// How far each pattern's match is widened on both sides before the overlap check, by pattern index.
	pub edges: Vec<u32>,
	/// An `AbortSignal` that stops the scan when it aborts during the call; the scan then rejects. Only an abort after
	/// the call starts is seen, so check the signal before calling. The binding sets the signal's `onabort`, so pass a
	/// signal of the caller's own rather than one a caller handed in.
	pub signal: Option<Unknown<'env>>,
}

/// The counted match that starts first: which pattern, and where it starts in the image.
#[napi(object)]
pub struct SecretScanMatch {
	pub pattern: u32,
	pub offset: i64,
}

/// Reads `buf.len()` bytes at `offset`, refusing a file that ends first.
fn read_exact_at(file: &File, buf: &mut [u8], offset: u64) -> Result<(), BlockdiffError> {
	let mut filled = 0usize;
	while filled < buf.len() {
		let at = offset + filled as u64;
		#[cfg(unix)]
		let read = std::os::unix::fs::FileExt::read_at(file, &mut buf[filled..], at);
		#[cfg(windows)]
		let read = std::os::windows::fs::FileExt::seek_read(file, &mut buf[filled..], at);
		match read {
			Ok(0) => return Err(BlockdiffError::corrupt(format!("the image ended at byte {at}"))),
			Ok(n) => filled += n,
			Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {},
			Err(err) => return Err(BlockdiffError::io(format!("read failed at byte {at}"), err)),
		}
	}
	Ok(())
}

/// Whether `[start, end)` overlaps any of the `changed` ranges, sorted by offset and not overlapping each other.
fn overlaps_changed(changed: &[(u64, u64)], start: u64, end: u64) -> bool {
	let first_ending_after = changed.partition_point(|&(offset, length)| offset + length <= start);
	changed.get(first_ending_after).is_some_and(|&(offset, _)| offset < end)
}

/// Sorts ranges and merges the ones that overlap or touch, so a binary search over them finds every overlap.
fn merged(mut ranges: Vec<(u64, u64)>) -> Vec<(u64, u64)> {
	ranges.retain(|&(_, length)| length > 0);
	ranges.sort_unstable();
	let mut out: Vec<(u64, u64)> = Vec::with_capacity(ranges.len());
	for (offset, length) in ranges {
		match out.last_mut() {
			Some((last_offset, last_length)) if offset <= *last_offset + *last_length => {
				*last_length = (*last_length).max(offset + length - *last_offset);
			},
			_ => out.push((offset, length)),
		}
	}
	out
}

fn to_u64(value: i64, label: &str) -> Result<u64, BlockdiffError> {
	u64::try_from(value).map_err(|_| {
		BlockdiffError::invalid_input(format!("{label} must be a non-negative integer, got {value}"))
	})
}

fn ranges_of(ranges: &[SecretScanRange], label: &str) -> Result<Vec<(u64, u64)>, BlockdiffError> {
	ranges
		.iter()
		.map(|range| {
			let offset = to_u64(range.offset, label)?;
			let length = to_u64(range.length, label)?;
			offset
				.checked_add(length)
				.ok_or_else(|| BlockdiffError::invalid_input(format!("{label} overflows")))?;
			Ok((offset, length))
		})
		.collect()
}

struct ScanJob {
	file: File,
	reads: Vec<(u64, u64)>,
	changed: Vec<(u64, u64)>,
	patterns: Vec<Vec<u8>>,
	edges: Vec<u64>,
	cancel: CancelToken,
	/// The most threads to read and match on.
	threads: usize,
}

/// The windows to read: each part split every `SCAN_WINDOW_BYTES`, each window also covering the `overlap` bytes
/// after it, so a match that crosses from one window into the next lies whole inside the first.
fn windows(reads: &[(u64, u64)], overlap: u64) -> Vec<(u64, u64)> {
	let mut out = Vec::new();
	for &(offset, length) in reads {
		let end = offset + length;
		let mut start = offset;
		while start < end {
			let stop = start.saturating_add(SCAN_WINDOW_BYTES).saturating_add(overlap).min(end);
			out.push((start, stop));
			if stop == end {
				break;
			}
			start += SCAN_WINDOW_BYTES;
		}
	}
	out.sort_unstable();
	out
}

fn scan(job: ScanJob) -> Result<Option<(u32, u64)>, BlockdiffError> {
	if job.patterns.is_empty() || job.patterns.iter().any(Vec::is_empty) {
		return Err(BlockdiffError::invalid_input("every pattern must have at least one byte"));
	}
	if job.edges.len() != job.patterns.len() {
		return Err(BlockdiffError::invalid_input("edges must list one edge per pattern"));
	}
	let size = job
		.file
		.metadata()
		.map_err(|err| BlockdiffError::io("can't read the image's size", err))?
		.len();
	if let Some(&(offset, length)) =
		job.reads.iter().find(|&&(offset, length)| offset + length > size)
	{
		return Err(BlockdiffError::corrupt(format!(
			"the image ended at byte {size}, before the part to read at bytes {offset} to {}",
			offset + length
		)));
	}
	let changed = merged(job.changed);
	if changed.is_empty() {
		// Nothing counts as uploaded, so nothing is read; a stop still rejects.
		return if job.cancel.aborted() { Err(stopped()) } else { Ok(None) };
	}
	// No prefilter: on data that looks random, as compressed files and Git packs do, a prefilter's candidates come so
	// often that the scan takes twice as long, while the automaton alone runs at the same speed on any data.
	let automaton = AhoCorasick::builder().prefilter(false).build(&job.patterns).map_err(|err| {
		BlockdiffError::invalid_input(format!("can't build the pattern matcher: {err}"))
	})?;
	let longest = job.patterns.iter().map(Vec::len).max().unwrap_or(1) as u64;
	let overlap = longest - 1;
	let windows = windows(&job.reads, overlap);
	let threads = job.threads.min(windows.len()).max(1);

	let next = AtomicUsize::new(0);
	let stop = AtomicBool::new(false);
	let first: Mutex<Option<(u64, u32)>> = Mutex::new(None);
	let first_error: Mutex<Option<BlockdiffError>> = Mutex::new(None);
	let fail = |error: BlockdiffError| {
		stop.store(true, Ordering::Relaxed);
		first_error.lock().unwrap_or_else(|poison| poison.into_inner()).get_or_insert(error);
	};
	let scan_windows = || {
		let mut buf: Vec<u8> = Vec::new();
		loop {
			let index = next.fetch_add(1, Ordering::Relaxed);
			if index >= windows.len() || stop.load(Ordering::Relaxed) {
				return;
			}
			let (start, end) = windows[index];
			// Windows are taken in offset order, so once one counted match is known, a window starting after it can't
			// hold an earlier one. One starting at it can still hold a match there of a pattern listed before it.
			if first
				.lock()
				.unwrap_or_else(|poison| poison.into_inner())
				.is_some_and(|(at, _)| at < start)
			{
				return;
			}
			if job.cancel.aborted() {
				fail(stopped());
				return;
			}
			buf.resize((end - start) as usize, 0);
			if let Err(error) = read_exact_at(&job.file, &mut buf, start) {
				fail(error);
				return;
			}
			let mut best: Option<(u64, u32)> = None;
			for (seen, found) in automaton.find_overlapping_iter(&buf[..]).enumerate() {
				if seen % MATCHES_PER_SIGNAL_CHECK == MATCHES_PER_SIGNAL_CHECK - 1
					&& job.cancel.aborted()
				{
					fail(stopped());
					return;
				}
				// Matches come in the order they end, so once one ends more than the longest pattern after the best
				// start, no later match can start at or before it.
				if best.is_some_and(|(at, _)| (start + found.end() as u64).saturating_sub(longest) > at)
				{
					break;
				}
				let pattern = found.pattern().as_u32();
				let at = start + found.start() as u64;
				let edge = job.edges[pattern as usize];
				let counted = overlaps_changed(
					&changed,
					at.saturating_sub(edge),
					start + found.end() as u64 + edge,
				);
				if counted && best.is_none_or(|known| (at, pattern) < known) {
					best = Some((at, pattern));
				}
			}
			if let Some(found) = best {
				let mut first = first.lock().unwrap_or_else(|poison| poison.into_inner());
				if first.is_none_or(|known| found < known) {
					*first = Some(found);
				}
			}
		}
	};
	// Every window is read on a thread of the scan's own, so the thread that called it, one of Tokio's blocking pool,
	// keeps its priority.
	on_scan_threads(threads, scan_windows);
	if let Some(error) = first_error.into_inner().unwrap_or_else(|poison| poison.into_inner()) {
		return Err(error);
	}
	// A scan whose signal aborted reports that, even when the signal came after its last window was read.
	if job.cancel.aborted() {
		return Err(stopped());
	}
	Ok(first
		.into_inner()
		.unwrap_or_else(|poison| poison.into_inner())
		.map(|(at, pattern)| (pattern, at)))
}

/// Looks for every pattern in the `reads` parts of the image in one pass and returns the counted match that starts
/// first (by offset, then by pattern index), or `null`. A part that ends past the image's end (checked before any
/// read), a read that fails, and a scan whose `signal` aborts during the call reject. Once a counted match is known,
/// windows that start after it aren't read.
#[napi(js_name = "secretScanFind")]
pub fn secret_scan_find<'env>(
	env: &'env Env,
	options: SecretScanOptions<'env>,
) -> napi::Result<PromiseRaw<'env, Option<SecretScanMatch>>> {
	let SecretScanOptions { file, fd, reads, changed, patterns, edges, signal } = options;
	let patterns: Vec<Vec<u8>> = patterns.iter().map(|pattern| pattern.to_vec()).collect();
	let cancel = CancelToken::new(None, signal);
	// Duplicate `fd` on the calling thread, so the worker owns its own descriptor whatever the caller does with its.
	let opened: Result<File, BlockdiffError> = match (fd, file) {
		(Some(fd), _) => dup_target_fd(fd),
		(None, Some(path)) => {
			File::open(&path).map_err(|err| BlockdiffError::io(format!("can't open {path}"), err))
		},
		(None, None) => Err(BlockdiffError::invalid_input("either file or fd is required")),
	};
	env.spawn_future_with_callback(
		async move {
			napi::tokio::task::spawn_blocking(move || {
				scan(ScanJob {
					file: opened?,
					reads: ranges_of(&reads, "reads")?,
					changed: ranges_of(&changed, "changed")?,
					patterns,
					edges: edges.into_iter().map(u64::from).collect(),
					cancel,
					threads: scan_threads(std::thread::available_parallelism().map_or(1, usize::from)),
				})
			})
			.await
			.map_err(|err| napi::Error::from_reason(format!("secret scan worker failed: {err}")))
		},
		|env, outcome| match outcome {
			Ok(found) => Ok(found.map(|(pattern, offset)| SecretScanMatch {
				pattern,
				offset: i64::try_from(offset).unwrap_or(i64::MAX),
			})),
			Err(error) => {
				let mut js_err = env.create_error(napi::Error::from_reason(error.to_string()))?;
				js_err.set_named_property("code", error.code())?;
				Err(napi::Error::from(js_err.into_unknown(env)?))
			},
		},
	)
}

#[cfg(test)]
mod tests {
	use super::*;

	fn file_with(contents: &[u8]) -> File {
		let mut name = [0u8; 8];
		getrandom::fill(&mut name).unwrap();
		let path =
			std::env::temp_dir().join(format!("atomic-secret-scan-{}", u64::from_le_bytes(name)));
		std::fs::write(&path, contents).unwrap();
		let file = File::open(&path).unwrap();
		std::fs::remove_file(&path).unwrap();
		file
	}

	fn find_on(
		threads: usize,
		contents: &[u8],
		changed: &[(u64, u64)],
		patterns: &[&[u8]],
		edges: &[u64],
	) -> Result<Option<(u32, u64)>, BlockdiffError> {
		scan(ScanJob {
			file: file_with(contents),
			reads: vec![(0, contents.len() as u64)],
			changed: changed.to_vec(),
			patterns: patterns.iter().map(|p| p.to_vec()).collect(),
			edges: edges.to_vec(),
			cancel: CancelToken::default(),
			threads,
		})
	}

	fn find(
		contents: &[u8],
		changed: &[(u64, u64)],
		patterns: &[&[u8]],
		edges: &[u64],
	) -> Result<Option<(u32, u64)>, BlockdiffError> {
		find_on(MAX_SCAN_THREADS, contents, changed, patterns, edges)
	}

	/// The calling thread's priority as the platform reports it: its nice value on Linux, its QoS class on macOS, its
	/// priority on Windows.
	fn thread_priority() -> i64 {
		#[cfg(target_os = "linux")]
		// SAFETY: reads this thread's nice value (`who` 0 is the calling thread); errno is this thread's own.
		unsafe {
			*libc::__errno_location() = 0;
			let nice = libc::getpriority(libc::PRIO_PROCESS, 0);
			assert!(nice != -1 || *libc::__errno_location() == 0, "getpriority failed");
			i64::from(nice)
		}
		#[cfg(target_vendor = "apple")]
		// SAFETY: reads this thread's QoS class into locals.
		unsafe {
			let mut class = libc::qos_class_t::QOS_CLASS_UNSPECIFIED;
			let mut relative = 0;
			assert_eq!(
				libc::pthread_get_qos_class_np(libc::pthread_self(), &mut class, &mut relative),
				0
			);
			class as i64
		}
		#[cfg(windows)]
		// SAFETY: GetCurrentThread is a pseudo-handle to the calling thread.
		unsafe {
			use windows_sys::Win32::System::Threading::{GetCurrentThread, GetThreadPriority};
			i64::from(GetThreadPriority(GetCurrentThread()))
		}
	}

	#[test]
	fn a_scan_takes_one_thread_fewer_than_the_cores_from_one_to_eight() {
		for (cores, threads) in
			[(0, 1), (1, 1), (2, 1), (3, 2), (4, 3), (8, 7), (9, 8), (16, 8), (128, 8)]
		{
			assert_eq!(scan_threads(cores), threads, "{cores} cores");
		}
	}

	#[test]
	fn every_scan_thread_asks_for_below_normal_priority_and_the_caller_keeps_its_own() {
		let before = thread_priority();
		let seen = Mutex::new(Vec::new());
		on_scan_threads(3, || seen.lock().unwrap().push(thread_priority()));
		let seen = seen.into_inner().unwrap();
		// Each thread starts at its creator's priority, so on Linux it ends 10 nice steps below this one.
		#[cfg(target_os = "linux")]
		let lowered = (before + 10).min(19);
		#[cfg(target_vendor = "apple")]
		let lowered = libc::qos_class_t::QOS_CLASS_UTILITY as i64;
		#[cfg(windows)]
		let lowered = i64::from(windows_sys::Win32::System::Threading::THREAD_PRIORITY_BELOW_NORMAL);
		assert_eq!(seen, vec![lowered; 3], "from {before}");
		assert_eq!(thread_priority(), before);
	}

	#[test]
	fn a_scan_reads_on_threads_of_its_own_and_leaves_the_calling_thread_s_priority_as_it_was() {
		let before = thread_priority();
		let mut contents = vec![b' '; 64 * 1024];
		contents[1000..1008].copy_from_slice(b"NEEDLE!!");
		for threads in [1, MAX_SCAN_THREADS] {
			let found = find_on(threads, &contents, &[(0, 65_536)], &[b"NEEDLE!!"], &[0]).unwrap();
			assert_eq!(found, Some((0, 1000)));
			assert_eq!(thread_priority(), before, "{threads} threads");
		}
	}

	#[test]
	fn finds_any_of_many_patterns_and_reports_the_one_that_starts_first() {
		let mut contents = vec![b' '; 64 * 1024];
		contents[40_000..40_008].copy_from_slice(b"SECOND!!");
		contents[30_000..30_008].copy_from_slice(b"FIRST!!!");
		let whole = [(0, contents.len() as u64)];
		let found =
			find(&contents, &whole, &[b"SECOND!!", b"FIRST!!!", b"absent!!"], &[0, 0, 0]).unwrap();
		assert_eq!(found, Some((1, 30_000)));
	}

	#[test]
	fn a_longer_pattern_that_starts_earlier_wins_over_a_shorter_one_that_ends_first() {
		let mut contents = vec![b' '; 4096];
		contents[100..116].copy_from_slice(b"LONGER-PATTERN!!");
		let found =
			find(&contents, &[(0, 4096)], &[b"PATTERN!", b"LONGER-PATTERN!!"], &[0, 0]).unwrap();
		assert_eq!(found, Some((1, 100)));
	}

	#[test]
	fn counts_a_match_only_when_it_or_its_widened_edges_overlap_a_changed_range() {
		let mut contents = vec![b' '; 4096];
		contents[100..108].copy_from_slice(b"NEEDLE!!");
		assert_eq!(find(&contents, &[(200, 100)], &[b"NEEDLE!!"], &[0]).unwrap(), None);
		assert_eq!(find(&contents, &[(108, 100)], &[b"NEEDLE!!"], &[0]).unwrap(), None);
		assert_eq!(find(&contents, &[(111, 100)], &[b"NEEDLE!!"], &[3]).unwrap(), None);
		assert_eq!(find(&contents, &[(110, 100)], &[b"NEEDLE!!"], &[3]).unwrap(), Some((0, 100)));
		assert_eq!(find(&contents, &[(0, 97)], &[b"NEEDLE!!"], &[3]).unwrap(), None);
		assert_eq!(find(&contents, &[(0, 98)], &[b"NEEDLE!!"], &[3]).unwrap(), Some((0, 100)));
		assert_eq!(find(&contents, &[(104, 1)], &[b"NEEDLE!!"], &[0]).unwrap(), Some((0, 100)));
	}

	#[test]
	fn finds_a_pattern_that_crosses_the_edge_between_two_windows() {
		let size = (SCAN_WINDOW_BYTES as usize) * 3;
		let mut contents = vec![b' '; size];
		let at = SCAN_WINDOW_BYTES as usize * 2 - 4;
		contents[at..at + 16].copy_from_slice(b"ACROSS-THE-EDGE!");
		let whole = [(0, size as u64)];
		let found = find(&contents, &whole, &[b"ACROSS-THE-EDGE!", b"tiny-one"], &[0, 0]).unwrap();
		assert_eq!(found, Some((0, at as u64)));
	}

	#[test]
	fn reports_the_first_match_whichever_thread_finds_it() {
		let size = (SCAN_WINDOW_BYTES as usize) * 6;
		let mut contents = vec![b' '; size];
		for window in [5usize, 3, 1] {
			let at = SCAN_WINDOW_BYTES as usize * window + 77;
			contents[at..at + 8].copy_from_slice(b"REPEATED");
		}
		let whole = [(0, size as u64)];
		let found = find(&contents, &whole, &[b"REPEATED"], &[0]).unwrap();
		assert_eq!(found, Some((0, SCAN_WINDOW_BYTES + 77)));
	}

	#[test]
	fn a_match_where_the_next_window_starts_names_the_pattern_listed_first() {
		// On one thread, "B" is found in the first window, where "BAB" doesn't fit whole; the next window starts at that
		// same byte and holds "BAB", listed first, so it must still be read.
		let size = (SCAN_WINDOW_BYTES as usize) * 2;
		let mut contents = vec![b' '; size];
		let at = SCAN_WINDOW_BYTES as usize;
		contents[at..at + 3].copy_from_slice(b"BAB");
		let whole = [(0, size as u64)];
		let found = find_on(1, &contents, &whole, &[b"BAB", b"B"], &[0, 0]).unwrap();
		assert_eq!(found, Some((0, SCAN_WINDOW_BYTES)));
	}

	#[test]
	fn a_stopped_scan_reports_it_even_with_nothing_left_to_read() {
		let error = scan(ScanJob {
			file: file_with(&[b' '; 4096]),
			reads: vec![],
			changed: vec![(0, 4096)],
			patterns: vec![b"anything".to_vec()],
			edges: vec![0],
			cancel: CancelToken::new(Some(0), None),
			threads: 1,
		})
		.unwrap_err();
		assert!(error.to_string().contains("the scan was stopped"), "{error}");
	}

	#[test]
	fn a_stopped_scan_reports_it_before_reading_a_window() {
		let error = scan(ScanJob {
			file: file_with(&[b'a'; 4096]),
			reads: vec![(0, 4096)],
			changed: vec![(0, 4096)],
			patterns: vec![b"aaaaaaaa".to_vec()],
			edges: vec![0],
			cancel: CancelToken::new(Some(0), None),
			threads: 1,
		})
		.unwrap_err();
		assert!(error.to_string().contains("the scan was stopped"), "{error}");
	}

	#[test]
	fn a_stopped_scan_with_nothing_counted_as_uploaded_reports_it() {
		let error = scan(ScanJob {
			file: file_with(&[b' '; 4096]),
			reads: vec![(0, 4096)],
			changed: vec![],
			patterns: vec![b"anything".to_vec()],
			edges: vec![0],
			cancel: CancelToken::new(Some(0), None),
			threads: 1,
		})
		.unwrap_err();
		assert!(error.to_string().contains("the scan was stopped"), "{error}");
	}

	#[test]
	fn a_part_past_the_end_refuses_even_when_an_earlier_window_holds_a_match() {
		let mut contents = vec![b' '; 4096];
		contents[100..108].copy_from_slice(b"NEEDLE!!");
		let error = scan(ScanJob {
			file: file_with(&contents),
			reads: vec![(0, 4096), (8192, 4096)],
			changed: vec![(0, 4096), (8192, 4096)],
			patterns: vec![b"NEEDLE!!".to_vec()],
			edges: vec![0],
			cancel: CancelToken::default(),
			threads: 1,
		})
		.unwrap_err();
		assert!(error.to_string().contains("the image ended at byte 4096"), "{error}");
	}

	#[test]
	fn a_window_full_of_matches_still_names_the_first() {
		// Every byte after the first starts a match of the short pattern. The long one starts at the first byte and is
		// reported only after the first short matches, which end before it.
		let mut contents = vec![b'a'; 1 << 20];
		contents[0] = b'x';
		let long = [b"x".as_slice(), &[b'a'; 17]].concat();
		let whole = [(0, contents.len() as u64)];
		let found = find_on(1, &contents, &whole, &[b"aaaaaaaa", &long], &[0, 0]).unwrap();
		assert_eq!(found, Some((1, 0)));
	}

	#[test]
	fn refuses_an_image_that_ends_before_a_part_does() {
		let error = scan(ScanJob {
			file: file_with(&[b' '; 4096]),
			reads: vec![(0, 8192)],
			changed: vec![(0, 8192)],
			patterns: vec![b"anything".to_vec()],
			edges: vec![0],
			cancel: CancelToken::default(),
			threads: 1,
		})
		.unwrap_err();
		assert!(error.to_string().contains("the image ended at byte 4096"), "{error}");
	}
}
