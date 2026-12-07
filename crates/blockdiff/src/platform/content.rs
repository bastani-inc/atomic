// Portable content-based diff creation, block hashing, and crash-atomic `.bdiff` apply.
// Produces and consumes the exact same `BDIFFv1\0` wire format as upstream CognitionAI/blockdiff.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::atomic_file::{TempOutput, file_permission_mode};
use crate::error::BlockdiffError;
use crate::format::{
	BDiffHeader, BLOCK_SIZE, DiffRange, HEADER_FIXED_LEN, MAGIC, RangeBudget, coalesce_ranges,
	parse_header_prefix, serialize_header, validate_next_range,
};
use crate::platform::{CaptureEngine, TargetOs};
use crate::{ApplyOptions, ApplyResult, BlockHashesResult, CreateResult};

const COPY_BUF_LEN: usize = 1024 * 1024;
const SCAN_CHUNK_LEN: usize = 4 * 1024 * 1024;
const PARALLEL_READ_THRESHOLD: usize = 64 * 1024;
const BLOCK_LEN_USIZE: usize = BLOCK_SIZE as usize;

/// Opens a file read-only with OS sequential-read hints (`FILE_FLAG_SEQUENTIAL_SCAN` on Windows,
/// `POSIX_FADV_SEQUENTIAL` on Linux, `F_RDAHEAD` on macOS) so cold-cache scans run at sequential
/// disk throughput instead of 4 KiB synchronous queue-depth-1 latency.
fn open_for_sequential_scan(path: &Path) -> io::Result<File> {
	#[cfg(windows)]
	{
		use std::os::windows::fs::OpenOptionsExt;
		const FILE_FLAG_SEQUENTIAL_SCAN: u32 = 0x0800_0000;
		OpenOptions::new().read(true).custom_flags(FILE_FLAG_SEQUENTIAL_SCAN).open(path)
	}
	#[cfg(not(windows))]
	{
		let file = OpenOptions::new().read(true).open(path)?;
		advise_sequential(&file);
		Ok(file)
	}
}

/// Applies best-effort sequential read-ahead hints to an already-open file descriptor.
fn advise_sequential(file: &File) {
	#[cfg(target_os = "linux")]
	{
		use std::os::fd::AsRawFd;
		// SAFETY: `posix_fadvise` is advisory and safe on any valid regular-file descriptor.
		let _ = unsafe { libc::posix_fadvise(file.as_raw_fd(), 0, 0, libc::POSIX_FADV_SEQUENTIAL) };
	}
	#[cfg(target_os = "macos")]
	{
		use std::os::fd::AsRawFd;
		// SAFETY: `F_RDAHEAD` is advisory and safe on any valid open descriptor.
		let _ = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_RDAHEAD, 1) };
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	{
		let _ = file;
	}
}

/// Computes the file SHA-256 and concatenated 32-byte SHA-256 digests of every 4 KiB block.
pub fn compute_block_hashes(path: &Path) -> Result<BlockHashesResult, BlockdiffError> {
	let mut file = open_for_sequential_scan(path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open '{}' for block hashing", path.display()), err)
	})?;
	let file_size = file
		.metadata()
		.map_err(|err| BlockdiffError::io(format!("Failed to stat '{}'", path.display()), err))?
		.len();
	if file_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("file size exceeds i64::MAX"));
	}

	let block_count = if file_size == 0 { 0 } else { file_size.div_ceil(BLOCK_SIZE) };
	let cap = usize::try_from(block_count.saturating_mul(32))
		.map_err(|_| BlockdiffError::invalid_input("block hash buffer exceeds memory capacity"))?;
	let mut block_hashes = Vec::with_capacity(cap);
	let mut file_hasher = Sha256::new();
	let buf_len = usize::try_from(file_size.min(SCAN_CHUNK_LEN as u64))
		.unwrap_or(SCAN_CHUNK_LEN)
		.max(BLOCK_LEN_USIZE);
	let mut buf = vec![0u8; buf_len];
	let mut remaining = file_size;

	while remaining > 0 {
		let want = usize::try_from(remaining.min(buf.len() as u64)).expect("chunk fits in usize");
		read_exact_checked(&mut file, &mut buf[..want], path)?;
		file_hasher.update(&buf[..want]);
		for chunk in buf[..want].chunks(BLOCK_LEN_USIZE) {
			let digest = Sha256::digest(chunk);
			block_hashes.extend_from_slice(&digest);
		}
		remaining -= want as u64;
	}

	let file_sha256 = hex_lower(&file_hasher.finalize());
	Ok(BlockHashesResult {
		file_size,
		block_size: BLOCK_SIZE,
		block_count,
		file_sha256,
		block_hashes,
	})
}

/// Computes the lowercase hex SHA-256 digest of a file.
pub fn sha256_file(path: &Path) -> Result<String, BlockdiffError> {
	let mut file = open_for_sequential_scan(path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open '{}' for checksum", path.display()), err)
	})?;
	sha256_open_file(&mut file, path)
}

static ZERO_HASH_BUF: [u8; 65_536] = [0u8; 65_536];

/// Computes the lowercase hex SHA-256 digest of an already-open file from offset 0 to EOF.
///
/// Uses `SparseRunCursor` when supported by the host filesystem so large sparse images hash
/// unallocated zero holes directly from an L1-hot static zero buffer without kernel `read()`
/// copies or page faults, producing a byte-identical digest to a sequential scan.
pub fn sha256_open_file(file: &mut File, path: &Path) -> Result<String, BlockdiffError> {
	let file_size = file
		.metadata()
		.map_err(|err| {
			BlockdiffError::io(format!("Failed to stat '{}' for checksum", path.display()), err)
		})?
		.len();
	let mut cursor = SparseRunCursor::new(file, file_size);
	let mut hasher = Sha256::new();
	let mut buf = vec![0u8; COPY_BUF_LEN];
	let mut pos: u64 = 0;
	while pos < file_size {
		let (is_hole, seg_end) = cursor.classify(file, pos);
		let mut rem = seg_end - pos;
		if is_hole {
			while rem > 0 {
				let take = rem.min(ZERO_HASH_BUF.len() as u64) as usize;
				hasher.update(&ZERO_HASH_BUF[..take]);
				rem -= take as u64;
			}
			pos = seg_end;
		} else {
			file.seek(SeekFrom::Start(pos)).map_err(|err| {
				BlockdiffError::io(format!("Failed to seek '{}'", path.display()), err)
			})?;
			while rem > 0 {
				let want = rem.min(buf.len() as u64) as usize;
				let n = file.read(&mut buf[..want]).map_err(|err| {
					BlockdiffError::io(format!("Failed to read '{}' for checksum", path.display()), err)
				})?;
				if n == 0 {
					return Err(BlockdiffError::io(
						format!("Unexpected EOF while checksumming '{}'", path.display()),
						io::Error::new(io::ErrorKind::UnexpectedEof, "truncated file"),
					));
				}
				hasher.update(&buf[..n]);
				rem -= n as u64;
				pos += n as u64;
			}
		}
	}
	Ok(hex_lower(&hasher.finalize()))
}

/// Verifies that an already-cloned private temp file matches the expected base length and optional
/// SHA-256 digest (preventing a verify-then-clone swap race).
pub fn verify_temp_base(
	temp_file: &mut File,
	temp_path: &Path,
	expected_size: u64,
	expected_sha256: Option<&str>,
) -> Result<(), BlockdiffError> {
	let actual_size = temp_file
		.metadata()
		.map_err(|err| {
			BlockdiffError::io(format!("Failed to stat cloned base '{}'", temp_path.display()), err)
		})?
		.len();
	if actual_size != expected_size {
		return Err(BlockdiffError::BaseSizeMismatch {
			expected: expected_size,
			actual: actual_size,
		});
	}
	if let Some(expected_hash) = expected_sha256 {
		let normalized = expected_hash.to_ascii_lowercase();
		let actual_hash = sha256_open_file(temp_file, temp_path)?;
		if actual_hash != normalized {
			return Err(BlockdiffError::BaseHashMismatch {
				expected: normalized,
				actual: actual_hash,
			});
		}
	}
	Ok(())
}

/// Copies an entire open base file from offset 0 into `dst`, checking its exact byte count and
/// computing its SHA-256 in a single pass so the verified bytes are guaranteed identical to `dst`.
pub fn copy_and_verify_base(
	base: &mut File,
	base_path: &Path,
	dst: &mut File,
	dst_path: &Path,
	expected_size: u64,
	expected_sha256: Option<&str>,
	buf: &mut [u8],
) -> Result<(), BlockdiffError> {
	base.seek(SeekFrom::Start(0)).map_err(|err| {
		BlockdiffError::io(format!("Failed to seek '{}'", base_path.display()), err)
	})?;
	dst.seek(SeekFrom::Start(0))
		.map_err(|err| BlockdiffError::io(format!("Failed to seek '{}'", dst_path.display()), err))?;
	let mut hasher = expected_sha256.map(|_| Sha256::new());
	let mut total = 0u64;
	loop {
		let n = base.read(buf).map_err(|err| {
			BlockdiffError::io(format!("Failed to read base file '{}'", base_path.display()), err)
		})?;
		if n == 0 {
			break;
		}
		total = total
			.checked_add(n as u64)
			.ok_or_else(|| BlockdiffError::corrupt("base file length overflows u64"))?;
		if total > expected_size {
			return Err(BlockdiffError::BaseSizeMismatch { expected: expected_size, actual: total });
		}
		if let Some(h) = hasher.as_mut() {
			h.update(&buf[..n]);
		}
		// Preserve all-zero holes on sparse files by seeking past all-zero chunks instead of writing zeros.
		if buf[..n].iter().all(|&b| b == 0) {
			dst.seek(SeekFrom::Current(n as i64)).map_err(|err| {
				BlockdiffError::io(
					format!("Failed to seek sparse hole in '{}'", dst_path.display()),
					err,
				)
			})?;
		} else {
			dst.write_all(&buf[..n]).map_err(|err| {
				BlockdiffError::io(format!("Failed to write cloned base '{}'", dst_path.display()), err)
			})?;
		}
	}
	if total != expected_size {
		return Err(BlockdiffError::BaseSizeMismatch { expected: expected_size, actual: total });
	}
	if let (Some(expected_hash), Some(h)) = (expected_sha256, hasher) {
		let normalized = expected_hash.to_ascii_lowercase();
		let actual_hash = hex_lower(&h.finalize());
		if actual_hash != normalized {
			return Err(BlockdiffError::BaseHashMismatch {
				expected: normalized,
				actual: actual_hash,
			});
		}
	}
	Ok(())
}

pub fn hex_lower(bytes: &[u8]) -> String {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	let mut out = String::with_capacity(bytes.len() * 2);
	for &b in bytes {
		out.push(HEX[(b >> 4) as usize] as char);
		out.push(HEX[(b & 0x0f) as usize] as char);
	}
	out
}

/// Reads and strictly validates a `.bdiff` header from an open file in fixed 64 KiB chunks.
///
/// Fails at the first invalid range without allocating a buffer sized to an untrusted header count,
/// preventing OOM aborts on hostile sparse `.bdiff` files.
pub fn read_and_validate_header(
	file: &mut File,
	path: &Path,
) -> Result<(BDiffHeader, u64, u64), BlockdiffError> {
	const STREAM_CHUNK_RANGES: usize = 4096; // 4096 * 16 = 64 KiB fixed read buffer

	let file_len = file
		.metadata()
		.map_err(|err| BlockdiffError::io(format!("Failed to stat '{}'", path.display()), err))?
		.len();
	if file_len < HEADER_FIXED_LEN {
		return Err(BlockdiffError::corrupt(format!(
			"file '{}' is too short for bdiff header ({file_len} bytes)",
			path.display()
		)));
	}

	file
		.seek(SeekFrom::Start(0))
		.map_err(|err| BlockdiffError::io(format!("Failed to seek '{}'", path.display()), err))?;
	let mut prefix_bytes = [0u8; 32];
	read_exact_checked(file, &mut prefix_bytes, path)?;
	let prefix = parse_header_prefix(&prefix_bytes, file_len)?;

	let total_ranges = usize::try_from(prefix.range_count)
		.map_err(|_| BlockdiffError::corrupt("range count exceeds addressable memory"))?;

	let mut ranges: Vec<DiffRange> = Vec::new();
	let mut chunk_buf = vec![0u8; STREAM_CHUNK_RANGES * 16];
	let mut prev_end = 0u64;
	let mut total_data = 0u64;
	let mut parsed_count = 0usize;

	while parsed_count < total_ranges {
		let batch = (total_ranges - parsed_count).min(STREAM_CHUNK_RANGES);
		let byte_len = batch * 16;
		read_exact_checked(file, &mut chunk_buf[..byte_len], path)?;

		// Validate every range in this chunk before reserving memory for it.
		for i in 0..batch {
			let base = i * 16;
			let offset = u64::from_le_bytes([
				chunk_buf[base],
				chunk_buf[base + 1],
				chunk_buf[base + 2],
				chunk_buf[base + 3],
				chunk_buf[base + 4],
				chunk_buf[base + 5],
				chunk_buf[base + 6],
				chunk_buf[base + 7],
			]);
			let length = u64::from_le_bytes([
				chunk_buf[base + 8],
				chunk_buf[base + 9],
				chunk_buf[base + 10],
				chunk_buf[base + 11],
				chunk_buf[base + 12],
				chunk_buf[base + 13],
				chunk_buf[base + 14],
				chunk_buf[base + 15],
			]);
			let range = DiffRange { logical_offset: offset, length };
			validate_next_range(
				(parsed_count + i) as u64,
				range,
				prefix.target_size,
				&mut prev_end,
				&mut total_data,
			)?;
			if ranges.len() == ranges.capacity() {
				let grow = (total_ranges - (parsed_count + i)).min(STREAM_CHUNK_RANGES);
				ranges
					.try_reserve(grow)
					.map_err(|_| BlockdiffError::corrupt("insufficient memory for bdiff range table"))?;
			}
			ranges.push(range);
		}
		parsed_count += batch;
	}

	let expected_len = prefix
		.data_start
		.checked_add(total_data)
		.ok_or_else(|| BlockdiffError::corrupt("expected bdiff file length overflows u64"))?;
	if expected_len != file_len {
		return Err(BlockdiffError::corrupt(format!(
			"file length mismatch: header declares {expected_len} bytes ({} header + {total_data} data), got {file_len} bytes",
			prefix.data_start
		)));
	}

	let header = BDiffHeader {
		magic: *MAGIC,
		target_size: prefix.target_size,
		base_size: prefix.base_size,
		ranges,
	};
	Ok((header, prefix.data_start, file_len))
}

/// Creates a `.bdiff` file by comparing 4 KiB blocks against `base_path`, `base_block_hashes`,
/// or an empty sparse file when neither is supplied.
#[allow(clippy::too_many_arguments)]
pub fn create_diff_content(
	bdiff_output: &Path,
	target_path: &Path,
	base_path: Option<&Path>,
	base_block_hashes: Option<&[u8]>,
	explicit_base_size: Option<u64>,
	reported_engine: CaptureEngine,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_content_with_base(
		bdiff_output,
		target_path,
		base_path.map(crate::DiffBase::Path),
		base_block_hashes,
		explicit_base_size,
		reported_engine,
		verify,
		max_target_bytes,
		range_budget,
	)
}

#[allow(clippy::too_many_arguments)]
pub fn create_diff_content_with_base(
	bdiff_output: &Path,
	target_path: &Path,
	base: Option<crate::DiffBase<'_>>,
	base_block_hashes: Option<&[u8]>,
	explicit_base_size: Option<u64>,
	reported_engine: CaptureEngine,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	let mut target = open_for_sequential_scan(target_path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open target file '{}'", target_path.display()), err)
	})?;
	create_diff_content_from_file_with_base(
		bdiff_output,
		&mut target,
		target_path,
		base,
		base_block_hashes,
		explicit_base_size,
		reported_engine,
		verify,
		max_target_bytes,
		range_budget,
	)
}

/// Same as [`create_diff_content`], operating on an already-open `target` file handle (for example
/// a read-only descriptor received from a privileged mount helper over `SCM_RIGHTS`) without
/// reopening any path.
#[allow(clippy::too_many_arguments)]
pub fn create_diff_content_from_file(
	bdiff_output: &Path,
	target: &mut File,
	target_path: &Path,
	base_path: Option<&Path>,
	base_block_hashes: Option<&[u8]>,
	explicit_base_size: Option<u64>,
	reported_engine: CaptureEngine,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_content_from_file_with_base(
		bdiff_output,
		target,
		target_path,
		base_path.map(crate::DiffBase::Path),
		base_block_hashes,
		explicit_base_size,
		reported_engine,
		verify,
		max_target_bytes,
		range_budget,
	)
}

#[allow(clippy::too_many_arguments)]
pub fn create_diff_content_from_file_with_base(
	bdiff_output: &Path,
	target: &mut File,
	target_path: &Path,
	base: Option<crate::DiffBase<'_>>,
	base_block_hashes: Option<&[u8]>,
	explicit_base_size: Option<u64>,
	reported_engine: CaptureEngine,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	let target_meta = target.metadata().map_err(|err| {
		BlockdiffError::io(format!("Failed to stat '{}'", target_path.display()), err)
	})?;
	if !target_meta.is_file() {
		return Err(BlockdiffError::invalid_input(format!(
			"target '{}' is not a regular file",
			target_path.display()
		)));
	}
	let target_size = target_meta.len();
	if target_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("target file size exceeds i64::MAX"));
	}
	// The diff reads the target only up to this size, and only with positioned reads, so a limit
	// checked here bounds every read even while another holder of the descriptor moves its cursor.
	BlockdiffError::check_target_size(target_size, max_target_bytes)?;
	advise_sequential(target);

	let (base_size, diff_ranges) = if let Some(hashes) = base_block_hashes {
		let b_size = match (explicit_base_size, base) {
			(Some(s), _) => s,
			(None, Some(crate::DiffBase::Path(bp))) => std::fs::metadata(bp)
				.map_err(|err| {
					BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
				})?
				.len(),
			(None, Some(crate::DiffBase::File(bf, label))) => bf
				.metadata()
				.map_err(|err| {
					BlockdiffError::io(format!("Failed to stat base file '{}'", label.display()), err)
				})?
				.len(),
			(None, None) => {
				return Err(BlockdiffError::invalid_input(
					"base_size is required when base_block_hashes is supplied without base_file",
				));
			},
		};
		if b_size > i64::MAX as u64 {
			return Err(BlockdiffError::invalid_input("base file size exceeds i64::MAX"));
		}
		let expected_blocks = if b_size == 0 { 0 } else { b_size.div_ceil(BLOCK_SIZE) };
		let expected_hash_bytes = expected_blocks
			.checked_mul(32)
			.ok_or_else(|| BlockdiffError::invalid_input("base block hash count overflows"))?;
		if hashes.len() as u64 != expected_hash_bytes {
			return Err(BlockdiffError::invalid_input(format!(
				"base_block_hashes length {} does not match base_size {} (expected {} bytes)",
				hashes.len(),
				b_size,
				expected_hash_bytes
			)));
		}
		let ranges = diff_target_against_hashes(target, target_path, target_size, hashes, b_size)?;
		(b_size, ranges)
	} else if let Some(base_src) = base {
		match base_src {
			crate::DiffBase::Path(bp) => {
				let mut base_handle = open_for_sequential_scan(bp).map_err(|err| {
					BlockdiffError::io(format!("Failed to open base file '{}'", bp.display()), err)
				})?;
				let b_size = base_handle
					.metadata()
					.map_err(|err| {
						BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
					})?
					.len();
				if b_size > i64::MAX as u64 {
					return Err(BlockdiffError::invalid_input("base file size exceeds i64::MAX"));
				}
				let ranges = diff_target_against_base(
					target,
					target_path,
					target_size,
					&mut base_handle,
					bp,
					b_size,
				)?;
				(b_size, ranges)
			},
			crate::DiffBase::File(base_handle, label) => {
				let base_meta = base_handle.metadata().map_err(|err| {
					BlockdiffError::io(format!("Failed to stat base file '{}'", label.display()), err)
				})?;
				if !base_meta.is_file() {
					return Err(BlockdiffError::invalid_input(format!(
						"base '{}' is not a regular file",
						label.display()
					)));
				}
				let b_size = base_meta.len();
				if b_size > i64::MAX as u64 {
					return Err(BlockdiffError::invalid_input("base file size exceeds i64::MAX"));
				}
				advise_sequential(base_handle);
				let ranges = diff_target_against_base(
					target,
					target_path,
					target_size,
					base_handle,
					label,
					b_size,
				)?;
				(b_size, ranges)
			},
		}
	} else {
		let ranges = diff_target_against_zeros(target, target_path, target_size)?;
		(0, ranges)
	};
	let diff_ranges = match &range_budget {
		Some(budget) => coalesce_ranges(diff_ranges, budget),
		None => diff_ranges,
	};

	write_bdiff_from_ranges(
		bdiff_output,
		target,
		target_path,
		target_size,
		base_size,
		diff_ranges,
		reported_engine,
		false,
		verify,
	)
}

fn push_block_range(ranges: &mut Vec<DiffRange>, offset: u64, len: u64) {
	if let Some(last) = ranges.last_mut()
		&& last.logical_offset + last.length == offset
	{
		last.length += len;
		return;
	}
	ranges.push(DiffRange { logical_offset: offset, length: len });
}

pub(crate) const LINUX_EXT4_SUPER_MAGIC: i64 = 0xEF53;
pub(crate) const LINUX_XFS_SUPER_MAGIC: i64 = 0x5846_5342;
pub(crate) const LINUX_BTRFS_SUPER_MAGIC: i64 = 0x9123_683E;
pub(crate) const LINUX_TMPFS_MAGIC: i64 = 0x0102_1994;

/// Returns whether sparse-hole skipping is permitted for `(os, linux_fs_magic)` without a probe.
///
/// - Disabled unconditionally on macOS (GNU coreutils bug #61386: APFS `SEEK_DATA` can report
///   freshly written data as a hole).
/// - Enabled on Linux without a probe on `ext4`, `xfs`, `btrfs` and `tmpfs`, after flushing the
///   descriptor with `fdatasync`/`fsync`. Other Linux file systems are probed once per device by
///   `prepare_linux_seek_data` unless `linux_seek_data_denied` rules them out.
/// - Enabled on Windows via `FSCTL_QUERY_ALLOCATED_RANGES`.
pub(crate) fn sparse_query_allowed(os: TargetOs, linux_fs_magic: Option<i64>) -> bool {
	match os {
		TargetOs::MacOs | TargetOs::Other => false,
		TargetOs::Windows => true,
		TargetOs::Linux => matches!(
			linux_fs_magic,
			Some(
				LINUX_EXT4_SUPER_MAGIC
					| LINUX_XFS_SUPER_MAGIC
					| LINUX_BTRFS_SUPER_MAGIC
					| LINUX_TMPFS_MAGIC
			)
		),
	}
}

/// Linux file systems whose `SEEK_DATA`/`SEEK_HOLE` answers can change between a probe and a
/// later read (ZFS's dirty-data hole reports, FUSE servers, NFS and SMB servers), so they are
/// always read in full.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn linux_seek_data_denied(linux_fs_magic: i64) -> bool {
	matches!(
		linux_fs_magic,
		0x2FC1_2FC1 // ZFS
			| 0x6573_5546 // FUSE
			| 0x6969 // NFS
			| 0xFF53_4D42 // CIFS
			| 0xFE53_4D42 // SMB2
			| 0x517B // SMB
	)
}

/// Layout of the probe file: data, a hole, data, then a trailing hole.
#[cfg(any(target_os = "linux", test))]
pub(crate) const SEEK_PROBE_DATA_LEN: i64 = 64 * 1024;
#[cfg(any(target_os = "linux", test))]
pub(crate) const SEEK_PROBE_SECOND_DATA: i64 = 1024 * 1024;
#[cfg(any(target_os = "linux", test))]
pub(crate) const SEEK_PROBE_FILE_LEN: i64 = 2 * 1024 * 1024;

/// The two `lseek` questions the probe asks.
#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SeekTo {
	Data,
	Hole,
}

/// Whether `SEEK_DATA`/`SEEK_HOLE` answers (given by `seek(offset, to)`, `None` for ENXIO or
/// another error) describe the probe layout exactly enough to skip holes safely: no data may be
/// reported as a hole, and the first hole must be found (a file system that reports one data run
/// up to EOF gives no benefit, so it is read in full).
#[cfg(any(target_os = "linux", test))]
pub(crate) fn seek_probe_layout_exact(seek: &mut dyn FnMut(i64, SeekTo) -> Option<i64>) -> bool {
	let first_data = seek(0, SeekTo::Data);
	let Some(first_hole) = seek(0, SeekTo::Hole) else { return false };
	if first_data != Some(0) || !(SEEK_PROBE_DATA_LEN..=SEEK_PROBE_SECOND_DATA).contains(&first_hole)
	{
		return false;
	}
	let Some(second_data) = seek(first_hole, SeekTo::Data) else { return false };
	if !(first_hole..=SEEK_PROBE_SECOND_DATA).contains(&second_data) {
		return false;
	}
	let Some(second_hole) = seek(second_data, SeekTo::Hole) else { return false };
	second_hole >= SEEK_PROBE_SECOND_DATA + SEEK_PROBE_DATA_LEN
}

/// Writes the probe layout into an unnamed file in `dir` (named and unlinked at once where
/// `O_TMPFILE` is unsupported), flushes it, and checks the `SEEK_DATA`/`SEEK_HOLE` answers.
/// `None` when the probe file could not be made (for example a read-only folder).
#[cfg(target_os = "linux")]
fn probe_linux_seek_data(dir: &Path) -> Option<bool> {
	use std::ffi::CString;
	use std::os::unix::ffi::OsStrExt;
	use std::os::unix::fs::{FileExt, OpenOptionsExt};

	let c_dir = CString::new(dir.as_os_str().as_bytes()).ok()?;
	// SAFETY: `c_dir` is a valid NUL-terminated path; the returned descriptor is owned below.
	let fd = unsafe {
		libc::open(c_dir.as_ptr(), libc::O_TMPFILE | libc::O_RDWR | libc::O_CLOEXEC, 0o600)
	};
	let file = if fd >= 0 {
		use std::os::fd::FromRawFd;
		// SAFETY: `fd` was just returned by `open` and is not owned elsewhere.
		unsafe { File::from_raw_fd(fd) }
	} else {
		let name =
			dir.join(format!(".blockdiff-seek-probe-{}-{:x}", std::process::id(), probe_nonce()));
		let file =
			OpenOptions::new().read(true).write(true).create_new(true).mode(0o600).open(&name).ok()?;
		let _ = std::fs::remove_file(&name);
		file
	};
	let data = vec![0xA5_u8; SEEK_PROBE_DATA_LEN as usize];
	file.write_all_at(&data, 0).ok()?;
	file.write_all_at(&data, SEEK_PROBE_SECOND_DATA as u64).ok()?;
	file.set_len(SEEK_PROBE_FILE_LEN as u64).ok()?;
	file.sync_data().ok()?;
	use std::os::fd::AsRawFd;
	let raw = file.as_raw_fd();
	let mut seek = |offset: i64, to: SeekTo| -> Option<i64> {
		let whence = match to {
			SeekTo::Data => libc::SEEK_DATA,
			SeekTo::Hole => libc::SEEK_HOLE,
		};
		// SAFETY: `raw` is an open descriptor owned by `file` for the whole closure lifetime.
		let at = unsafe { libc::lseek64(raw, offset, whence) };
		(at >= 0).then_some(at)
	};
	Some(seek_probe_layout_exact(&mut seek))
}

#[cfg(target_os = "linux")]
fn probe_nonce() -> u64 {
	use std::time::{SystemTime, UNIX_EPOCH};
	SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0)
}

/// Probe verdicts per device (`st_dev`), so each file system is probed once per process.
#[cfg(target_os = "linux")]
fn seek_probe_cache() -> &'static std::sync::Mutex<std::collections::HashMap<u64, bool>> {
	static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<u64, bool>>> =
		std::sync::OnceLock::new();
	CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Decides whether `SEEK_DATA` may be trusted on the file system holding `fd`: the allowlist
/// answers at once, the denylist refuses, and any other file system is probed once per device in
/// the folder that holds the file.
#[cfg(target_os = "linux")]
fn linux_seek_data_trusted(file: &File, fs_magic: i64) -> bool {
	use std::os::fd::AsRawFd;
	use std::os::unix::fs::MetadataExt;
	if sparse_query_allowed(TargetOs::Linux, Some(fs_magic)) {
		return true;
	}
	if linux_seek_data_denied(fs_magic) {
		return false;
	}
	let Ok(meta) = file.metadata() else { return false };
	let dev = meta.dev();
	let fd = file.as_raw_fd();
	if let Ok(cache) = seek_probe_cache().lock()
		&& let Some(&verdict) = cache.get(&dev)
	{
		return verdict;
	}
	let Ok(path) = std::fs::read_link(format!("/proc/self/fd/{fd}")) else { return false };
	let Some(dir) = path.parent() else { return false };
	let Some(verdict) = probe_linux_seek_data(dir) else { return false };
	if let Ok(mut cache) = seek_probe_cache().lock() {
		cache.insert(dev, verdict);
	}
	verdict
}

/// Checks that `SEEK_DATA` can be trusted on the file system holding `file` (see
/// `linux_seek_data_trusted`) and flushes dirty page-cache data on the read-only descriptor
/// before it is used.
#[cfg(target_os = "linux")]
pub(crate) fn prepare_linux_seek_data(file: &File) -> bool {
	use std::os::fd::AsRawFd;
	let fd = file.as_raw_fd();
	let mut buf: libc::statfs = unsafe { std::mem::zeroed() };
	// SAFETY: `fd` is open and `buf` is a valid out-pointer.
	if unsafe { libc::fstatfs(fd, &mut buf) } != 0 {
		return false;
	}
	if !linux_seek_data_trusted(file, buf.f_type as i64) {
		return false;
	}
	loop {
		// SAFETY: POSIX/Linux allow `fdatasync` on a read-only regular file descriptor.
		let rc = unsafe { libc::fdatasync(fd) };
		if rc == 0 {
			return true;
		}
		if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
			continue;
		}
		break;
	}
	loop {
		// SAFETY: fallback to `fsync` if `fdatasync` is rejected.
		let rc = unsafe { libc::fsync(fd) };
		if rc == 0 {
			return true;
		}
		if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
			continue;
		}
		return false;
	}
}

/// Tracks allocated data runs on sparse files so the portable content engine skips unallocated
/// holes without reading or hashing gigabytes of zero bytes:
/// - Linux (`ext4`/`xfs`/`btrfs`/`tmpfs`, or another file system whose probe passed; after
///   `fdatasync`/`fsync`): `lseek(SEEK_DATA / SEEK_HOLE)`
/// - macOS: disabled (always treats the full file as data; avoids macOS `SEEK_DATA` data-loss bug)
/// - Windows: `DeviceIoControl(FSCTL_QUERY_ALLOCATED_RANGES)`
///
/// Falls back transparently to treating the whole file as a single data run when the filesystem
/// cannot be trusted with sparse extent queries.
struct SparseRunCursor {
	file_size: u64,
	supported: bool,
	/// Current or next known allocated run `[run_start, run_end)`.
	/// When `pos < run_start`, `[pos, run_start)` is guaranteed to be a sparse hole (all zeros).
	run_start: u64,
	run_end: u64,
}

impl SparseRunCursor {
	fn new(file: &File, file_size: u64) -> Self {
		#[cfg(target_os = "linux")]
		let supported = prepare_linux_seek_data(file);
		#[cfg(not(target_os = "linux"))]
		let supported = {
			let _ = file;
			sparse_query_allowed(TargetOs::current(), None)
		};
		Self { file_size, supported, run_start: 0, run_end: 0 }
	}

	/// Advances internal run metadata so that `pos < run_end` (or `run_start == file_size` if no
	/// data remains at or after `pos`). Returns `(is_hole_at_pos, segment_end)` where:
	/// - if `is_hole_at_pos` is true, `[pos, segment_end)` is guaranteed to be an all-zero hole;
	/// - if `is_hole_at_pos` is false, `[pos, segment_end)` may contain non-zero data.
	fn classify(&mut self, file: &File, pos: u64) -> (bool, u64) {
		if pos >= self.file_size {
			return (true, self.file_size);
		}
		if !self.supported {
			return (false, self.file_size);
		}
		if pos >= self.run_end {
			match query_next_data_run(file, pos, self.file_size) {
				Some((start, end)) => {
					self.run_start = start.max(pos).min(self.file_size);
					self.run_end = end.max(self.run_start).min(self.file_size);
				},
				None => {
					self.supported = false;
					self.run_start = 0;
					self.run_end = self.file_size;
					return (false, self.file_size);
				},
			}
		}
		if pos < self.run_start {
			(true, self.run_start.min(self.file_size))
		} else {
			(false, self.run_end.min(self.file_size))
		}
	}
}

#[cfg(target_os = "linux")]
fn query_next_data_run(file: &File, pos: u64, file_size: u64) -> Option<(u64, u64)> {
	use std::os::fd::AsRawFd;
	let fd = file.as_raw_fd();
	let pos_i64 = i64::try_from(pos).ok()?;
	// SAFETY: `fd` is an open file descriptor on a trusted Linux FS synced by `prepare_linux_seek_data`.
	let data_start = unsafe { libc::lseek64(fd, pos_i64, libc::SEEK_DATA) };
	if data_start < 0 {
		if io::Error::last_os_error().raw_os_error() == Some(libc::ENXIO) {
			return Some((file_size, file_size));
		}
		return None;
	}
	let start = (data_start as u64).min(file_size);
	if start >= file_size {
		return Some((file_size, file_size));
	}
	// SAFETY: `fd` is an open file descriptor and `SEEK_HOLE` finds the end of this data run.
	let hole_start = unsafe { libc::lseek64(fd, data_start, libc::SEEK_HOLE) };
	let end = if hole_start < 0 { file_size } else { (hole_start as u64).max(start).min(file_size) };
	Some((start, end))
}

#[cfg(target_os = "macos")]
fn query_next_data_run(_file: &File, _pos: u64, _file_size: u64) -> Option<(u64, u64)> {
	// Disabled on macOS: APFS/macOS SEEK_DATA can report freshly written data as a hole
	// (GNU coreutils bug #61386). Treat the whole file as data instead.
	None
}

#[cfg(windows)]
fn query_next_data_run(file: &File, pos: u64, file_size: u64) -> Option<(u64, u64)> {
	use std::os::windows::io::AsRawHandle;
	use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, HANDLE};
	use windows_sys::Win32::System::IO::DeviceIoControl;
	use windows_sys::Win32::System::Ioctl::{
		FILE_ALLOCATED_RANGE_BUFFER, FSCTL_QUERY_ALLOCATED_RANGES,
	};

	let rem = file_size.saturating_sub(pos);
	if rem == 0 {
		return Some((file_size, file_size));
	}
	let query = FILE_ALLOCATED_RANGE_BUFFER {
		FileOffset: i64::try_from(pos).ok()?,
		Length: i64::try_from(rem).ok()?,
	};
	let mut out = FILE_ALLOCATED_RANGE_BUFFER { FileOffset: 0, Length: 0 };
	let mut bytes_returned = 0u32;
	let ok = unsafe {
		DeviceIoControl(
			file.as_raw_handle() as HANDLE,
			FSCTL_QUERY_ALLOCATED_RANGES,
			(&query as *const FILE_ALLOCATED_RANGE_BUFFER).cast(),
			std::mem::size_of::<FILE_ALLOCATED_RANGE_BUFFER>() as u32,
			(&mut out as *mut FILE_ALLOCATED_RANGE_BUFFER).cast(),
			std::mem::size_of::<FILE_ALLOCATED_RANGE_BUFFER>() as u32,
			&mut bytes_returned,
			std::ptr::null_mut(),
		)
	};
	if ok == 0 && io::Error::last_os_error().raw_os_error() != Some(ERROR_MORE_DATA as i32) {
		return None;
	}
	if (bytes_returned as usize) < std::mem::size_of::<FILE_ALLOCATED_RANGE_BUFFER>() {
		return Some((file_size, file_size));
	}
	let start = u64::try_from(out.FileOffset).ok()?.min(file_size);
	let len = u64::try_from(out.Length).ok()?;
	let end = start.saturating_add(len).min(file_size);
	Some((start, end))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn query_next_data_run(_file: &File, _pos: u64, _file_size: u64) -> Option<(u64, u64)> {
	None
}

#[cfg(test)]
#[allow(dead_code)]
pub(crate) fn query_next_data_run_for_test(
	file: &File,
	pos: u64,
	file_size: u64,
) -> Option<(u64, u64)> {
	#[cfg(target_os = "linux")]
	if !prepare_linux_seek_data(file) {
		return None;
	}
	query_next_data_run(file, pos, file_size)
}

/// Reads into `buf` from `offset` of `file` in one positioned read (`pread` on Unix, `ReadFile` at
/// an offset on Windows). It never reads at the file's cursor, which a duplicated descriptor
/// shares with every other holder, so which bytes it reads can't be changed from outside.
fn read_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<usize> {
	#[cfg(unix)]
	{
		use std::os::unix::fs::FileExt;
		file.read_at(buf, offset)
	}
	#[cfg(windows)]
	{
		use std::os::windows::fs::FileExt;
		file.seek_read(buf, offset)
	}
}

/// Fills `buf` with the bytes at `offset` of `file`, with positioned reads only.
fn read_at_checked(
	file: &File,
	offset: u64,
	buf: &mut [u8],
	path: &Path,
) -> Result<(), BlockdiffError> {
	let mut filled = 0usize;
	while filled < buf.len() {
		match read_at(file, &mut buf[filled..], offset + filled as u64) {
			Ok(0) => {
				return Err(BlockdiffError::corrupt(format!(
					"unexpected EOF reading '{}'",
					path.display()
				)));
			},
			Ok(n) => filled += n,
			Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
			Err(err) => {
				return Err(BlockdiffError::io(format!("Failed to read '{}'", path.display()), err));
			},
		}
	}
	Ok(())
}

fn compute_aligned_window_end(offset: u64, limit_end: u64, target_size: u64) -> u64 {
	let capped = limit_end.min(target_size).min(offset.saturating_add(SCAN_CHUNK_LEN as u64));
	if capped >= target_size {
		return target_size;
	}
	let aligned = (capped / BLOCK_SIZE) * BLOCK_SIZE;
	if aligned > offset { aligned } else { (offset + BLOCK_SIZE).min(target_size) }
}

fn diff_target_against_zeros(
	target: &mut File,
	target_path: &Path,
	target_size: u64,
) -> Result<Vec<DiffRange>, BlockdiffError> {
	let mut ranges = Vec::new();
	let buf_len = usize::try_from(target_size.min(SCAN_CHUNK_LEN as u64))
		.unwrap_or(SCAN_CHUNK_LEN)
		.max(BLOCK_LEN_USIZE);
	let mut buf = vec![0u8; buf_len];
	let mut t_cursor = SparseRunCursor::new(target, target_size);
	let mut offset = 0u64;

	while offset < target_size {
		let (is_hole, seg_end) = t_cursor.classify(target, offset);
		if is_hole {
			let skip_to =
				if seg_end >= target_size { target_size } else { (seg_end / BLOCK_SIZE) * BLOCK_SIZE };
			if skip_to > offset {
				offset = skip_to;
				continue;
			}
		}

		let win_end = compute_aligned_window_end(offset, seg_end, target_size);
		let win_len = usize::try_from(win_end - offset).expect("window fits in usize");
		if is_hole && win_end <= seg_end {
			offset = win_end;
			continue;
		}
		read_at_checked(target, offset, &mut buf[..win_len], target_path)?;
		let mut rel = 0usize;
		while rel < win_len {
			let blk_len = (win_len - rel).min(BLOCK_LEN_USIZE);
			if buf[rel..rel + blk_len].iter().any(|&b| b != 0) {
				push_block_range(&mut ranges, offset + rel as u64, blk_len as u64);
			}
			rel += blk_len;
		}
		offset = win_end;
	}
	Ok(ranges)
}

fn diff_target_against_base(
	target: &mut File,
	target_path: &Path,
	target_size: u64,
	base: &mut File,
	base_path: &Path,
	base_size: u64,
) -> Result<Vec<DiffRange>, BlockdiffError> {
	let mut ranges = Vec::new();
	let buf_len = usize::try_from(target_size.min(SCAN_CHUNK_LEN as u64))
		.unwrap_or(SCAN_CHUNK_LEN)
		.max(BLOCK_LEN_USIZE);
	let mut t_buf = vec![0u8; buf_len];
	let mut b_buf = vec![0u8; buf_len];
	let mut t_cursor = SparseRunCursor::new(target, target_size);
	let mut b_cursor = SparseRunCursor::new(base, base_size);
	let mut offset = 0u64;

	while offset < target_size {
		let (t_hole, t_seg_end) = t_cursor.classify(target, offset);
		let (b_hole, b_seg_end) =
			if offset < base_size { b_cursor.classify(base, offset) } else { (true, target_size) };

		// Skip any block-aligned span where BOTH target and base are unallocated zero holes.
		if t_hole && b_hole {
			let common_end = t_seg_end.min(b_seg_end).min(target_size);
			let skip_to = if common_end >= target_size {
				target_size
			} else {
				(common_end / BLOCK_SIZE) * BLOCK_SIZE
			};
			if skip_to > offset {
				offset = skip_to;
				continue;
			}
		}

		let win_end = compute_aligned_window_end(offset, t_seg_end.min(b_seg_end), target_size);
		let win_len = usize::try_from(win_end - offset).expect("window fits in usize");
		let t_win_is_hole = t_hole && win_end <= t_seg_end;
		let b_win_is_hole = b_hole && win_end <= b_seg_end;

		if t_win_is_hole && b_win_is_hole {
			offset = win_end;
			continue;
		}

		let base_avail = if b_win_is_hole || offset >= base_size {
			0
		} else {
			usize::try_from((base_size - offset).min(win_len as u64)).expect("window fits in usize")
		};

		// Read target and base in large sequential chunks, overlapping I/O across two threads when
		// both sides need substantial reads so cold-cache comparisons run near disk bandwidth.
		if !t_win_is_hole && base_avail > 0 && win_len >= PARALLEL_READ_THRESHOLD {
			let t_slice = &mut t_buf[..win_len];
			let b_slice = &mut b_buf[..base_avail];
			let (t_res, b_res) = std::thread::scope(|scope| {
				let b_handle = scope.spawn(|| read_at_checked(base, offset, b_slice, base_path));
				let t_res = read_at_checked(target, offset, t_slice, target_path);
				let b_res = b_handle.join().expect("base reader thread panicked");
				(t_res, b_res)
			});
			t_res?;
			b_res?;
		} else {
			if !t_win_is_hole {
				read_at_checked(target, offset, &mut t_buf[..win_len], target_path)?;
			}
			if base_avail > 0 {
				read_at_checked(base, offset, &mut b_buf[..base_avail], base_path)?;
			}
		}

		let mut rel = 0usize;
		while rel < win_len {
			let blk_len = (win_len - rel).min(BLOCK_LEN_USIZE);
			let blk_off = offset + rel as u64;
			let differs = if t_win_is_hole {
				let b_end = base_avail.min(rel + blk_len);
				b_end > rel && b_buf[rel..b_end].iter().any(|&b| b != 0)
			} else if b_win_is_hole || rel >= base_avail {
				t_buf[rel..rel + blk_len].iter().any(|&b| b != 0)
			} else {
				let b_avail_in_blk = (base_avail - rel).min(blk_len);
				t_buf[rel..rel + b_avail_in_blk] != b_buf[rel..rel + b_avail_in_blk]
					|| t_buf[rel + b_avail_in_blk..rel + blk_len].iter().any(|&b| b != 0)
			};
			if differs {
				push_block_range(&mut ranges, blk_off, blk_len as u64);
			}
			rel += blk_len;
		}
		offset = win_end;
	}
	Ok(ranges)
}

fn diff_target_against_hashes(
	target: &mut File,
	target_path: &Path,
	target_size: u64,
	base_hashes: &[u8],
	base_size: u64,
) -> Result<Vec<DiffRange>, BlockdiffError> {
	let zero_block = [0u8; BLOCK_LEN_USIZE];
	let zero_block_hash: [u8; 32] = Sha256::digest(zero_block).into();
	let mut ranges = Vec::new();
	let buf_len = usize::try_from(target_size.min(SCAN_CHUNK_LEN as u64))
		.unwrap_or(SCAN_CHUNK_LEN)
		.max(BLOCK_LEN_USIZE);
	let mut buf = vec![0u8; buf_len];
	let mut t_cursor = SparseRunCursor::new(target, target_size);
	let mut offset = 0u64;

	while offset < target_size {
		let (t_hole, t_seg_end) = t_cursor.classify(target, offset);

		// Past base EOF and inside a target hole: both sides are zero -> jump past whole hole.
		if t_hole && offset >= base_size {
			let skip_to = if t_seg_end >= target_size {
				target_size
			} else {
				(t_seg_end / BLOCK_SIZE) * BLOCK_SIZE
			};
			if skip_to > offset {
				offset = skip_to;
				continue;
			}
		}

		let win_end = compute_aligned_window_end(offset, t_seg_end, target_size);
		let win_len = usize::try_from(win_end - offset).expect("window fits in usize");
		let t_win_is_hole = t_hole && win_end <= t_seg_end;
		if !t_win_is_hole {
			read_at_checked(target, offset, &mut buf[..win_len], target_path)?;
		}

		let mut rel = 0usize;
		while rel < win_len {
			let blk_len = (win_len - rel).min(BLOCK_LEN_USIZE);
			let blk_off = offset + rel as u64;
			let block_idx = usize::try_from(blk_off / BLOCK_SIZE).expect("block index fits");
			let same = if blk_off >= base_size {
				if t_win_is_hole { true } else { buf[rel..rel + blk_len].iter().all(|&b| b == 0) }
			} else {
				let base_block_len =
					usize::try_from((base_size - blk_off).min(BLOCK_SIZE)).expect("BLOCK_SIZE fits");
				if blk_len == base_block_len {
					let expected = &base_hashes[block_idx * 32..(block_idx + 1) * 32];
					if t_win_is_hole && blk_len == BLOCK_LEN_USIZE {
						zero_block_hash.as_slice() == expected
					} else if t_win_is_hole {
						Sha256::digest(&zero_block[..blk_len]).as_slice() == expected
					} else {
						Sha256::digest(&buf[rel..rel + blk_len]).as_slice() == expected
					}
				} else {
					false
				}
			};
			if !same {
				push_block_range(&mut ranges, blk_off, blk_len as u64);
			}
			rel += blk_len;
		}
		offset = win_end;
	}
	Ok(ranges)
}

/// Writes a `.bdiff` file atomically by copying `ranges` from `target` using portable buffered I/O.
#[allow(clippy::too_many_arguments)]
pub fn write_bdiff_from_ranges(
	bdiff_output: &Path,
	target: &mut File,
	target_path: &Path,
	target_size: u64,
	base_size: u64,
	diff_ranges: Vec<DiffRange>,
	engine: CaptureEngine,
	shared_extents_found: bool,
	verify: bool,
) -> Result<CreateResult, BlockdiffError> {
	let header = BDiffHeader::new(target_size, base_size, diff_ranges);
	let header_bytes = serialize_header(&header)?;
	let diff_data_bytes = header.total_diff_bytes()?;
	let bdiff_file_bytes = (header_bytes.len() as u64)
		.checked_add(diff_data_bytes)
		.ok_or_else(|| BlockdiffError::corrupt("bdiff file size overflows u64"))?;

	let target_mode = file_permission_mode(target).filter(|m| (m & 0o400) != 0);
	let mut temp = TempOutput::create_next_to(bdiff_output, "create")?;
	let temp_path = temp.path().to_path_buf();
	temp.file_mut().write_all(&header_bytes).map_err(|err| {
		BlockdiffError::io(format!("Failed to write bdiff header to '{}'", temp_path.display()), err)
	})?;

	let mut buf = vec![0u8; COPY_BUF_LEN];
	for range in &header.ranges {
		copy_exact_at(
			target,
			target_path,
			range.logical_offset,
			temp.file_mut(),
			&temp_path,
			range.length,
			&mut buf,
		)?;
	}

	let bdiff_sha256 = temp.persist_with_mode(bdiff_output, target_mode, verify)?;

	Ok(CreateResult {
		engine,
		target_size,
		base_size,
		range_count: header.ranges.len(),
		diff_data_bytes,
		bdiff_file_bytes,
		shared_extents_found,
		fallback_reason: None,
		bdiff_sha256,
	})
}

/// Checks that `options.base_file`, `options.allow_no_base`, and `options.expected_base_sha256`
/// are compatible with `header.base_size` and `header.target_size`.
///
/// Upstream `blockdiff create <out> <target>` (without `--base`) sets `base_size == target_size`,
/// so `allow_no_base` accepts `base_size == 0` or `base_size == target_size` and refuses other
/// non-zero base sizes that cannot come from a self-contained compact diff.
pub fn check_no_base_allowed(
	base_file: Option<&Path>,
	expected_base_sha256: Option<&str>,
	header_base_size: u64,
	header_target_size: u64,
	allow_no_base: bool,
) -> Result<(), BlockdiffError> {
	if base_file.is_some() && allow_no_base {
		return Err(BlockdiffError::invalid_input("cannot combine --base with --no-base"));
	}
	if base_file.is_none() {
		if expected_base_sha256.is_some() {
			return Err(BlockdiffError::invalid_input(
				"expected_base_sha256 cannot be verified without a base file",
			));
		}
		if header_base_size != 0 && (!allow_no_base || header_base_size != header_target_size) {
			return Err(BlockdiffError::BaseSizeMismatch { expected: header_base_size, actual: 0 });
		}
	}
	Ok(())
}

/// Portable crash-atomic `.bdiff` apply used on non-CoW filesystems and as fallback.
#[allow(dead_code)]
pub fn apply_diff_portable(options: &ApplyOptions<'_>) -> Result<ApplyResult, BlockdiffError> {
	let mut diff_in = File::open(options.bdiff_input).map_err(|err| {
		BlockdiffError::io(
			format!("Failed to open bdiff file '{}'", options.bdiff_input.display()),
			err,
		)
	})?;
	let (header, data_start, _file_len) =
		read_and_validate_header(&mut diff_in, options.bdiff_input)?;
	let diff_data_bytes = header.total_diff_bytes()?;

	check_no_base_allowed(
		options.base_file,
		options.expected_base_sha256,
		header.base_size,
		header.target_size,
		options.allow_no_base,
	)?;

	let mut buf = vec![0u8; COPY_BUF_LEN];
	let mut base_mode = None;
	let mut used_reflink = false;
	let mut temp = match options.base_file {
		Some(base_path) => {
			let mut base = File::open(base_path).map_err(|err| {
				BlockdiffError::io(format!("Failed to open base file '{}'", base_path.display()), err)
			})?;
			base_mode = file_permission_mode(&base);
			// On APFS the output starts as a clone of the base, and on a Windows volume that shares clusters (ReFS, Dev
			// Drive) as a block clone of it; either is checked by reading the clone back, so it shares the base's blocks.
			// Elsewhere the base is copied and checked in one pass. Either way no verify-then-copy race.
			#[cfg(target_os = "macos")]
			let cloned = crate::platform::macos::clone_base_for_apply(
				&base,
				base_path,
				options.target_file,
				header.base_size,
				options.expected_base_sha256,
			)?;
			#[cfg(not(target_os = "macos"))]
			let cloned: Option<TempOutput> = None;
			match cloned {
				Some(temp) => {
					used_reflink = true;
					temp
				},
				None => {
					let mut temp = TempOutput::create_next_to(options.target_file, "apply")?;
					let temp_path = temp.path().to_path_buf();
					#[cfg(windows)]
					let block_cloned = super::windows::clone_base_into(
						base_path,
						temp.file_mut(),
						&temp_path,
						header.base_size,
						options.expected_base_sha256,
					)?;
					#[cfg(not(windows))]
					let block_cloned = false;
					if !block_cloned {
						copy_and_verify_base(
							&mut base,
							base_path,
							temp.file_mut(),
							&temp_path,
							header.base_size,
							options.expected_base_sha256,
							&mut buf,
						)?;
					}
					used_reflink = block_cloned;
					temp
				},
			}
		},
		None => TempOutput::create_next_to(options.target_file, "apply")?,
	};
	let temp_path = temp.path().to_path_buf();

	// Unconditionally set exact target length to cover shrink, grow, and sparse initialization.
	temp.file().set_len(header.target_size).map_err(|err| {
		BlockdiffError::io(format!("Failed to size temporary target '{}'", temp_path.display()), err)
	})?;

	diff_in.seek(SeekFrom::Start(data_start)).map_err(|err| {
		BlockdiffError::io(format!("Failed to seek '{}'", options.bdiff_input.display()), err)
	})?;

	for range in &header.ranges {
		temp.file_mut().seek(SeekFrom::Start(range.logical_offset)).map_err(|err| {
			BlockdiffError::io(format!("Failed to seek '{}'", temp_path.display()), err)
		})?;
		copy_exact_buffered(
			&mut diff_in,
			options.bdiff_input,
			temp.file_mut(),
			&temp_path,
			range.length,
			&mut buf,
		)?;
	}

	let target_sha256 = temp.persist_with_mode(options.target_file, base_mode, options.verify)?;

	Ok(ApplyResult {
		target_size: header.target_size,
		base_size: header.base_size,
		range_count: header.ranges.len(),
		diff_data_bytes,
		used_reflink,
		target_sha256,
	})
}

pub fn copy_exact_buffered(
	src: &mut File,
	src_path: &Path,
	dst: &mut File,
	dst_path: &Path,
	mut remaining: u64,
	buf: &mut [u8],
) -> Result<(), BlockdiffError> {
	while remaining > 0 {
		let want = usize::try_from(remaining.min(buf.len() as u64)).expect("chunk fits in usize");
		let read = src.read(&mut buf[..want]).map_err(|err| {
			BlockdiffError::io(format!("Failed to read from '{}'", src_path.display()), err)
		})?;
		if read == 0 {
			return Err(BlockdiffError::io(
				format!("Unexpected EOF reading '{}'", src_path.display()),
				io::Error::new(
					io::ErrorKind::UnexpectedEof,
					format!("expected {remaining} more bytes"),
				),
			));
		}
		dst.write_all(&buf[..read]).map_err(|err| {
			BlockdiffError::io(format!("Failed to write to '{}'", dst_path.display()), err)
		})?;
		remaining -= read as u64;
	}
	Ok(())
}

/// Copies `length` bytes from `offset` of `src` to the cursor of `dst`, reading `src` with
/// positioned reads only, so another holder of `src`'s descriptor can't change what is copied.
pub fn copy_exact_at(
	src: &File,
	src_path: &Path,
	mut offset: u64,
	dst: &mut File,
	dst_path: &Path,
	mut remaining: u64,
	buf: &mut [u8],
) -> Result<(), BlockdiffError> {
	while remaining > 0 {
		let want = usize::try_from(remaining.min(buf.len() as u64)).expect("chunk fits in usize");
		let read = match read_at(src, &mut buf[..want], offset) {
			Ok(read) => read,
			Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
			Err(err) => {
				return Err(BlockdiffError::io(
					format!("Failed to read from '{}'", src_path.display()),
					err,
				));
			},
		};
		if read == 0 {
			return Err(BlockdiffError::io(
				format!("Unexpected EOF reading '{}'", src_path.display()),
				io::Error::new(
					io::ErrorKind::UnexpectedEof,
					format!("expected {remaining} more bytes"),
				),
			));
		}
		dst.write_all(&buf[..read]).map_err(|err| {
			BlockdiffError::io(format!("Failed to write to '{}'", dst_path.display()), err)
		})?;
		offset += read as u64;
		remaining -= read as u64;
	}
	Ok(())
}

pub fn read_exact_checked(
	file: &mut File,
	buf: &mut [u8],
	path: &Path,
) -> Result<(), BlockdiffError> {
	file.read_exact(buf).map_err(|err| {
		if err.kind() == io::ErrorKind::UnexpectedEof {
			BlockdiffError::corrupt(format!("unexpected EOF reading '{}'", path.display()))
		} else {
			BlockdiffError::io(format!("Failed to read '{}'", path.display()), err)
		}
	})
}

#[cfg(test)]
mod seek_probe_tests {
	use super::{
		SEEK_PROBE_DATA_LEN, SEEK_PROBE_FILE_LEN, SEEK_PROBE_SECOND_DATA, SeekTo,
		linux_seek_data_denied, seek_probe_layout_exact, sparse_query_allowed,
	};
	use crate::platform::TargetOs;

	/// A lie overrides the honest answer when it returns `Some(answer)`.
	type Lie = fn(i64, SeekTo) -> Option<Option<i64>>;

	/// Answers `lseek` for the probe layout the way a file system with the given block size and
	/// optional lie would.
	fn answers(block: i64, lie: Option<Lie>) -> impl FnMut(i64, SeekTo) -> Option<i64> {
		let round_down = move |v: i64| (v / block) * block;
		let round_up = move |v: i64| ((v + block - 1) / block) * block;
		let runs = [
			(0, round_up(SEEK_PROBE_DATA_LEN)),
			(
				round_down(SEEK_PROBE_SECOND_DATA),
				round_up(SEEK_PROBE_SECOND_DATA + SEEK_PROBE_DATA_LEN),
			),
		];
		move |offset, to| {
			if let Some(lie) = lie
				&& let Some(answer) = lie(offset, to)
			{
				return answer;
			}
			match to {
				SeekTo::Data => {
					runs.iter().find(|(_, end)| offset < *end).map(|(start, _)| (*start).max(offset))
				},
				SeekTo::Hole => Some(
					runs
						.iter()
						.find(|(start, end)| offset >= *start && offset < *end)
						.map_or(offset, |(_, end)| *end)
						.min(SEEK_PROBE_FILE_LEN),
				),
			}
		}
	}

	#[test]
	fn a_file_system_that_reports_holes_exactly_is_trusted() {
		for block in [4096, 16 * 1024, 64 * 1024] {
			assert!(seek_probe_layout_exact(&mut answers(block, None)), "block size {block}");
		}
	}

	#[test]
	fn a_file_system_that_lies_about_holes_is_read_in_full() {
		// Skips the second data run: reading by its answers would lose data.
		assert!(!seek_probe_layout_exact(&mut answers(
			4096,
			Some(|offset, to| (to == SeekTo::Data && offset >= SEEK_PROBE_DATA_LEN).then_some(None))
		)));
		// Places the second data run past the end of the file.
		assert!(!seek_probe_layout_exact(&mut answers(
			4096,
			Some(|offset, to| (to == SeekTo::Data && offset >= SEEK_PROBE_DATA_LEN)
				.then_some(Some(SEEK_PROBE_FILE_LEN)))
		)));
		// Reports the first data as a hole.
		assert!(!seek_probe_layout_exact(&mut answers(
			4096,
			Some(|offset, to| (to == SeekTo::Data && offset == 0).then_some(Some(SEEK_PROBE_DATA_LEN)))
		)));
		// Ends the first data run early.
		assert!(!seek_probe_layout_exact(&mut answers(
			4096,
			Some(|offset, to| (to == SeekTo::Hole && offset == 0).then_some(Some(4096)))
		)));
		// Ends the second data run early.
		assert!(!seek_probe_layout_exact(&mut answers(
			4096,
			Some(|offset, to| {
				(to == SeekTo::Hole && offset >= SEEK_PROBE_SECOND_DATA)
					.then_some(Some(SEEK_PROBE_SECOND_DATA + 4096))
			})
		)));
		// Rejects SEEK_DATA/SEEK_HOLE entirely.
		assert!(!seek_probe_layout_exact(&mut |_, _| None));
	}

	#[test]
	fn a_file_system_without_hole_reports_is_read_in_full() {
		// The generic kernel fallback: the whole file is one data run up to EOF.
		let mut whole_file = |offset: i64, to: SeekTo| match to {
			SeekTo::Data => Some(offset),
			SeekTo::Hole => Some(SEEK_PROBE_FILE_LEN),
		};
		assert!(!seek_probe_layout_exact(&mut whole_file));
	}

	#[test]
	fn known_hazardous_file_systems_are_never_probed() {
		for denied in [0x2FC1_2FC1_i64, 0x6573_5546, 0x6969, 0xFF53_4D42, 0xFE53_4D42, 0x517B] {
			assert!(linux_seek_data_denied(denied));
			assert!(!sparse_query_allowed(TargetOs::Linux, Some(denied)));
		}
		// overlayfs and f2fs are neither allowed outright nor denied: they get probed.
		for probed in [0x794C_7630_i64, 0xF2F5_2010] {
			assert!(!linux_seek_data_denied(probed));
			assert!(!sparse_query_allowed(TargetOs::Linux, Some(probed)));
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn the_probe_trusts_the_test_machines_temp_folder_like_the_allowlist_does() {
		let dir = std::env::temp_dir();
		let verdict =
			super::probe_linux_seek_data(&dir).expect("temp folder must accept a probe file");
		let mut buf: libc::statfs = unsafe { std::mem::zeroed() };
		let c_dir = std::ffi::CString::new(dir.to_str().unwrap()).unwrap();
		// SAFETY: valid path and out-pointer.
		assert_eq!(unsafe { libc::statfs(c_dir.as_ptr(), &mut buf) }, 0);
		if sparse_query_allowed(TargetOs::Linux, Some(buf.f_type as i64)) {
			assert!(verdict, "an allowlisted file system must also pass the probe");
		}
		assert!(
			std::fs::read_dir(&dir).unwrap().filter_map(Result::ok).all(|e| !e
				.file_name()
				.to_string_lossy()
				.starts_with(&format!(".blockdiff-seek-probe-{}-", std::process::id()))),
			"the probe leaves no file behind"
		);
	}

	#[test]
	fn sparse_sha256_matches_sequential_scan_across_leading_middle_and_trailing_holes() {
		use super::{Sha256, hex_lower, sha256_file};
		use sha2::Digest;
		use std::io::{Seek, SeekFrom, Write};
		let dir = std::env::temp_dir().join(format!("blockdiff-sparse-sha-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
		let path = dir.join("sparse.img");
		let mut f = std::fs::OpenOptions::new()
			.create(true)
			.truncate(true)
			.read(true)
			.write(true)
			.open(&path)
			.unwrap();
		let total_len: u64 = 4 * 1024 * 1024 + 123;
		f.set_len(total_len).unwrap();
		// Leading hole [0, 512 KiB), data at 512 KiB, interior hole, data at 2 MiB + 7, trailing hole to unaligned EOF.
		f.seek(SeekFrom::Start(512 * 1024)).unwrap();
		f.write_all(&vec![0xABu8; 8192]).unwrap();
		f.seek(SeekFrom::Start(2 * 1024 * 1024 + 7)).unwrap();
		f.write_all(&vec![0xCDu8; 5000]).unwrap();
		f.sync_all().unwrap();
		drop(f);

		let actual = sha256_file(&path).unwrap();

		let mut expected_bytes = vec![0u8; total_len as usize];
		expected_bytes[512 * 1024..512 * 1024 + 8192].fill(0xAB);
		expected_bytes[2 * 1024 * 1024 + 7..2 * 1024 * 1024 + 7 + 5000].fill(0xCD);
		let mut expected_hasher = Sha256::new();
		expected_hasher.update(&expected_bytes);
		let expected = hex_lower(&expected_hasher.finalize());

		std::fs::remove_dir_all(&dir).ok();
		assert_eq!(actual, expected);
	}
}

#[cfg(test)]
mod window_tests {
	use super::compute_aligned_window_end;

	const MIB: u64 = 1024 * 1024;

	#[test]
	fn a_scan_window_is_at_most_4_mib_and_ends_on_a_block_boundary() {
		// A whole 4 MiB window from the start of a larger file.
		assert_eq!(compute_aligned_window_end(0, u64::MAX, 10 * MIB), 4 * MIB);
		// A limit inside a block is rounded down to the block's start.
		assert_eq!(compute_aligned_window_end(4096, 4096 + 5000, 10 * MIB), 8192);
		// A limit inside the window's first block still takes that whole block.
		assert_eq!(compute_aligned_window_end(4096, 4096 + 100, 10 * MIB), 8192);
		// The file's end ends the window, aligned or not.
		assert_eq!(compute_aligned_window_end(0, u64::MAX, 5000), 5000);
		assert_eq!(compute_aligned_window_end(4096, 4096 + 100, 4096 + 50), 4096 + 50);
	}
}

#[cfg(all(test, target_os = "linux"))]
mod linux_seek_data_tests {
	use std::fs::File;

	use super::{linux_seek_data_trusted, probe_linux_seek_data};

	/// A fresh folder in the temporary folder, by its real path: `/proc/self/fd` names files by their real paths.
	fn temp_dir(name: &str) -> std::path::PathBuf {
		let dir = std::env::temp_dir().join(format!("blockdiff-seek-{name}-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		std::fs::canonicalize(dir).unwrap()
	}

	/// The magic number of the file system that holds `dir`.
	fn fs_magic(dir: &std::path::Path) -> i64 {
		use std::os::unix::ffi::OsStrExt;
		let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).unwrap();
		let mut buf: libc::statfs = unsafe { std::mem::zeroed() };
		// SAFETY: `path` is NUL-terminated and `buf` is a valid out-pointer.
		assert_eq!(unsafe { libc::statfs(path.as_ptr(), &mut buf) }, 0);
		#[allow(clippy::unnecessary_cast)]
		let magic = buf.f_type as i64;
		magic
	}

	/// The descriptors of this process that name something in `dir`, as `/proc/self/fd` shows them.
	fn descriptors_in(dir: &std::path::Path) -> usize {
		std::fs::read_dir("/proc/self/fd")
			.unwrap()
			.filter_map(|entry| std::fs::read_link(entry.ok()?.path()).ok())
			.filter(|target| target.starts_with(dir))
			.count()
	}

	#[test]
	fn file_systems_that_misreport_holes_are_never_trusted_and_the_known_local_ones_always_are() {
		let dir = temp_dir("lists");
		let file = File::create(dir.join("f")).unwrap();
		// NFS and FUSE, by the magic numbers of linux/magic.h.
		assert!(!linux_seek_data_trusted(&file, 0x6969));
		assert!(!linux_seek_data_trusted(&file, 0x6573_5546));
		// XFS and ext4.
		assert!(linux_seek_data_trusted(&file, 0x5846_5342));
		assert!(linux_seek_data_trusted(&file, 0xEF53));
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn the_probe_gives_a_verdict_in_a_writable_folder_and_leaves_nothing_behind() {
		let dir = temp_dir("probe");
		let verdict = probe_linux_seek_data(&dir);
		// ext4, XFS, btrfs and tmpfs report the probe's holes exactly; another file system may not.
		if matches!(fs_magic(&dir), 0xEF53 | 0x5846_5342 | 0x9123_683E | 0x0102_1994) {
			assert_eq!(verdict, Some(true));
		} else {
			assert!(verdict.is_some(), "a verdict, whichever it is");
		}
		assert_eq!(descriptors_in(&dir), 0, "the probe closes its file");
		assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "the probe leaves no file");
		std::fs::remove_dir_all(dir).unwrap();
	}

	#[test]
	fn a_folder_no_probe_file_can_be_made_in_gives_no_verdict() {
		// Nobody, root included, can make a file in /proc.
		assert_eq!(probe_linux_seek_data(std::path::Path::new("/proc")), None);
	}
}
