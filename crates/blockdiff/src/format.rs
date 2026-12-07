// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Changes from upstream:
// - Extracted pure, no-I/O header parsing, validation, and serialization preserving
//   the exact upstream bincode-1 fixint little-endian wire layout.
// - Replaced unchecked `bincode::deserialize_from` with pre-allocation bounds checks and
//   full range validation (magic, i64::MAX bounds, sorted/disjoint/aligned/in-bounds ranges,
//   exact file length match).

use crate::error::BlockdiffError;

/// Magic string for bdiff files ("BDIFFv1\0").
pub const MAGIC: &[u8; 8] = b"BDIFFv1\0";

/// Standard block size used for alignment (4 KiB).
pub const BLOCK_SIZE: u64 = 4096;

/// Size in bytes of the fixed header prefix (8 magic + 8 target_size + 8 base_size + 8 count).
pub const HEADER_FIXED_LEN: u64 = 32;

/// Size in bytes of one serialized `DiffRange` (8 logical_offset + 8 length).
pub const RANGE_ENCODED_LEN: u64 = 16;

/// Hard upper bound on `.bdiff` range count to prevent unbounded memory allocation on hostile sparse files.
pub const MAX_RANGE_COUNT: u64 = 1 << 24;

/// Maximum valid range count for a file of size `target_size`: since ranges are disjoint,
/// non-empty, 4 KiB-aligned, and inside `[0, target_size)`, there can be at most `ceil(target_size / 4096)`.
pub fn max_ranges_for_target_size(target_size: u64) -> u64 {
	target_size.div_ceil(BLOCK_SIZE)
}

/// Represents a range in the target file that's different from the base file.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DiffRange {
	pub logical_offset: u64,
	pub length: u64,
}

/// What the record of a diff's ranges may take, as a snapshot manifest lists them: each range split into the buckets it
/// crosses, a piece per bucket, and a record per bucket touched.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RangeBudget {
	/// The size of the buckets the record splits ranges into.
	pub bucket_size: u64,
	/// What each piece of a range within one bucket takes in the record.
	pub piece_bytes: u64,
	/// What each bucket the ranges touch takes in the record.
	pub bucket_record_bytes: u64,
	/// The most the record may take.
	pub max_record_bytes: u64,
	/// The most bytes the `.bdiff` may take, its header included, once the gaps it merges are counted.
	pub max_diff_bytes: Option<u64>,
}

/// When the record of `ranges` (sorted, not overlapping) would pass `budget`, merges neighbouring ranges within one
/// bucket across the smallest gaps first, each merge saving one piece, until it fits; and only while the `.bdiff` stays
/// within `budget.max_diff_bytes`, so the record may still not fit. Ranges whose record fits are left as they are:
/// merging across buckets never makes a record smaller. A merged range also covers its gaps, whose bytes are written
/// from the target like any other: they are the same in target and base, so applying them changes nothing, except that
/// a hole in such a gap is written as zeros (only its sparseness is lost). The `.bdiff` stays plain `BDIFFv1`.
pub fn coalesce_ranges(ranges: Vec<DiffRange>, budget: &RangeBudget) -> Vec<DiffRange> {
	let bucket = budget.bucket_size.max(1);
	let end_bucket = |range: &DiffRange| (range.logical_offset + range.length.max(1) - 1) / bucket;
	let mut pieces = 0u64;
	let mut touched = 0u64;
	let mut last_touched: Option<u64> = None;
	for range in &ranges {
		let (first, last) = (range.logical_offset / bucket, end_bucket(range));
		pieces += last - first + 1;
		let first_new = match last_touched {
			Some(previous) if previous >= first => previous + 1,
			_ => first,
		};
		if last >= first_new {
			touched += last - first_new + 1;
		}
		last_touched = Some(last);
	}
	let record = |pieces: u64| {
		pieces
			.saturating_mul(budget.piece_bytes)
			.saturating_add(touched.saturating_mul(budget.bucket_record_bytes))
	};
	if record(pieces) <= budget.max_record_bytes {
		return ranges;
	}
	// The gap after range `i` when both sides are in one bucket: closing it saves a piece and touches no new bucket.
	let mut gaps: Vec<(u64, usize)> = ranges
		.windows(2)
		.enumerate()
		.filter(|(_, pair)| end_bucket(&pair[0]) == pair[1].logical_offset / bucket)
		.map(|(i, pair)| (pair[1].logical_offset - (pair[0].logical_offset + pair[0].length), i))
		.collect();
	gaps.sort_unstable();
	// What the `.bdiff` takes with `count` ranges holding `data_bytes`: each merge adds its gap and drops a range.
	let diff_bytes = |count: u64, data_bytes: u64| {
		HEADER_FIXED_LEN
			.saturating_add(count.saturating_mul(RANGE_ENCODED_LEN))
			.div_ceil(BLOCK_SIZE)
			.saturating_mul(BLOCK_SIZE)
			.saturating_add(data_bytes)
	};
	let mut count = ranges.len() as u64;
	let mut data_bytes = ranges.iter().map(|range| range.length).fold(0u64, u64::saturating_add);
	let mut close = vec![false; ranges.len().saturating_sub(1)];
	for &(gap, i) in &gaps {
		if record(pieces) <= budget.max_record_bytes {
			break;
		}
		let grown = data_bytes.saturating_add(gap);
		if budget.max_diff_bytes.is_some_and(|max| diff_bytes(count - 1, grown) > max) {
			break;
		}
		data_bytes = grown;
		count -= 1;
		pieces -= 1;
		close[i] = true;
	}
	let mut merged = Vec::with_capacity(ranges.len());
	let mut ranges = ranges.into_iter();
	let Some(mut current) = ranges.next() else {
		return merged;
	};
	for (i, next) in ranges.enumerate() {
		if close[i] {
			current.length = next.logical_offset + next.length - current.logical_offset;
		} else {
			merged.push(current);
			current = next;
		}
	}
	merged.push(current);
	merged
}

/// Represents the header of a bdiff file. The file format is:
/// - Header:
///   - 8 bytes: magic string ("BDIFFv1\0")
///   - 8 bytes: target file size (little-endian)
///   - 8 bytes: base file size (little-endian)
///   - 8 bytes: number of ranges (little-endian)
///   - Ranges array, each range containing:
///     - 8 bytes: logical offset (little-endian)
///     - 8 bytes: length (little-endian)
/// - Padding to next block boundary (4 KiB)
/// - Range data (contiguous blocks of data)
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BDiffHeader {
	pub magic: [u8; 8],
	pub target_size: u64,
	pub base_size: u64,
	pub ranges: Vec<DiffRange>,
}

/// Fixed 32-byte header prefix validated before allocating the range vector.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct HeaderPrefix {
	pub target_size: u64,
	pub base_size: u64,
	pub range_count: u64,
	pub unpadded_len: u64,
	pub data_start: u64,
}

impl BDiffHeader {
	pub fn new(target_size: u64, base_size: u64, ranges: Vec<DiffRange>) -> Self {
		Self { magic: *MAGIC, target_size, base_size, ranges }
	}

	/// Sum of all range lengths using checked arithmetic.
	pub fn total_diff_bytes(&self) -> Result<u64, BlockdiffError> {
		let mut total = 0u64;
		for range in &self.ranges {
			total = total
				.checked_add(range.length)
				.ok_or_else(|| BlockdiffError::corrupt("total range data length overflows u64"))?;
		}
		Ok(total)
	}
}

/// Computes `32 + 16 * range_count` with checked arithmetic.
pub fn header_unpadded_len(range_count: u64) -> Result<u64, BlockdiffError> {
	let ranges_bytes = range_count
		.checked_mul(RANGE_ENCODED_LEN)
		.ok_or_else(|| BlockdiffError::corrupt("range count overflows header size"))?;
	HEADER_FIXED_LEN
		.checked_add(ranges_bytes)
		.ok_or_else(|| BlockdiffError::corrupt("header size overflows u64"))
}

/// Computes `round_up(32 + 16 * range_count, 4096)` with checked arithmetic.
pub fn header_padded_len(range_count: u64) -> Result<u64, BlockdiffError> {
	let unpadded = header_unpadded_len(range_count)?;
	let rem = unpadded % BLOCK_SIZE;
	if rem == 0 {
		Ok(unpadded)
	} else {
		unpadded
			.checked_add(BLOCK_SIZE - rem)
			.ok_or_else(|| BlockdiffError::corrupt("padded header size overflows u64"))
	}
}

/// Validates the fixed 32-byte prefix against `file_len` before allocating any range buffer.
pub fn parse_header_prefix(
	prefix: &[u8; 32],
	file_len: u64,
) -> Result<HeaderPrefix, BlockdiffError> {
	if &prefix[0..8] != MAGIC {
		return Err(BlockdiffError::corrupt("invalid bdiff magic header"));
	}
	let target_size = u64::from_le_bytes([
		prefix[8], prefix[9], prefix[10], prefix[11], prefix[12], prefix[13], prefix[14], prefix[15],
	]);
	let base_size = u64::from_le_bytes([
		prefix[16], prefix[17], prefix[18], prefix[19], prefix[20], prefix[21], prefix[22],
		prefix[23],
	]);
	let range_count = u64::from_le_bytes([
		prefix[24], prefix[25], prefix[26], prefix[27], prefix[28], prefix[29], prefix[30],
		prefix[31],
	]);

	if target_size > i64::MAX as u64 {
		return Err(BlockdiffError::corrupt(format!(
			"target_size {target_size} exceeds maximum signed 64-bit file offset"
		)));
	}
	if base_size > i64::MAX as u64 {
		return Err(BlockdiffError::corrupt(format!(
			"base_size {base_size} exceeds maximum signed 64-bit file offset"
		)));
	}

	let max_for_target = max_ranges_for_target_size(target_size);
	if range_count > max_for_target {
		return Err(BlockdiffError::corrupt(format!(
			"range count {range_count} exceeds maximum possible disjoint 4 KiB ranges ({max_for_target}) for target_size {target_size}"
		)));
	}
	if range_count > MAX_RANGE_COUNT {
		return Err(BlockdiffError::corrupt(format!(
			"range count {range_count} exceeds maximum supported limit ({MAX_RANGE_COUNT})"
		)));
	}

	let unpadded_len = header_unpadded_len(range_count)?;
	if unpadded_len > file_len {
		return Err(BlockdiffError::corrupt(format!(
			"range count {range_count} requires {unpadded_len} header bytes, exceeding file length {file_len}"
		)));
	}
	let data_start = header_padded_len(range_count)?;
	if data_start > file_len {
		return Err(BlockdiffError::corrupt(format!(
			"padded header size {data_start} exceeds file length {file_len}"
		)));
	}

	Ok(HeaderPrefix { target_size, base_size, range_count, unpadded_len, data_start })
}

/// Validates every header and range invariant against the actual file length, returning `data_start`.
pub fn validate_header(header: &BDiffHeader, file_len: u64) -> Result<u64, BlockdiffError> {
	if header.magic != *MAGIC {
		return Err(BlockdiffError::corrupt("invalid bdiff magic header"));
	}
	if header.target_size > i64::MAX as u64 {
		return Err(BlockdiffError::corrupt(format!(
			"target_size {} exceeds maximum signed 64-bit file offset",
			header.target_size
		)));
	}
	if header.base_size > i64::MAX as u64 {
		return Err(BlockdiffError::corrupt(format!(
			"base_size {} exceeds maximum signed 64-bit file offset",
			header.base_size
		)));
	}

	let range_count = u64::try_from(header.ranges.len())
		.map_err(|_| BlockdiffError::corrupt("range count exceeds u64"))?;
	let max_for_target = max_ranges_for_target_size(header.target_size);
	if range_count > max_for_target {
		return Err(BlockdiffError::corrupt(format!(
			"range count {range_count} exceeds maximum possible disjoint 4 KiB ranges ({max_for_target}) for target_size {}",
			header.target_size
		)));
	}
	if range_count > MAX_RANGE_COUNT {
		return Err(BlockdiffError::corrupt(format!(
			"range count {range_count} exceeds maximum supported limit ({MAX_RANGE_COUNT})"
		)));
	}
	let data_start = header_padded_len(range_count)?;
	if data_start > file_len {
		return Err(BlockdiffError::corrupt(format!(
			"padded header size {data_start} exceeds file length {file_len}"
		)));
	}

	let total_data = validate_ranges_internal(&header.ranges, header.target_size)?;
	let expected_len = data_start
		.checked_add(total_data)
		.ok_or_else(|| BlockdiffError::corrupt("expected bdiff file length overflows u64"))?;
	if expected_len != file_len {
		return Err(BlockdiffError::corrupt(format!(
			"file length mismatch: header declares {expected_len} bytes ({data_start} header + {total_data} data), got {file_len} bytes"
		)));
	}

	Ok(data_start)
}

/// Validates one range incrementally during streaming header parsing, updating `prev_end` and `total_data`.
pub fn validate_next_range(
	index: u64,
	range: DiffRange,
	target_size: u64,
	prev_end: &mut u64,
	total_data: &mut u64,
) -> Result<(), BlockdiffError> {
	if range.length == 0 {
		return Err(BlockdiffError::corrupt(format!("range {index} has zero length")));
	}
	if !range.logical_offset.is_multiple_of(BLOCK_SIZE) {
		return Err(BlockdiffError::corrupt(format!(
			"range {index} offset {:#x} is not {BLOCK_SIZE}-byte aligned",
			range.logical_offset
		)));
	}
	let end = range.logical_offset.checked_add(range.length).ok_or_else(|| {
		BlockdiffError::corrupt(format!("range {index} offset + length overflows u64"))
	})?;
	if end > target_size {
		return Err(BlockdiffError::corrupt(format!(
			"range {index} [{:#x}, {end:#x}) exceeds target_size {target_size:#x}",
			range.logical_offset
		)));
	}
	if index > 0 && range.logical_offset < *prev_end {
		return Err(BlockdiffError::corrupt(format!(
			"range {index} at {:#x} is unsorted or overlaps previous range ending at {:#x}",
			range.logical_offset, *prev_end
		)));
	}
	if !range.length.is_multiple_of(BLOCK_SIZE) && end != target_size {
		return Err(BlockdiffError::corrupt(format!(
			"range {index} length {:#x} is not {BLOCK_SIZE}-byte aligned and does not end at target_size {target_size:#x}",
			range.length
		)));
	}
	*prev_end = end;
	*total_data = total_data
		.checked_add(range.length)
		.ok_or_else(|| BlockdiffError::corrupt("total range data length overflows u64"))?;
	Ok(())
}

fn validate_ranges_internal(ranges: &[DiffRange], target_size: u64) -> Result<u64, BlockdiffError> {
	let mut prev_end = 0u64;
	let mut total_data = 0u64;

	for (index, &range) in ranges.iter().enumerate() {
		validate_next_range(index as u64, range, target_size, &mut prev_end, &mut total_data)?;
	}

	Ok(total_data)
}

/// Pure, no-I/O parser for a `.bdiff` header given its bytes and the full `.bdiff` file length.
///
/// `bytes` must contain at least the unpadded header (`32 + 16 * count` bytes); callers reading
/// from a file should stream via `read_and_validate_header` to avoid buffering large headers.
pub fn parse_header(bytes: &[u8], file_len: u64) -> Result<BDiffHeader, BlockdiffError> {
	let bytes_len = u64::try_from(bytes.len())
		.map_err(|_| BlockdiffError::corrupt("header buffer length exceeds u64"))?;
	if bytes_len < HEADER_FIXED_LEN || file_len < HEADER_FIXED_LEN {
		return Err(BlockdiffError::corrupt(format!(
			"file too short for bdiff header (need at least {HEADER_FIXED_LEN} bytes, got {file_len})"
		)));
	}
	if bytes_len > file_len {
		return Err(BlockdiffError::corrupt(format!(
			"header buffer length {bytes_len} exceeds file length {file_len}"
		)));
	}

	let mut prefix_bytes = [0u8; 32];
	prefix_bytes.copy_from_slice(&bytes[0..32]);
	let prefix = parse_header_prefix(&prefix_bytes, file_len)?;

	if bytes_len < prefix.unpadded_len {
		return Err(BlockdiffError::corrupt(format!(
			"truncated header buffer: need {} bytes, got {bytes_len}",
			prefix.unpadded_len
		)));
	}
	let count = usize::try_from(prefix.range_count)
		.map_err(|_| BlockdiffError::corrupt("range count exceeds addressable memory"))?;

	// Grow incrementally with fallible reservation and validate each range before accepting it,
	// so hostile inputs fail on the first bad range without a bulk upfront allocation.
	let mut ranges = Vec::new();
	let mut prev_end = 0u64;
	let mut total_data = 0u64;
	let mut cursor = 32usize;
	for index in 0..count {
		let offset = u64::from_le_bytes([
			bytes[cursor],
			bytes[cursor + 1],
			bytes[cursor + 2],
			bytes[cursor + 3],
			bytes[cursor + 4],
			bytes[cursor + 5],
			bytes[cursor + 6],
			bytes[cursor + 7],
		]);
		let length = u64::from_le_bytes([
			bytes[cursor + 8],
			bytes[cursor + 9],
			bytes[cursor + 10],
			bytes[cursor + 11],
			bytes[cursor + 12],
			bytes[cursor + 13],
			bytes[cursor + 14],
			bytes[cursor + 15],
		]);
		let range = DiffRange { logical_offset: offset, length };
		validate_next_range(index as u64, range, prefix.target_size, &mut prev_end, &mut total_data)?;
		if ranges.len() == ranges.capacity() {
			let grow = (count - index).min(4096);
			ranges
				.try_reserve(grow)
				.map_err(|_| BlockdiffError::corrupt("insufficient memory for bdiff range table"))?;
		}
		ranges.push(range);
		cursor += 16;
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

	Ok(BDiffHeader {
		magic: *MAGIC,
		target_size: prefix.target_size,
		base_size: prefix.base_size,
		ranges,
	})
}

/// Pure, no-I/O serializer that writes the header and zero-pads it to the next 4 KiB boundary.
///
/// The emitted bytes are identical to upstream `bincode::serialize_into` plus zero padding.
pub fn serialize_header(header: &BDiffHeader) -> Result<Vec<u8>, BlockdiffError> {
	if header.magic != *MAGIC {
		return Err(BlockdiffError::invalid_input("header magic must equal BDIFFv1\\0"));
	}
	if header.target_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("target_size exceeds i64::MAX"));
	}
	if header.base_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("base_size exceeds i64::MAX"));
	}
	let _total_data = validate_ranges_internal(&header.ranges, header.target_size)?;

	let range_count = u64::try_from(header.ranges.len())
		.map_err(|_| BlockdiffError::invalid_input("range count exceeds u64"))?;
	let padded_u64 = header_padded_len(range_count)?;
	let padded_len = usize::try_from(padded_u64)
		.map_err(|_| BlockdiffError::invalid_input("padded header size exceeds usize"))?;

	let mut buf = vec![0u8; padded_len];
	buf[0..8].copy_from_slice(&header.magic);
	buf[8..16].copy_from_slice(&header.target_size.to_le_bytes());
	buf[16..24].copy_from_slice(&header.base_size.to_le_bytes());
	buf[24..32].copy_from_slice(&range_count.to_le_bytes());

	let mut cursor = 32usize;
	for range in &header.ranges {
		buf[cursor..cursor + 8].copy_from_slice(&range.logical_offset.to_le_bytes());
		buf[cursor + 8..cursor + 16].copy_from_slice(&range.length.to_le_bytes());
		cursor += 16;
	}

	Ok(buf)
}

/// Formats a byte count using binary IEC units (verbatim from upstream).
pub fn format_size(bytes: u64) -> String {
	const UNITS: [&str; 6] = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

	if bytes == 0 {
		return "0 B".to_string();
	}

	let exp = (bytes as f64).ln() / 1024_f64.ln();
	let exp = exp.floor() as usize;
	let exp = exp.min(UNITS.len() - 1);

	let scaled = bytes as f64 / (1024_u64.pow(exp as u32) as f64);

	if exp == 0 {
		format!("{} {}", scaled.round(), UNITS[exp])
	} else {
		format!("{scaled:.1} {}", UNITS[exp])
	}
}
