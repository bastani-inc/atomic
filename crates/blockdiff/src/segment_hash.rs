// SHA-256 of a whole file, checked in fixed-size segments on several threads.
//
// SHA-256 reads a file in 64-byte blocks, in order, and carries eight 32-bit words of state from one block to the
// next. One pass over a file can write down that state at every segment boundary. A later check hashes each
// segment on a thread of its own, starting from the state written down at its start, and compares the state it
// ends on with the one written down at the next boundary. The first segment starts from SHA-256's fixed initial
// state, never from a written-down one, and the last segment is padded with the file's true length and compared
// with the expected digest. When every segment matches, SHA-256 of the whole file equals the expected digest: the
// written-down states only let the work run in parallel, and a wrong one makes the check fail.

use std::fs::File;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use sha2::block_api::compress256;

use crate::error::BlockdiffError;
use crate::platform::content::hex_lower;

/// SHA-256's initial state (FIPS 180-4, 5.3.3).
const INITIAL_STATE: [u32; 8] = [
	0x6a09_e667,
	0xbb67_ae85,
	0x3c6e_f372,
	0xa54f_f53a,
	0x510e_527f,
	0x9b05_688c,
	0x1f83_d9ab,
	0x5be0_cd19,
];

const BLOCK_LEN: u64 = 64;

/// Bytes each thread reads at a time.
const READ_BUF_LEN: usize = 1024 * 1024;

/// Most threads a check runs, so it never holds more than this many read buffers.
pub const MAX_SEGMENT_THREADS: usize = 16;

/// SHA-256 of a file and its state at every segment boundary inside it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SegmentHashes {
	pub size: u64,
	pub sha256: String,
	/// The state after the first `i + 1` segments, for every boundary before the file's end, as 64 lowercase hex
	/// characters (the eight words, big-endian).
	pub segment_states: Vec<String>,
}

/// What [`verify_segment_hashes`] found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SegmentCheck {
	pub size: u64,
	pub matches: bool,
}

/// How many states a file of `size` bytes has at segment boundaries: one fewer than its segments, none for a file
/// of at most one segment.
pub fn segment_state_count(size: u64, segment_bytes: u64) -> u64 {
	if size == 0 { 0 } else { size.div_ceil(segment_bytes) - 1 }
}

fn check_segment_bytes(segment_bytes: u64) -> Result<(), BlockdiffError> {
	if segment_bytes == 0 || !segment_bytes.is_multiple_of(BLOCK_LEN) {
		return Err(BlockdiffError::invalid_input(format!(
			"segment size {segment_bytes} is not a positive multiple of {BLOCK_LEN} bytes"
		)));
	}
	Ok(())
}

fn state_hex(state: &[u32; 8]) -> String {
	let mut bytes = [0u8; 32];
	for (out, word) in bytes.as_chunks_mut::<4>().0.iter_mut().zip(state) {
		out.copy_from_slice(&word.to_be_bytes());
	}
	hex_lower(&bytes)
}

fn parse_state_hex(hex: &str) -> Option<[u32; 8]> {
	let raw = hex.as_bytes();
	if raw.len() != 64 {
		return None;
	}
	let nibble = |c: u8| match c {
		b'0'..=b'9' => Some(u32::from(c - b'0')),
		b'a'..=b'f' => Some(u32::from(c - b'a' + 10)),
		_ => None,
	};
	let mut state = [0u32; 8];
	for (word, chars) in state.iter_mut().zip(raw.as_chunks::<8>().0) {
		let mut value = 0u32;
		for &c in chars {
			value = (value << 4) | nibble(c)?;
		}
		*word = value;
	}
	Some(state)
}

#[cfg(unix)]
fn read_exact_at(
	file: &File,
	buf: &mut [u8],
	offset: u64,
	path: &Path,
) -> Result<(), BlockdiffError> {
	use std::os::unix::fs::FileExt;
	file.read_exact_at(buf, offset).map_err(|err| read_error(err, path))
}

#[cfg(windows)]
fn read_exact_at(
	file: &File,
	mut buf: &mut [u8],
	mut offset: u64,
	path: &Path,
) -> Result<(), BlockdiffError> {
	use std::os::windows::fs::FileExt;
	while !buf.is_empty() {
		match file.seek_read(buf, offset) {
			Ok(0) => return Err(read_error(std::io::ErrorKind::UnexpectedEof.into(), path)),
			Ok(n) => {
				buf = &mut buf[n..];
				offset += n as u64;
			},
			Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {},
			Err(err) => return Err(read_error(err, path)),
		}
	}
	Ok(())
}

/// Whether `file` holds a byte at `offset`.
fn has_byte_at(file: &File, offset: u64, path: &Path) -> Result<bool, BlockdiffError> {
	let mut byte = [0u8; 1];
	loop {
		#[cfg(unix)]
		let read = std::os::unix::fs::FileExt::read_at(file, &mut byte, offset);
		#[cfg(windows)]
		let read = std::os::windows::fs::FileExt::seek_read(file, &mut byte, offset);
		match read {
			Ok(n) => return Ok(n > 0),
			Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {},
			Err(err) => return Err(read_error(err, path)),
		}
	}
}

fn read_error(err: std::io::Error, path: &Path) -> BlockdiffError {
	if err.kind() == std::io::ErrorKind::UnexpectedEof {
		BlockdiffError::corrupt(format!("'{}' ended early while it was being hashed", path.display()))
	} else {
		BlockdiffError::io(format!("Failed to read '{}' for checksum", path.display()), err)
	}
}

/// Hashes bytes `[start, end)` of `file` into `state`. `start` is a multiple of 64; bytes after the last whole block
/// are returned for the padding (only the file's last segment has any).
fn compress_range(
	file: &File,
	path: &Path,
	start: u64,
	end: u64,
	state: &mut [u32; 8],
	buf: &mut [u8],
	stop: &AtomicBool,
) -> Result<Vec<u8>, BlockdiffError> {
	let mut offset = start;
	while offset < end {
		if stop.load(Ordering::Relaxed) {
			return Ok(Vec::new());
		}
		let len =
			usize::try_from((end - offset).min(buf.len() as u64)).expect("read length fits in usize");
		read_exact_at(file, &mut buf[..len], offset, path)?;
		let (blocks, rest) = buf[..len].as_chunks::<64>();
		compress256(state, blocks);
		offset += len as u64;
		if !rest.is_empty() {
			debug_assert_eq!(offset, end, "only the file's end leaves a partial block");
			return Ok(rest.to_vec());
		}
	}
	Ok(Vec::new())
}

/// Pads the last partial block with the message length in bits and returns the digest.
fn finish(mut state: [u32; 8], tail: &[u8], total_len: u64) -> String {
	let mut last = [0u8; 128];
	last[..tail.len()].copy_from_slice(tail);
	last[tail.len()] = 0x80;
	let blocks = if tail.len() < 56 { 1 } else { 2 };
	let end = blocks * 64;
	last[end - 8..end].copy_from_slice(&total_len.wrapping_mul(8).to_be_bytes());
	let (padded, _) = last[..end].as_chunks::<64>();
	compress256(&mut state, padded);
	state_hex(&state)
}

fn file_size(file: &File, path: &Path) -> Result<u64, BlockdiffError> {
	Ok(file
		.metadata()
		.map_err(|err| BlockdiffError::io(format!("Failed to stat '{}'", path.display()), err))?
		.len())
}

fn open_for_hashing(path: &Path) -> Result<File, BlockdiffError> {
	File::open(path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open '{}' for checksum", path.display()), err)
	})
}

/// Hashes the file at `path` in one pass and writes down its SHA-256 state at every `segment_bytes` boundary
/// inside it.
pub fn hash_file_segments(
	path: &Path,
	segment_bytes: u64,
) -> Result<SegmentHashes, BlockdiffError> {
	check_segment_bytes(segment_bytes)?;
	let file = open_for_hashing(path)?;
	let size = file_size(&file, path)?;
	hash_open_file_segments(&file, path, size, segment_bytes)
}

/// Hashes the first `size` bytes of `file`, the length it had when it was opened, then refuses it if it holds bytes
/// past them: a file that grew while it was hashed would otherwise pass as its first `size` bytes.
fn hash_open_file_segments(
	file: &File,
	path: &Path,
	size: u64,
	segment_bytes: u64,
) -> Result<SegmentHashes, BlockdiffError> {
	let never = AtomicBool::new(false);
	let mut buf = vec![0u8; READ_BUF_LEN];
	let mut state = INITIAL_STATE;
	let mut segment_states = Vec::new();
	let mut start = 0u64;
	loop {
		let end = start.saturating_add(segment_bytes).min(size);
		let tail = compress_range(file, path, start, end, &mut state, &mut buf, &never)?;
		if end == size {
			if has_byte_at(file, size, path)? {
				return Err(BlockdiffError::corrupt(format!(
					"'{}' grew while it was being hashed",
					path.display()
				)));
			}
			return Ok(SegmentHashes { size, sha256: finish(state, &tail, size), segment_states });
		}
		segment_states.push(state_hex(&state));
		start = end;
	}
}

/// Checks that SHA-256 of the file at `path` is `expected_sha256`, hashing its `segment_bytes` segments on up to
/// `max_threads` threads (at most [`MAX_SEGMENT_THREADS`]) from the written-down `segment_states`. A state list of
/// the wrong length or a malformed state or digest is a mismatch, found before any byte is read.
pub fn verify_segment_hashes(
	path: &Path,
	expected_sha256: &str,
	segment_bytes: u64,
	segment_states: &[String],
	max_threads: usize,
) -> Result<SegmentCheck, BlockdiffError> {
	check_segment_bytes(segment_bytes)?;
	let file = open_for_hashing(path)?;
	let size = file_size(&file, path)?;
	verify_open_file_segments(
		&file,
		path,
		size,
		expected_sha256,
		segment_bytes,
		segment_states,
		max_threads,
	)
}

/// Checks the first `size` bytes of `file`, the length it had when it was opened, against `expected_sha256` from the
/// written-down states, and reports a mismatch when the file holds bytes past them: a file that grew while it was
/// checked would otherwise pass as its first `size` bytes.
fn verify_open_file_segments(
	file: &File,
	path: &Path,
	size: u64,
	expected_sha256: &str,
	segment_bytes: u64,
	segment_states: &[String],
	max_threads: usize,
) -> Result<SegmentCheck, BlockdiffError> {
	let mismatch = SegmentCheck { size, matches: false };
	let states: Option<Vec<[u32; 8]>> =
		segment_states.iter().map(|hex| parse_state_hex(hex)).collect();
	let Some(states) = states else {
		return Ok(mismatch);
	};
	if parse_state_hex(expected_sha256).is_none()
		|| states.len() as u64 != segment_state_count(size, segment_bytes)
	{
		return Ok(mismatch);
	}
	let segments = states.len() + 1;
	let threads = max_threads
		.clamp(1, MAX_SEGMENT_THREADS)
		.min(std::thread::available_parallelism().map_or(1, usize::from))
		.min(segments);

	let next = AtomicUsize::new(0);
	let failed = AtomicBool::new(false);
	let first_error: Mutex<Option<BlockdiffError>> = Mutex::new(None);
	let check_segments = || {
		let mut buf = vec![0u8; READ_BUF_LEN];
		loop {
			let index = next.fetch_add(1, Ordering::Relaxed);
			if index >= segments || failed.load(Ordering::Relaxed) {
				return;
			}
			let start = index as u64 * segment_bytes;
			let end = start.saturating_add(segment_bytes).min(size);
			let mut state = if index == 0 { INITIAL_STATE } else { states[index - 1] };
			let outcome =
				compress_range(file, path, start, end, &mut state, &mut buf, &failed).map(|tail| {
					if index + 1 < segments {
						state == states[index]
					} else {
						finish(state, &tail, size) == expected_sha256
					}
				});
			match outcome {
				Ok(true) => {},
				Ok(false) => failed.store(true, Ordering::Relaxed),
				Err(error) => {
					failed.store(true, Ordering::Relaxed);
					first_error.lock().unwrap_or_else(|poison| poison.into_inner()).get_or_insert(error);
				},
			}
		}
	};
	std::thread::scope(|scope| {
		for _ in 1..threads {
			scope.spawn(check_segments);
		}
		check_segments();
	});
	if let Some(error) = first_error.into_inner().unwrap_or_else(|poison| poison.into_inner()) {
		return Err(error);
	}
	Ok(SegmentCheck { size, matches: !failed.into_inner() && !has_byte_at(file, size, path)? })
}

/// Bytes of a file's 4 KiB blocks that [`block_digests`] hashes per thread, one run at a time.
const BLOCK_DIGEST_RUN: u64 = 4 * 1024 * 1024;

/// The SHA-256 of every 4 KiB block of the file at `path` from byte `start` to its end, the last block possibly
/// partial, as concatenated 32-byte digests. Runs of blocks are hashed on up to `max_threads` threads
/// (at most [`MAX_SEGMENT_THREADS`]); each digest depends only on its own block.
pub fn block_digests(
	path: &Path,
	start: u64,
	max_threads: usize,
) -> Result<Vec<u8>, BlockdiffError> {
	const BLOCK: u64 = 4096;
	let file = File::open(path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open '{}' for block hashing", path.display()), err)
	})?;
	let size = file
		.metadata()
		.map_err(|err| BlockdiffError::io(format!("Failed to stat '{}'", path.display()), err))?
		.len();
	if start > size {
		return Err(BlockdiffError::invalid_input(format!(
			"block hashing starts at byte {start}, past the end of '{}' ({size} bytes)",
			path.display()
		)));
	}
	let blocks = (size - start).div_ceil(BLOCK);
	let mut digests = vec![
		0u8;
		usize::try_from(blocks.saturating_mul(32)).map_err(|_| {
			BlockdiffError::invalid_input("block digests exceed memory capacity")
		})?
	];
	let blocks_per_run = BLOCK_DIGEST_RUN / BLOCK;
	let runs = blocks.div_ceil(blocks_per_run);
	let threads = max_threads
		.clamp(1, MAX_SEGMENT_THREADS)
		.min(std::thread::available_parallelism().map_or(1, usize::from))
		.min(usize::try_from(runs).unwrap_or(usize::MAX).max(1));
	let slots: Vec<Mutex<&mut [u8]>> =
		digests.chunks_mut((blocks_per_run * 32) as usize).map(Mutex::new).collect();
	let next = AtomicUsize::new(0);
	let failed = AtomicBool::new(false);
	let first_error: Mutex<Option<BlockdiffError>> = Mutex::new(None);
	let hash_runs = || {
		let mut buf = vec![0u8; BLOCK_DIGEST_RUN as usize];
		loop {
			let run = next.fetch_add(1, Ordering::Relaxed);
			if run >= slots.len() || failed.load(Ordering::Relaxed) {
				return;
			}
			let from = start + run as u64 * BLOCK_DIGEST_RUN;
			let len = (size - from).min(BLOCK_DIGEST_RUN) as usize;
			if let Err(error) = read_exact_at(&file, &mut buf[..len], from, path) {
				failed.store(true, Ordering::Relaxed);
				first_error.lock().unwrap_or_else(|poison| poison.into_inner()).get_or_insert(error);
				return;
			}
			let mut slot = slots[run].lock().unwrap_or_else(|poison| poison.into_inner());
			for (digest, block) in slot.chunks_mut(32).zip(buf[..len].chunks(BLOCK as usize)) {
				digest.copy_from_slice(&<sha2::Sha256 as sha2::Digest>::digest(block));
			}
		}
	};
	std::thread::scope(|scope| {
		for _ in 1..threads {
			scope.spawn(hash_runs);
		}
		hash_runs();
	});
	if let Some(error) = first_error.into_inner().unwrap_or_else(|poison| poison.into_inner()) {
		return Err(error);
	}
	drop(slots);
	Ok(digests)
}

#[cfg(test)]
mod tests {
	use std::io::Write;

	use sha2::{Digest, Sha256};

	use super::*;

	#[test]
	fn block_digests_match_one_sha256_per_block_from_any_start_and_thread_count() {
		let bytes: Vec<u8> = (0..(9 * 1024 * 1024 + 4096 * 3 + 17))
			.map(|i: u32| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
			.collect();
		let file = temp_file(&bytes);
		for start in [0usize, 4096, 8192 + 100, bytes.len() - 17, bytes.len()] {
			let expected: Vec<u8> =
				bytes[start..].chunks(4096).flat_map(|b| Sha256::digest(b).to_vec()).collect();
			for threads in [1, 3, 16] {
				assert_eq!(
					block_digests(file.path(), start as u64, threads).unwrap(),
					expected,
					"start {start} threads {threads}"
				);
			}
		}
		assert!(block_digests(file.path(), bytes.len() as u64 + 1, 4).is_err());
	}

	fn temp_file(bytes: &[u8]) -> tempfile_lite::TempFile {
		let file = tempfile_lite::TempFile::new();
		std::fs::File::create(file.path()).unwrap().write_all(bytes).unwrap();
		file
	}

	/// A small std-only temporary file, removed on drop.
	mod tempfile_lite {
		use std::path::{Path, PathBuf};
		use std::sync::atomic::{AtomicU64, Ordering};

		pub struct TempFile(PathBuf);
		static NEXT: AtomicU64 = AtomicU64::new(0);
		impl TempFile {
			pub fn new() -> Self {
				let n = NEXT.fetch_add(1, Ordering::Relaxed);
				Self(std::env::temp_dir().join(format!("segment-hash-test-{}-{n}", std::process::id())))
			}
			pub fn path(&self) -> &Path {
				&self.0
			}
		}
		impl Drop for TempFile {
			fn drop(&mut self) {
				let _ = std::fs::remove_file(&self.0);
			}
		}
	}

	fn sample(len: usize) -> Vec<u8> {
		(0..len).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8).collect()
	}

	fn one_stream(bytes: &[u8]) -> String {
		hex_lower(&Sha256::digest(bytes))
	}

	#[test]
	fn a_file_that_holds_bytes_past_the_length_it_was_hashed_for_is_refused() {
		let bytes = sample(1000);
		let file = temp_file(&bytes);
		let opened = File::open(file.path()).unwrap();
		// As if the file had 999 bytes when it was opened and grew by one while it was hashed.
		let err = hash_open_file_segments(&opened, file.path(), 999, 64).unwrap_err();
		assert!(err.to_string().contains("grew while it was being hashed"), "{err}");
		let whole = hash_open_file_segments(&opened, file.path(), 1000, 64).unwrap();
		assert_eq!(whole.sha256, one_stream(&bytes));
	}

	#[test]
	fn a_file_checked_against_states_that_holds_bytes_past_its_checked_length_does_not_match() {
		let bytes = sample(1000);
		let file = temp_file(&bytes);
		let opened = File::open(file.path()).unwrap();
		let prefix = hash_open_file_segments(
			&File::open(temp_file(&bytes[..999]).path()).unwrap(),
			file.path(),
			999,
			64,
		)
		.unwrap();
		// As if the file had 999 bytes when it was opened and grew by one while it was checked.
		let grown = verify_open_file_segments(
			&opened,
			file.path(),
			999,
			&prefix.sha256,
			64,
			&prefix.segment_states,
			4,
		)
		.unwrap();
		assert!(!grown.matches);
		let whole = hash_file_segments(file.path(), 64).unwrap();
		let checked = verify_open_file_segments(
			&opened,
			file.path(),
			1000,
			&whole.sha256,
			64,
			&whole.segment_states,
			4,
		)
		.unwrap();
		assert!(checked.matches);
	}

	#[cfg(unix)]
	#[test]
	fn an_end_of_file_check_that_cannot_read_reports_the_error_instead_of_retrying() {
		let dir = std::env::temp_dir();
		let opened = File::open(&dir).unwrap();
		let err = hash_open_file_segments(&opened, &dir, 0, 64).unwrap_err();
		assert!(err.to_string().contains("Failed to read"), "{err}");
	}

	#[test]
	fn the_states_are_counted_from_the_segments_the_file_spans() {
		assert_eq!(segment_state_count(0, 64), 0);
		assert_eq!(segment_state_count(1, 64), 0);
		assert_eq!(segment_state_count(64, 64), 0);
		assert_eq!(segment_state_count(65, 64), 1);
		assert_eq!(segment_state_count(128, 64), 1);
		assert_eq!(segment_state_count(129, 64), 2);
		let gib = 1u64 << 30;
		assert_eq!(segment_state_count(20 * gib, gib), 19);
		assert_eq!(segment_state_count(1u64 << 40, gib), 1023);
	}

	#[test]
	fn segment_hashing_matches_one_stream_sha256_at_every_size_and_checks_its_own_states() {
		for segment_bytes in [64u64, 128, 192] {
			for len in (0..=700usize).chain([1000, 1023, 1024, 1025, 1300]) {
				let bytes = sample(len);
				let file = temp_file(&bytes);
				let hashed = hash_file_segments(file.path(), segment_bytes).unwrap();
				assert_eq!(hashed.size, len as u64);
				assert_eq!(hashed.sha256, one_stream(&bytes), "len {len} segment {segment_bytes}");
				assert_eq!(
					hashed.segment_states.len() as u64,
					segment_state_count(len as u64, segment_bytes)
				);
				for threads in [1, 3, MAX_SEGMENT_THREADS] {
					let check = verify_segment_hashes(
						file.path(),
						&hashed.sha256,
						segment_bytes,
						&hashed.segment_states,
						threads,
					)
					.unwrap();
					assert_eq!(check, SegmentCheck { size: len as u64, matches: true }, "len {len}");
				}
			}
		}
	}

	#[test]
	fn a_wrong_missing_extra_or_reordered_state_fails_the_check() {
		let bytes = sample(64 * 7 + 5);
		let file = temp_file(&bytes);
		let hashed = hash_file_segments(file.path(), 128).unwrap();
		assert_eq!(hashed.segment_states.len(), 3);
		let verify = |states: &[String], digest: &str| {
			verify_segment_hashes(file.path(), digest, 128, states, 4).unwrap().matches
		};
		assert!(verify(&hashed.segment_states, &hashed.sha256));

		let mut wrong = hashed.segment_states.clone();
		let flipped = if wrong[1].starts_with('0') { "1" } else { "0" };
		wrong[1].replace_range(0..1, flipped);
		assert!(!verify(&wrong, &hashed.sha256));
		assert!(!verify(&hashed.segment_states[..2], &hashed.sha256));
		let mut extra = hashed.segment_states.clone();
		extra.push(hashed.segment_states[0].clone());
		assert!(!verify(&extra, &hashed.sha256));
		let mut reordered = hashed.segment_states.clone();
		reordered.swap(0, 2);
		assert!(!verify(&reordered, &hashed.sha256));
		assert!(!verify(&hashed.segment_states, &one_stream(b"other")));
		let mut malformed = hashed.segment_states.clone();
		malformed[0] = "A".repeat(64);
		assert!(!verify(&malformed, &hashed.sha256));
		assert!(!verify(&hashed.segment_states, "not hex"));
	}

	#[test]
	fn a_state_list_longer_than_the_file_is_refused_even_when_every_state_is_true() {
		let longer = sample(128 * 3);
		let hashed_longer = hash_file_segments(temp_file(&longer).path(), 128).unwrap();
		let file = temp_file(&longer[..256]);
		let hashed = hash_file_segments(file.path(), 128).unwrap();
		assert_eq!(hashed.segment_states, hashed_longer.segment_states[..1]);
		let padded_out = hashed_longer.segment_states.clone();
		assert!(
			!verify_segment_hashes(file.path(), &hashed.sha256, 128, &padded_out, 4).unwrap().matches
		);
	}

	#[test]
	fn a_state_that_matches_the_bytes_of_another_file_does_not_pass_for_this_one() {
		let bytes = sample(64 * 6);
		let file = temp_file(&bytes);
		let hashed = hash_file_segments(file.path(), 128).unwrap();
		let mut changed = bytes.clone();
		changed[200] ^= 1;
		let other = temp_file(&changed);
		assert!(
			!verify_segment_hashes(other.path(), &hashed.sha256, 128, &hashed.segment_states, 4)
				.unwrap()
				.matches
		);
	}

	#[test]
	fn a_segment_size_that_is_not_whole_blocks_is_refused() {
		let file = temp_file(b"abc");
		assert!(hash_file_segments(file.path(), 0).is_err());
		assert!(hash_file_segments(file.path(), 100).is_err());
		assert!(verify_segment_hashes(file.path(), &one_stream(b"abc"), 96, &[], 1).is_err());
	}
}
