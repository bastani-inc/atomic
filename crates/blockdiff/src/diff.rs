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

/// One answer of a file system's logical-to-physical block map for the bytes starting at a file offset:
/// `length` bytes stored contiguously from device offset `physical`, or a hole of `length` bytes that reads as zeros.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BlockMapRun {
	Mapped { physical: u64, length: u64 },
	Hole { length: u64 },
}

impl BlockMapRun {
	/// Reads one macOS `F_LOG2PHYS_EXT` answer: `devoffset` is the device offset of the queried file offset (`-1`
	/// for a hole) and `contigbytes` the bytes that follow contiguously. Any other negative value, or a run of no
	/// bytes, means the block map can't be trusted for a metadata-only diff.
	pub fn from_log2phys(
		offset: u64,
		devoffset: i64,
		contigbytes: i64,
	) -> Result<Self, BlockdiffError> {
		let Ok(length) = u64::try_from(contigbytes) else {
			return Err(BlockdiffError::UnsafeFileState {
				offset,
				flag: "NEGATIVE_LENGTH",
				message: "the block map reported a negative run length",
			});
		};
		match devoffset {
			-1 => Ok(Self::Hole { length }),
			physical if physical >= 0 => Ok(Self::Mapped { physical: physical as u64, length }),
			_ => Err(BlockdiffError::UnsafeFileState {
				offset,
				flag: "NEGATIVE_ADDRESS",
				message: "the block map reported a negative device offset other than a hole",
			}),
		}
	}
}

/// Builds the extent list of a file of `size` bytes from its block map, asking `query(offset, remaining)` for the run
/// that starts at each offset until the end of the file. A run that reaches past the end of the file is cut there.
/// A run of zero bytes stops the walk with `UnsafeFileState`, so a caller falls back to comparing content.
pub fn extents_from_runs<F>(size: u64, mut query: F) -> Result<Vec<Extent>, BlockdiffError>
where
	F: FnMut(u64, u64) -> Result<BlockMapRun, BlockdiffError>,
{
	let mut extents: Vec<Extent> = Vec::new();
	let mut offset = 0u64;
	while offset < size {
		let remaining = size - offset;
		let run = query(offset, remaining)?;
		let reported = match run {
			BlockMapRun::Mapped { length, .. } | BlockMapRun::Hole { length } => length,
		};
		if reported == 0 {
			return Err(BlockdiffError::UnsafeFileState {
				offset,
				flag: "ZERO_LENGTH_RUN",
				message: "the block map reported a run of no bytes",
			});
		}
		let length = reported.min(remaining);
		if let BlockMapRun::Mapped { physical, .. } = run {
			physical.checked_add(length).ok_or_else(|| {
				BlockdiffError::invalid_input("block map physical offset + length overflows u64")
			})?;
			match extents.last_mut() {
				Some(last)
					if last.logical_offset + last.length == offset
						&& last.physical_offset + last.length == physical =>
				{
					last.length += length;
				},
				_ => extents.push(Extent {
					logical_offset: offset,
					physical_offset: physical,
					length,
					shared: true,
				}),
			}
		}
		offset += length;
	}
	Ok(extents)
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
				// Target has a hole where base has data: emit so apply zeroes base's data.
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

/// The regions of `[0, target_size)` that a diff built from these extent maps leaves out without either file mapping
/// them: both files report a hole there (or the base ends before it) and no emitted range covers it. A restore keeps
/// the base's bytes there, zero-extended past the base's end, so such a region is right only if it reads as zeros in
/// both files. Sorted, disjoint, half-open `(start, end)` pairs.
pub fn unmapped_skipped_regions(
	target_extents: &[Extent],
	base_extents: Option<&[Extent]>,
	base_size: u64,
	target_size: u64,
	ranges: &[DiffRange],
) -> Vec<(u64, u64)> {
	let mut covered: Vec<(u64, u64)> =
		target_extents
			.iter()
			.map(|e| (e.logical_offset, e.logical_offset.saturating_add(e.length)))
			.chain(
				base_extents.unwrap_or(&[]).iter().filter(|e| e.logical_offset < base_size).map(|e| {
					(e.logical_offset, e.logical_offset.saturating_add(e.length).min(base_size))
				}),
			)
			.chain(ranges.iter().map(|r| (r.logical_offset, r.logical_offset + r.length)))
			.collect();
	covered.sort_unstable();
	let mut regions = Vec::new();
	let mut pos = 0u64;
	for (start, end) in covered {
		if start >= target_size {
			break;
		}
		if start > pos {
			regions.push((pos, start));
		}
		pos = pos.max(end);
	}
	if pos < target_size {
		regions.push((pos, target_size));
	}
	regions
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A small file in a copy-on-write file system: each 4 KiB block is a hole (reads zeros) or a physical block whose
	/// bytes are its own fill value, so two files that map a block to the same physical block read the same there.
	type Layout = Vec<Option<u64>>;

	fn block_bytes(block: Option<u64>) -> Vec<u8> {
		match block {
			None => vec![0u8; BLOCK_SIZE as usize],
			Some(physical) => vec![physical as u8 + 1; BLOCK_SIZE as usize],
		}
	}

	fn file_bytes(layout: &Layout, size: u64) -> Vec<u8> {
		let mut bytes: Vec<u8> = layout.iter().flat_map(|&block| block_bytes(block)).collect();
		bytes.truncate(size as usize);
		bytes
	}

	/// Answers block-map queries for `layout` the way a file system does: the run of equal kind starting at the offset,
	/// holes merged, mapped blocks merged while physically contiguous, and at most `cap` blocks per answer.
	fn answer(layout: &Layout, offset: u64, cap: usize) -> BlockMapRun {
		let first = (offset / BLOCK_SIZE) as usize;
		let skip = offset % BLOCK_SIZE;
		let mut blocks = 1usize;
		while blocks < cap
			&& first + blocks < layout.len()
			&& match (layout[first], layout[first + blocks]) {
				(None, None) => true,
				(Some(a), Some(b)) => b == a + blocks as u64,
				_ => false,
			} {
			blocks += 1;
		}
		let length = blocks as u64 * BLOCK_SIZE - skip;
		match layout[first] {
			None => BlockMapRun::Hole { length },
			Some(physical) => BlockMapRun::Mapped { physical: physical * BLOCK_SIZE + skip, length },
		}
	}

	fn all_layouts(max_blocks: usize, physical_blocks: u64) -> Vec<Layout> {
		let mut layouts: Vec<Layout> = vec![Vec::new()];
		let mut frontier: Vec<Layout> = vec![Vec::new()];
		for _ in 0..max_blocks {
			let mut next = Vec::new();
			for layout in &frontier {
				for choice in std::iter::once(None).chain((0..physical_blocks).map(Some)) {
					let mut grown = layout.clone();
					grown.push(choice);
					next.push(grown);
				}
			}
			layouts.extend(next.iter().cloned());
			frontier = next;
		}
		layouts
	}

	fn sizes_for(layout: &Layout) -> Vec<u64> {
		let full = layout.len() as u64 * BLOCK_SIZE;
		if full == 0 { vec![0] } else { vec![full, full - 100] }
	}

	#[test]
	fn a_diff_built_from_block_map_runs_restores_the_target_for_every_small_file() {
		let layouts = all_layouts(3, 3);
		let mut cases = 0u64;
		for base in &layouts {
			for base_size in sizes_for(base) {
				let base_bytes = file_bytes(base, base_size);
				for target in &layouts {
					for target_size in sizes_for(target) {
						let target_bytes = file_bytes(target, target_size);
						for cap in [1usize, usize::MAX] {
							let target_extents =
								extents_from_runs(target_size, |offset, _| Ok(answer(target, offset, cap)))
									.unwrap();
							let base_extents =
								extents_from_runs(base_size, |offset, _| Ok(answer(base, offset, cap)))
									.unwrap();
							let ranges =
								diff_ranges(&target_extents, Some(&base_extents), target_size, base_size)
									.unwrap();
							let mut restored = base_bytes.clone();
							restored.resize(target_size as usize, 0);
							for range in &ranges {
								let start = range.logical_offset as usize;
								let end = start + range.length as usize;
								restored[start..end].copy_from_slice(&target_bytes[start..end]);
							}
							assert_eq!(
								restored, target_bytes,
								"base {base:?} ({base_size} B), target {target:?} ({target_size} B), cap {cap}"
							);
							cases += 1;
						}
					}
				}
			}
		}
		assert!(cases > 50_000, "{cases}");
	}

	#[test]
	fn regions_neither_file_maps_and_no_range_covers_are_the_ones_left_to_check() {
		let extent = |logical: u64, length: u64| Extent {
			logical_offset: logical * BLOCK_SIZE,
			physical_offset: 1000 * BLOCK_SIZE + logical * BLOCK_SIZE,
			length: length * BLOCK_SIZE,
			shared: true,
		};
		// Target maps blocks 0-1 and 6; base maps 0-1 and 4 and ends after block 7; block 4 is emitted.
		let target = [extent(0, 2), extent(6, 1)];
		let base = [extent(0, 2), extent(4, 1)];
		let ranges = diff_ranges(&target, Some(&base), 10 * BLOCK_SIZE, 8 * BLOCK_SIZE).unwrap();
		assert_eq!(
			ranges,
			vec![
				DiffRange { logical_offset: 4 * BLOCK_SIZE, length: BLOCK_SIZE },
				DiffRange { logical_offset: 6 * BLOCK_SIZE, length: BLOCK_SIZE },
			]
		);
		assert_eq!(
			unmapped_skipped_regions(&target, Some(&base), 8 * BLOCK_SIZE, 10 * BLOCK_SIZE, &ranges),
			vec![
				(2 * BLOCK_SIZE, 4 * BLOCK_SIZE),
				(5 * BLOCK_SIZE, 6 * BLOCK_SIZE),
				(7 * BLOCK_SIZE, 10 * BLOCK_SIZE)
			]
		);
		assert_eq!(
			unmapped_skipped_regions(&target, None, 0, 7 * BLOCK_SIZE, &[]),
			vec![(2 * BLOCK_SIZE, 6 * BLOCK_SIZE)]
		);
	}

	#[test]
	fn a_block_map_run_of_no_bytes_stops_the_walk() {
		let error = extents_from_runs(3 * BLOCK_SIZE, |offset, _| {
			Ok(if offset == 0 {
				BlockMapRun::Mapped { physical: 0, length: BLOCK_SIZE }
			} else {
				BlockMapRun::Hole { length: 0 }
			})
		})
		.unwrap_err();
		assert!(
			matches!(
				error,
				BlockdiffError::UnsafeFileState { offset: BLOCK_SIZE, flag: "ZERO_LENGTH_RUN", .. }
			),
			"{error:?}"
		);
	}

	#[test]
	fn a_run_past_the_end_of_the_file_is_cut_at_the_end() {
		let extents = extents_from_runs(5000, |_, _| {
			Ok(BlockMapRun::Mapped { physical: 8192, length: 2 * BLOCK_SIZE })
		})
		.unwrap();
		assert_eq!(
			extents,
			vec![Extent { logical_offset: 0, physical_offset: 8192, length: 5000, shared: true }]
		);
	}

	#[test]
	fn log2phys_answers_map_holes_and_refuse_other_negative_values() {
		assert_eq!(
			BlockMapRun::from_log2phys(0, -1, 4096).unwrap(),
			BlockMapRun::Hole { length: 4096 }
		);
		assert_eq!(
			BlockMapRun::from_log2phys(0, 1 << 20, 8192).unwrap(),
			BlockMapRun::Mapped { physical: 1 << 20, length: 8192 }
		);
		assert_eq!(
			BlockMapRun::from_log2phys(4096, -2, 4096).unwrap_err().code(),
			"UNSAFE_FILE_STATE"
		);
		assert_eq!(BlockMapRun::from_log2phys(4096, 0, -1).unwrap_err().code(), "UNSAFE_FILE_STATE");
	}
}
