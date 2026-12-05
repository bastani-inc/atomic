// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Changes from upstream:
// - Extracted pure, no-I/O `diff_ranges` operating on platform-neutral `Extent` slices.
// - Fixed silent corruption when target has a sparse hole over allocated base data (target
//   holes overlapping base extents are now emitted as diff ranges).
// - Clamped extents to `target_size` (and base extents to `min(base_size, target_size)`) so
//   non-4 KiB-aligned files do not fail with unexpected EOF.
// - Rounded differing intervals outward to 4 KiB boundaries (clamped to `target_size`) and
//   coalesced overlapping/adjacent intervals so filesystems with non-4 KiB block sizes still
//   satisfy the `.bdiff` alignment invariants.
// - Replaced unchecked addition with checked arithmetic throughout.

use crate::error::BlockdiffError;
use crate::format::{BLOCK_SIZE, DiffRange};

/// A contiguous logical-to-physical file extent returned by a filesystem block map.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Extent {
	pub logical_offset: u64,
	pub physical_offset: u64,
	pub length: u64,
	/// Whether equal physical offsets across two files on the same device prove identical bytes.
	/// On Linux FIEMAP this reflects `FIEMAP_EXTENT_SHARED`; on macOS `F_LOG2PHYS_EXT` and
	/// Windows `FSCTL_GET_RETRIEVAL_POINTERS` valid physical extents on the same volume set `true`.
	pub shared: bool,
}

#[derive(Clone, Copy, Debug)]
struct ClampedExtent {
	start: u64,
	end: u64,
	physical_start: u64,
	shared: bool,
}

fn normalize_extents(
	extents: &[Extent],
	limit: u64,
	label: &'static str,
) -> Result<Vec<ClampedExtent>, BlockdiffError> {
	let mut sorted: Vec<Extent> = extents.to_vec();
	sorted.sort_by_key(|e| (e.logical_offset, e.length));

	let mut clamped = Vec::with_capacity(sorted.len());
	let mut prev_end = 0u64;

	for extent in sorted {
		if extent.length == 0 {
			continue;
		}
		let raw_end = extent.logical_offset.checked_add(extent.length).ok_or_else(|| {
			BlockdiffError::invalid_input(format!(
				"{label} extent logical_offset + length overflows u64"
			))
		})?;
		extent.physical_offset.checked_add(extent.length).ok_or_else(|| {
			BlockdiffError::invalid_input(format!(
				"{label} extent physical_offset + length overflows u64"
			))
		})?;
		if !clamped.is_empty() && extent.logical_offset < prev_end {
			return Err(BlockdiffError::invalid_input(format!(
				"{label} extents overlap at logical offset {:#x} (previous ended at {prev_end:#x})",
				extent.logical_offset
			)));
		}
		prev_end = raw_end;

		if extent.logical_offset >= limit {
			continue;
		}
		let end = raw_end.min(limit);
		if end > extent.logical_offset {
			clamped.push(ClampedExtent {
				start: extent.logical_offset,
				end,
				physical_start: extent.physical_offset,
				shared: extent.shared,
			});
		}
	}

	Ok(clamped)
}

fn round_down_block(offset: u64) -> u64 {
	offset - (offset % BLOCK_SIZE)
}

fn round_up_block_clamped(end: u64, target_size: u64) -> u64 {
	let rem = end % BLOCK_SIZE;
	let rounded = if rem == 0 { end } else { end.saturating_add(BLOCK_SIZE - rem) };
	rounded.min(target_size)
}

fn push_aligned_coalesced(out: &mut Vec<DiffRange>, start: u64, end: u64, target_size: u64) {
	if start >= end || start >= target_size {
		return;
	}
	let clamped_end = end.min(target_size);
	let aligned_start = round_down_block(start);
	let aligned_end = round_up_block_clamped(clamped_end, target_size);
	if aligned_start >= aligned_end {
		return;
	}

	if let Some(last) = out.last_mut() {
		let last_end = last.logical_offset + last.length;
		if aligned_start <= last_end {
			let merged_end = last_end.max(aligned_end);
			last.length = merged_end - last.logical_offset;
			return;
		}
	}

	out.push(DiffRange { logical_offset: aligned_start, length: aligned_end - aligned_start });
}

/// Computes the sorted, disjoint, 4 KiB-aligned ranges in `[0, target_size)` where `target`
/// differs from `base` (or from an all-zero sparse file when `base_extents` is `None`).
///
/// Pure function with no filesystem I/O. Every emitted range is guaranteed to satisfy the
/// `.bdiff` alignment and bounds invariants checked by `validate_header`.
pub fn diff_ranges(
	target_extents: &[Extent],
	base_extents: Option<&[Extent]>,
	target_size: u64,
	base_size: u64,
) -> Result<Vec<DiffRange>, BlockdiffError> {
	if target_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("target_size exceeds i64::MAX"));
	}
	if base_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("base_size exceeds i64::MAX"));
	}

	let target = normalize_extents(target_extents, target_size, "target")?;
	if target_size == 0 {
		// Still validate base extents if supplied so invalid input is rejected deterministically.
		if let Some(base_raw) = base_extents {
			let _ = normalize_extents(base_raw, 0, "base")?;
		}
		return Ok(Vec::new());
	}

	let mut out = Vec::new();

	let Some(base_raw) = base_extents else {
		for extent in target {
			push_aligned_coalesced(&mut out, extent.start, extent.end, target_size);
		}
		return Ok(out);
	};

	let base_limit = base_size.min(target_size);
	let base = normalize_extents(base_raw, base_limit, "base")?;

	let mut ti = 0usize;
	let mut bi = 0usize;
	let mut pos = 0u64;

	while ti < target.len() || bi < base.len() {
		while ti < target.len() && target[ti].end <= pos {
			ti += 1;
		}
		while bi < base.len() && base[bi].end <= pos {
			bi += 1;
		}
		if ti >= target.len() && bi >= base.len() {
			break;
		}

		let cur_t = target.get(ti).filter(|e| e.start <= pos);
		let cur_b = base.get(bi).filter(|e| e.start <= pos);

		match (cur_t, cur_b) {
			(None, None) => {
				// Both files have a hole at `pos`; advance to the earliest next extent start.
				let next_t = target.get(ti).map(|e| e.start);
				let next_b = base.get(bi).map(|e| e.start);
				pos = match (next_t, next_b) {
					(Some(a), Some(b)) => a.min(b),
					(Some(a), None) => a,
					(None, Some(b)) => b,
					(None, None) => break,
				};
			},
			(Some(t), None) => {
				// Target has data where base has a hole (or past base_size): emit up to next base start.
				let next_b_start = base.get(bi).map_or(t.end, |e| e.start);
				let seg_end = t.end.min(next_b_start);
				push_aligned_coalesced(&mut out, pos, seg_end, target_size);
				pos = seg_end;
			},
			(None, Some(b)) => {
				// Target has a hole where base has data (bug B1 fix): emit so apply zeroes base's data.
				let next_t_start = target.get(ti).map_or(b.end, |e| e.start);
				let seg_end = b.end.min(next_t_start);
				push_aligned_coalesced(&mut out, pos, seg_end, target_size);
				pos = seg_end;
			},
			(Some(t), Some(b)) => {
				let seg_end = t.end.min(b.end);
				let same_physical = if t.shared && b.shared {
					let t_phys = t.physical_start.checked_add(pos - t.start);
					let b_phys = b.physical_start.checked_add(pos - b.start);
					t_phys.is_some() && t_phys == b_phys
				} else {
					false
				};
				if !same_physical {
					push_aligned_coalesced(&mut out, pos, seg_end, target_size);
				}
				pos = seg_end;
			},
		}
	}

	Ok(out)
}
