// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Changes from upstream:
// - Replaced direct `println!` output with structured `ViewResult` plus `format_view`.
// - Replaced `logical_offset + length` with `checked_add` to prevent overflow/panic on large values.
// - Uses strict `read_and_validate_header` for `.bdiff` inspection (detects both `.bdiff` extension
//   and `BDIFFv1\0` magic header).

use std::fmt::Write as _;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use crate::error::BlockdiffError;
use crate::format::{DiffRange, MAGIC, format_size};
use crate::platform::content::read_and_validate_header;
use crate::platform::{FileExtent, file_extents};

/// Parsed inspection result for either a `.bdiff` file or a regular file's extent map.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ViewResult {
	BDiff {
		file: String,
		magic: [u8; 8],
		target_size: u64,
		base_size: u64,
		total_diff_bytes: u64,
		ranges: Vec<DiffRange>,
	},
	Extents {
		file: String,
		total_bytes: u64,
		extents: Vec<FileExtent>,
	},
}

/// Parses an optional hexadecimal offset (with or without `0x` / `0X` prefix).
pub fn parse_hex_offset(offset_str: &str) -> Result<u64, BlockdiffError> {
	let cleaned = offset_str
		.trim()
		.strip_prefix("0x")
		.or_else(|| offset_str.trim().strip_prefix("0X"))
		.unwrap_or_else(|| offset_str.trim());
	u64::from_str_radix(cleaned, 16).map_err(|err| {
		BlockdiffError::invalid_input(format!("Invalid hex offset '{offset_str}': {err}"))
	})
}

/// Inspects a `.bdiff` file (if it has a `.bdiff` extension or starts with `BDIFFv1\0`)
/// or reads the filesystem extent map of a regular file.
pub fn view_path(path: &Path) -> Result<ViewResult, BlockdiffError> {
	let is_bdiff_ext =
		path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("bdiff"));

	let mut file = File::open(path)
		.map_err(|err| BlockdiffError::io(format!("Failed to open '{}'", path.display()), err))?;

	let mut magic_probe = [0u8; 8];
	let has_bdiff_magic = file.read_exact(&mut magic_probe).is_ok() && &magic_probe == MAGIC;

	if is_bdiff_ext || has_bdiff_magic {
		let (header, _data_start, _file_len) = read_and_validate_header(&mut file, path)?;
		let total_diff_bytes = header.total_diff_bytes()?;
		return Ok(ViewResult::BDiff {
			file: path.display().to_string(),
			magic: header.magic,
			target_size: header.target_size,
			base_size: header.base_size,
			total_diff_bytes,
			ranges: header.ranges,
		});
	}

	let extents = file_extents(path)?;
	let total_bytes = extents.iter().fold(0u64, |acc, e| acc.saturating_add(e.length));
	Ok(ViewResult::Extents { file: path.display().to_string(), total_bytes, extents })
}

/// Formats a [`ViewResult`] in upstream `blockdiff view`'s human-readable output format.
pub fn format_view(view: &ViewResult, filter_offset: Option<u64>) -> String {
	let mut out = String::new();
	match view {
		ViewResult::BDiff { file, magic, target_size, base_size, total_diff_bytes, ranges } => {
			let _ = writeln!(out, "BDiff File: {file}");
			let _ = writeln!(out, "Magic: {:?}", String::from_utf8_lossy(magic));
			let _ = writeln!(out, "Target file size: {}", format_size(*target_size));
			let _ = writeln!(out, "Base file size: {}", format_size(*base_size));
			let _ = writeln!(out, "Number of ranges: {}", ranges.len());
			let _ = writeln!(out, "Total diff size: {}", format_size(*total_diff_bytes));
			let _ = writeln!(out, "\nRanges:");

			if let Some(offset) = filter_offset {
				let containing_idx = ranges.iter().position(|r| {
					r.logical_offset <= offset
						&& r.logical_offset.checked_add(r.length).is_some_and(|end| offset < end)
				});
				if let Some(idx) = containing_idx {
					let start_idx = idx.saturating_sub(3);
					let end_idx = idx.saturating_add(4).min(ranges.len());
					for (i, range) in ranges.iter().enumerate().take(end_idx).skip(start_idx) {
						let marker = if i == idx { ">" } else { " " };
						let _ = writeln!(
							out,
							"  {marker}{i}: offset={:#x} length={:#x} ({})",
							range.logical_offset,
							range.length,
							format_size(range.length)
						);
					}
				} else {
					let _ = writeln!(out, "  No range contains offset {offset:#x}");
				}
			} else {
				for (i, range) in ranges.iter().enumerate() {
					let _ = writeln!(
						out,
						"  {i}: offset={:#x} length={:#x} ({})",
						range.logical_offset,
						range.length,
						format_size(range.length)
					);
				}
			}
		},
		ViewResult::Extents { file, total_bytes, extents } => {
			let _ = writeln!(out, "File: {file}");
			let _ = writeln!(out, "Total file size: {}", format_size(*total_bytes));
			let _ = writeln!(out, "Number of extents: {}", extents.len());
			let _ = writeln!(out, "\nExtents:");

			if let Some(offset) = filter_offset {
				let containing_idx = extents.iter().position(|e| {
					e.logical_offset <= offset
						&& e.logical_offset.checked_add(e.length).is_some_and(|end| offset < end)
				});
				if let Some(idx) = containing_idx {
					let start_idx = idx.saturating_sub(3);
					let end_idx = idx.saturating_add(4).min(extents.len());
					for (i, extent) in extents.iter().enumerate().take(end_idx).skip(start_idx) {
						let marker = if i == idx { ">" } else { " " };
						let _ = writeln!(
							out,
							"  {marker}{i}: logical={:#x} physical={:#x} length={:#x} ({}) flags={}",
							extent.logical_offset,
							extent.physical_offset,
							extent.length,
							format_size(extent.length),
							extent.flags
						);
					}
				} else {
					let _ = writeln!(out, "  No extent contains offset {offset:#x}");
				}
			} else {
				for (i, extent) in extents.iter().enumerate() {
					let _ = writeln!(
						out,
						"  {i}: logical={:#x} physical={:#x} length={:#x} ({}) flags={}",
						extent.logical_offset,
						extent.physical_offset,
						extent.length,
						format_size(extent.length),
						extent.flags
					);
				}
			}
		},
	}
	out
}
