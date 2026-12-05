// Portable content-based diff creation, block hashing, and crash-atomic `.bdiff` apply.
// Produces and consumes the exact same `BDIFFv1\0` wire format as upstream CognitionAI/blockdiff.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::atomic_file::{TempOutput, file_permission_mode};
use crate::error::BlockdiffError;
use crate::format::{
	BDiffHeader, BLOCK_SIZE, DiffRange, HEADER_FIXED_LEN, MAGIC, parse_header_prefix,
	serialize_header, validate_next_range,
};
use crate::platform::CaptureEngine;
use crate::{ApplyOptions, ApplyResult, BlockHashesResult, CreateResult};

const COPY_BUF_LEN: usize = 256 * 1024;
const BLOCK_LEN_USIZE: usize = BLOCK_SIZE as usize;

/// Computes the file SHA-256 and concatenated 32-byte SHA-256 digests of every 4 KiB block.
pub fn compute_block_hashes(path: &Path) -> Result<BlockHashesResult, BlockdiffError> {
	let mut file = File::open(path).map_err(|err| {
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
	let mut buf = vec![0u8; BLOCK_LEN_USIZE];
	let mut remaining = file_size;

	while remaining > 0 {
		let want = usize::try_from(remaining.min(BLOCK_SIZE)).expect("BLOCK_SIZE fits in usize");
		read_exact_checked(&mut file, &mut buf[..want], path)?;
		file_hasher.update(&buf[..want]);
		let digest = Sha256::digest(&buf[..want]);
		block_hashes.extend_from_slice(&digest);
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
	let mut file = File::open(path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open '{}' for checksum", path.display()), err)
	})?;
	sha256_open_file(&mut file, path)
}

/// Computes the lowercase hex SHA-256 digest of an already-open file from offset 0 to EOF.
pub fn sha256_open_file(file: &mut File, path: &Path) -> Result<String, BlockdiffError> {
	file
		.seek(SeekFrom::Start(0))
		.map_err(|err| BlockdiffError::io(format!("Failed to seek '{}'", path.display()), err))?;
	let mut hasher = Sha256::new();
	let mut buf = vec![0u8; COPY_BUF_LEN];
	loop {
		let n = file.read(&mut buf).map_err(|err| {
			BlockdiffError::io(format!("Failed to read '{}' for checksum", path.display()), err)
		})?;
		if n == 0 {
			break;
		}
		hasher.update(&buf[..n]);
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

/// Creates a `.bdiff` file by comparing 4 KiB blocks against `base_file`, `base_block_hashes`,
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
) -> Result<CreateResult, BlockdiffError> {
	let mut target = File::open(target_path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open target file '{}'", target_path.display()), err)
	})?;
	let target_size = target
		.metadata()
		.map_err(|err| {
			BlockdiffError::io(format!("Failed to stat '{}'", target_path.display()), err)
		})?
		.len();
	if target_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("target file size exceeds i64::MAX"));
	}

	let (base_size, diff_ranges) = if let Some(hashes) = base_block_hashes {
		let b_size = match (explicit_base_size, base_path) {
			(Some(s), _) => s,
			(None, Some(bp)) => std::fs::metadata(bp)
				.map_err(|err| {
					BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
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
		let ranges =
			diff_target_against_hashes(&mut target, target_path, target_size, hashes, b_size)?;
		(b_size, ranges)
	} else if let Some(bp) = base_path {
		let mut base = File::open(bp).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", bp.display()), err)
		})?;
		let b_size = base
			.metadata()
			.map_err(|err| {
				BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
			})?
			.len();
		if b_size > i64::MAX as u64 {
			return Err(BlockdiffError::invalid_input("base file size exceeds i64::MAX"));
		}
		let ranges =
			diff_target_against_base(&mut target, target_path, target_size, &mut base, bp, b_size)?;
		(b_size, ranges)
	} else {
		let ranges = diff_target_against_zeros(&mut target, target_path, target_size)?;
		(0, ranges)
	};

	write_bdiff_from_ranges(
		bdiff_output,
		&mut target,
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

fn diff_target_against_zeros(
	target: &mut File,
	target_path: &Path,
	target_size: u64,
) -> Result<Vec<DiffRange>, BlockdiffError> {
	target.seek(SeekFrom::Start(0)).map_err(|err| {
		BlockdiffError::io(format!("Failed to seek '{}'", target_path.display()), err)
	})?;
	let mut ranges = Vec::new();
	let mut buf = vec![0u8; BLOCK_LEN_USIZE];
	let mut offset = 0u64;

	while offset < target_size {
		let len = usize::try_from((target_size - offset).min(BLOCK_SIZE)).expect("BLOCK_SIZE fits");
		read_exact_checked(target, &mut buf[..len], target_path)?;
		if buf[..len].iter().any(|&b| b != 0) {
			push_block_range(&mut ranges, offset, len as u64);
		}
		offset += len as u64;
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
	target.seek(SeekFrom::Start(0)).map_err(|err| {
		BlockdiffError::io(format!("Failed to seek '{}'", target_path.display()), err)
	})?;
	base.seek(SeekFrom::Start(0)).map_err(|err| {
		BlockdiffError::io(format!("Failed to seek '{}'", base_path.display()), err)
	})?;

	let mut ranges = Vec::new();
	let mut t_buf = vec![0u8; BLOCK_LEN_USIZE];
	let mut b_buf = vec![0u8; BLOCK_LEN_USIZE];
	let mut offset = 0u64;

	while offset < target_size {
		let len = usize::try_from((target_size - offset).min(BLOCK_SIZE)).expect("BLOCK_SIZE fits");
		read_exact_checked(target, &mut t_buf[..len], target_path)?;

		// Compute what `apply(base)` has at [offset, offset + len): base bytes up to base_size, then zeros.
		let base_avail = if offset < base_size {
			usize::try_from((base_size - offset).min(len as u64)).expect("len fits")
		} else {
			0
		};
		if base_avail > 0 {
			read_exact_checked(base, &mut b_buf[..base_avail], base_path)?;
		}
		if base_avail < len {
			b_buf[base_avail..len].fill(0);
		}

		if t_buf[..len] != b_buf[..len] {
			push_block_range(&mut ranges, offset, len as u64);
		}
		offset += len as u64;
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
	target.seek(SeekFrom::Start(0)).map_err(|err| {
		BlockdiffError::io(format!("Failed to seek '{}'", target_path.display()), err)
	})?;

	let mut ranges = Vec::new();
	let mut buf = vec![0u8; BLOCK_LEN_USIZE];
	let mut offset = 0u64;
	let mut block_idx = 0usize;

	while offset < target_size {
		let len = usize::try_from((target_size - offset).min(BLOCK_SIZE)).expect("BLOCK_SIZE fits");
		read_exact_checked(target, &mut buf[..len], target_path)?;

		let same = if offset >= base_size {
			// Past base EOF: apply zero-fills, so identical iff target block is all zeros.
			buf[..len].iter().all(|&b| b == 0)
		} else {
			let base_block_len =
				usize::try_from((base_size - offset).min(BLOCK_SIZE)).expect("BLOCK_SIZE fits");
			if len == base_block_len {
				let expected = &base_hashes[block_idx * 32..(block_idx + 1) * 32];
				let actual = Sha256::digest(&buf[..len]);
				actual.as_slice() == expected
			} else {
				// Boundary block where target and base lengths differ: always emit to be safe.
				false
			}
		};

		if !same {
			push_block_range(&mut ranges, offset, len as u64);
		}
		offset += len as u64;
		block_idx += 1;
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

	let target_mode = file_permission_mode(target);
	let mut temp = TempOutput::create_next_to(bdiff_output, "create")?;
	let temp_path = temp.path().to_path_buf();
	temp.file_mut().write_all(&header_bytes).map_err(|err| {
		BlockdiffError::io(format!("Failed to write bdiff header to '{}'", temp_path.display()), err)
	})?;

	let mut buf = vec![0u8; COPY_BUF_LEN];
	for range in &header.ranges {
		target.seek(SeekFrom::Start(range.logical_offset)).map_err(|err| {
			BlockdiffError::io(format!("Failed to seek '{}'", target_path.display()), err)
		})?;
		copy_exact_buffered(
			target,
			target_path,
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

	let mut temp = TempOutput::create_next_to(options.target_file, "apply")?;
	let temp_path = temp.path().to_path_buf();
	let mut buf = vec![0u8; COPY_BUF_LEN];

	let mut base_mode = None;
	if let Some(base_path) = options.base_file {
		let mut base = File::open(base_path).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", base_path.display()), err)
		})?;
		base_mode = file_permission_mode(&base);
		// Copy and verify size + SHA-256 into the private temp file in one pass (no verify-then-copy race).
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
		used_reflink: false,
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
