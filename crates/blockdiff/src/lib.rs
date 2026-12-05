// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Public library entry point exposing Cognition's `.bdiff` format, pure verification-ready
// core (`parse_header`, `serialize_header`, `validate_header`, `diff_ranges`), filesystem
// capability probing, three-tier create/apply engines, and `view`.

mod atomic_file;
pub mod diff;
pub mod error;
pub mod format;
pub mod platform;
pub mod view;

use std::path::Path;

pub use diff::{Extent, diff_ranges};
pub use error::BlockdiffError;
pub use format::{
	BDiffHeader, BLOCK_SIZE, DiffRange, HEADER_FIXED_LEN, HeaderPrefix, MAGIC, MAX_RANGE_COUNT,
	RANGE_ENCODED_LEN, format_size, header_padded_len, header_unpadded_len,
	max_ranges_for_target_size, parse_header, parse_header_prefix, serialize_header,
	validate_header, validate_next_range,
};
pub use platform::content::{compute_block_hashes, sha256_file};
pub use platform::{
	CapabilityReport, CaptureEngine, EngineRequest, FileExtent, probe_capabilities,
};
pub use view::{ViewResult, format_view, parse_hex_offset, view_path};

/// Options for [`create_diff`].
#[derive(Clone, Debug)]
pub struct CreateOptions<'a> {
	pub bdiff_output: &'a Path,
	pub target_file: &'a Path,
	pub base_file: Option<&'a Path>,
	pub engine: EngineRequest,
	/// Optional concatenated 32-byte SHA-256 digests of the base file's 4 KiB blocks.
	/// Enables the content engine to read only the target file without reading the base file.
	pub base_block_hashes: Option<&'a [u8]>,
	/// Base file size in bytes when `base_block_hashes` is supplied without `base_file`.
	pub base_size: Option<u64>,
	/// When true, read back and SHA-256 hash the generated `.bdiff` to confirm media readability.
	pub verify: bool,
}

/// Result returned by [`create_diff`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreateResult {
	pub engine: CaptureEngine,
	pub target_size: u64,
	pub base_size: u64,
	pub range_count: usize,
	pub diff_data_bytes: u64,
	pub bdiff_file_bytes: u64,
	/// True when the block-map engine observed at least one shared extent between target and base.
	pub shared_extents_found: bool,
	/// Present when `--engine auto` fell back from a faster engine, explaining why.
	pub fallback_reason: Option<String>,
	/// Lowercase hex SHA-256 of the written `.bdiff` when `verify` was true.
	pub bdiff_sha256: Option<String>,
}

/// Options for [`apply_diff`].
#[derive(Clone, Debug)]
pub struct ApplyOptions<'a> {
	pub bdiff_input: &'a Path,
	pub target_file: &'a Path,
	pub base_file: Option<&'a Path>,
	/// Optional expected lowercase hex SHA-256 of `base_file`, verified before writing output.
	pub expected_base_sha256: Option<&'a str>,
	/// Explicitly apply without a base even when `header.base_size > 0` (only for self-contained
	/// compact `.bdiff` files created with no base, such as upstream `blockdiff create <out> <target>`).
	pub allow_no_base: bool,
}

/// Result returned by [`apply_diff`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApplyResult {
	pub target_size: u64,
	pub base_size: u64,
	pub range_count: usize,
	pub diff_data_bytes: u64,
	pub used_reflink: bool,
}

/// Output of [`compute_block_hashes`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BlockHashesResult {
	pub file_size: u64,
	pub block_size: u64,
	pub block_count: u64,
	pub file_sha256: String,
	/// Concatenated 32-byte SHA-256 digests, one per 4 KiB block.
	pub block_hashes: Vec<u8>,
}

/// Creates a `.bdiff` file atomically using the requested (or auto-probed) capture engine.
pub fn create_diff(options: &CreateOptions<'_>) -> Result<CreateResult, BlockdiffError> {
	let mut result = create_diff_inner(options)?;
	if options.verify {
		// Read back and hash every byte of the output so unreadable blocks on CoW media surface EIO.
		let digest = sha256_file(options.bdiff_output)?;
		result.bdiff_sha256 = Some(digest);
	}
	Ok(result)
}

fn create_diff_inner(options: &CreateOptions<'_>) -> Result<CreateResult, BlockdiffError> {
	match options.engine {
		EngineRequest::Content => platform::content::create_diff_content(
			options.bdiff_output,
			options.target_file,
			options.base_file,
			options.base_block_hashes,
			options.base_size,
			CaptureEngine::Content,
		),
		EngineRequest::MetadataOnly => {
			if options.base_block_hashes.is_some() {
				return Err(BlockdiffError::invalid_input(
					"base_block_hashes cannot be combined with metadata-only engine",
				));
			}
			#[cfg(target_os = "linux")]
			{
				platform::linux::create_diff_metadata(
					options.bdiff_output,
					options.target_file,
					options.base_file,
				)
			}
			#[cfg(windows)]
			{
				platform::windows::create_diff_refs(
					options.bdiff_output,
					options.target_file,
					options.base_file,
					true,
				)
			}
			#[cfg(not(any(target_os = "linux", windows)))]
			{
				Err(BlockdiffError::unsupported(format!(
					"metadata-only blockdiff is not supported on {}",
					std::env::consts::OS
				)))
			}
		},
		EngineRequest::CloneBase => {
			#[cfg(target_os = "macos")]
			{
				platform::macos::create_diff_clone_base(
					options.bdiff_output,
					options.target_file,
					options.base_file,
					options.base_block_hashes,
					options.base_size,
				)
			}
			#[cfg(windows)]
			{
				if options.base_block_hashes.is_some() {
					return platform::content::create_diff_content(
						options.bdiff_output,
						options.target_file,
						options.base_file,
						options.base_block_hashes,
						options.base_size,
						CaptureEngine::CloneBase,
					);
				}
				platform::windows::create_diff_refs(
					options.bdiff_output,
					options.target_file,
					options.base_file,
					false,
				)
			}
			#[cfg(not(any(target_os = "macos", windows)))]
			{
				Err(BlockdiffError::unsupported(format!(
					"clone-base blockdiff is not supported on {}",
					std::env::consts::OS
				)))
			}
		},
		EngineRequest::Auto => {
			if options.base_block_hashes.is_some() {
				return platform::content::create_diff_content(
					options.bdiff_output,
					options.target_file,
					options.base_file,
					options.base_block_hashes,
					options.base_size,
					CaptureEngine::Content,
				);
			}

			#[cfg(target_os = "linux")]
			{
				match platform::linux::create_diff_metadata(
					options.bdiff_output,
					options.target_file,
					options.base_file,
				) {
					Ok(result) => Ok(result),
					Err(
						err @ (BlockdiffError::Unsupported { .. }
						| BlockdiffError::UnsafeFileState { .. }),
					) => {
						let reason = err.to_string();
						let mut result = platform::content::create_diff_content(
							options.bdiff_output,
							options.target_file,
							options.base_file,
							None,
							None,
							CaptureEngine::Content,
						)?;
						result.fallback_reason = Some(reason);
						Ok(result)
					},
					Err(err) => Err(err),
				}
			}
			#[cfg(target_os = "macos")]
			{
				let dir = atomic_file::parent_dir_of(options.target_file);
				match probe_capabilities(dir) {
					Ok(cap) if cap.recommended_engine == CaptureEngine::CloneBase => {
						platform::macos::create_diff_clone_base(
							options.bdiff_output,
							options.target_file,
							options.base_file,
							None,
							None,
						)
					},
					Ok(cap) => {
						let mut result = platform::content::create_diff_content(
							options.bdiff_output,
							options.target_file,
							options.base_file,
							None,
							None,
							CaptureEngine::Content,
						)?;
						result.fallback_reason = cap.reason;
						Ok(result)
					},
					Err(err) => {
						let mut result = platform::content::create_diff_content(
							options.bdiff_output,
							options.target_file,
							options.base_file,
							None,
							None,
							CaptureEngine::Content,
						)?;
						result.fallback_reason = Some(err.to_string());
						Ok(result)
					},
				}
			}
			#[cfg(windows)]
			{
				match platform::windows::create_diff_refs(
					options.bdiff_output,
					options.target_file,
					options.base_file,
					false,
				) {
					Ok(result) => Ok(result),
					Err(
						err @ (BlockdiffError::Unsupported { .. }
						| BlockdiffError::UnsafeFileState { .. }),
					) => {
						let reason = err.to_string();
						let mut result = platform::windows::create_diff_windows_fallback(
							options.bdiff_output,
							options.target_file,
							options.base_file,
							None,
							None,
						)?;
						result.fallback_reason = Some(reason);
						Ok(result)
					},
					Err(err) => Err(err),
				}
			}
			#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
			{
				platform::content::create_diff_content(
					options.bdiff_output,
					options.target_file,
					options.base_file,
					None,
					None,
					CaptureEngine::Content,
				)
			}
		},
	}
}

/// Applies a `.bdiff` file atomically to produce `options.target_file`.
pub fn apply_diff(options: &ApplyOptions<'_>) -> Result<ApplyResult, BlockdiffError> {
	#[cfg(target_os = "linux")]
	{
		platform::linux::apply_diff_linux(options)
	}
	#[cfg(target_os = "macos")]
	{
		platform::macos::apply_diff_macos(options)
	}
	#[cfg(windows)]
	{
		platform::windows::apply_diff_windows(options)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
	{
		platform::content::apply_diff_portable(options)
	}
}

#[cfg(test)]
mod tests {
	use std::fs;
	use std::io::Write;
	use std::path::PathBuf;

	use super::*;

	fn temp_test_dir(name: &str) -> PathBuf {
		let dir = std::env::temp_dir().join(format!(
			"atomic-blockdiff-unit-{name}-{}-{:x}",
			std::process::id(),
			std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
		));
		fs::create_dir_all(&dir).unwrap();
		dir
	}

	#[test]
	fn header_round_trip_matches_upstream_bincode_layout() {
		let header = BDiffHeader::new(
			10_000,
			8_192,
			vec![
				DiffRange { logical_offset: 0, length: 4096 },
				DiffRange { logical_offset: 8192, length: 1808 },
			],
		);
		let bytes = serialize_header(&header).unwrap();
		// 8 magic + 8 target + 8 base + 8 count + 2*16 ranges = 64 bytes -> padded to 4096.
		assert_eq!(bytes.len(), 4096);
		assert_eq!(&bytes[0..8], b"BDIFFv1\0");
		assert_eq!(u64::from_le_bytes(bytes[8..16].try_into().unwrap()), 10_000);
		assert_eq!(u64::from_le_bytes(bytes[16..24].try_into().unwrap()), 8_192);
		assert_eq!(u64::from_le_bytes(bytes[24..32].try_into().unwrap()), 2);
		assert_eq!(u64::from_le_bytes(bytes[32..40].try_into().unwrap()), 0);
		assert_eq!(u64::from_le_bytes(bytes[40..48].try_into().unwrap()), 4096);
		assert_eq!(u64::from_le_bytes(bytes[48..56].try_into().unwrap()), 8192);
		assert_eq!(u64::from_le_bytes(bytes[56..64].try_into().unwrap()), 1808);
		assert!(bytes[64..4096].iter().all(|&b| b == 0));

		let file_len = 4096 + 4096 + 1808;
		let parsed = parse_header(&bytes, file_len).unwrap();
		assert_eq!(parsed, header);
	}

	#[test]
	fn header_exact_block_multiple_has_zero_padding() {
		// 32 + 16 * 254 = 4096 exact bytes -> data_start must be 4096 (0 padding).
		let ranges: Vec<DiffRange> =
			(0..254).map(|i| DiffRange { logical_offset: i * 8192, length: 4096 }).collect();
		let header = BDiffHeader::new(254 * 8192, 0, ranges);
		let bytes = serialize_header(&header).unwrap();
		assert_eq!(bytes.len(), 4096);
		let file_len = 4096 + 254 * 4096;
		assert_eq!(parse_header(&bytes, file_len).unwrap(), header);
	}

	#[test]
	fn parse_header_rejects_hostile_and_corrupt_inputs() {
		// 1. Bad magic
		let mut bad = vec![0u8; 4096];
		bad[0..8].copy_from_slice(b"NOPE0000");
		assert_eq!(parse_header(&bad, 4096).unwrap_err().code(), "CORRUPT");

		// 2. Huge range count (pre-allocation DoS attempt)
		let mut dos = vec![0u8; 4096];
		dos[0..8].copy_from_slice(MAGIC);
		dos[8..16].copy_from_slice(&4096u64.to_le_bytes());
		dos[24..32].copy_from_slice(&u64::MAX.to_le_bytes());
		assert_eq!(parse_header(&dos, 4096).unwrap_err().code(), "CORRUPT");

		// 3. Range exceeding target_size (bug B5 / X1)
		let mut oob = vec![0u8; 8192];
		oob[0..8].copy_from_slice(MAGIC);
		oob[8..16].copy_from_slice(&4096u64.to_le_bytes());
		oob[16..24].copy_from_slice(&4096u64.to_le_bytes());
		oob[24..32].copy_from_slice(&1u64.to_le_bytes());
		oob[32..40].copy_from_slice(&(1024 * 1024u64).to_le_bytes());
		oob[40..48].copy_from_slice(&4096u64.to_le_bytes());
		assert_eq!(parse_header(&oob, 8192).unwrap_err().code(), "CORRUPT");

		// 4. Unsorted / overlapping ranges (bug B5 / X4)
		let mut overlap = vec![0u8; 4096 + 8192];
		overlap[0..8].copy_from_slice(MAGIC);
		overlap[8..16].copy_from_slice(&16384u64.to_le_bytes());
		overlap[24..32].copy_from_slice(&2u64.to_le_bytes());
		overlap[32..40].copy_from_slice(&4096u64.to_le_bytes());
		overlap[40..48].copy_from_slice(&4096u64.to_le_bytes());
		overlap[48..56].copy_from_slice(&4096u64.to_le_bytes());
		overlap[56..64].copy_from_slice(&4096u64.to_le_bytes());
		assert_eq!(parse_header(&overlap, 4096 + 8192).unwrap_err().code(), "CORRUPT");

		// 5. Unaligned offset
		let mut unaligned = vec![0u8; 8192];
		unaligned[0..8].copy_from_slice(MAGIC);
		unaligned[8..16].copy_from_slice(&16384u64.to_le_bytes());
		unaligned[24..32].copy_from_slice(&1u64.to_le_bytes());
		unaligned[32..40].copy_from_slice(&1024u64.to_le_bytes());
		unaligned[40..48].copy_from_slice(&4096u64.to_le_bytes());
		assert_eq!(parse_header(&unaligned, 8192).unwrap_err().code(), "CORRUPT");

		// 6. Non-final short length
		let mut mid_short = vec![0u8; 4096 + 100];
		mid_short[0..8].copy_from_slice(MAGIC);
		mid_short[8..16].copy_from_slice(&8192u64.to_le_bytes());
		mid_short[24..32].copy_from_slice(&1u64.to_le_bytes());
		mid_short[32..40].copy_from_slice(&0u64.to_le_bytes());
		mid_short[40..48].copy_from_slice(&100u64.to_le_bytes());
		assert_eq!(parse_header(&mid_short, 4096 + 100).unwrap_err().code(), "CORRUPT");

		// 7. Trailing bytes / truncated data
		let good = serialize_header(&BDiffHeader::new(
			4096,
			0,
			vec![DiffRange { logical_offset: 0, length: 4096 }],
		))
		.unwrap();
		assert_eq!(parse_header(&good, 8191).unwrap_err().code(), "CORRUPT");
		assert_eq!(parse_header(&good, 8193).unwrap_err().code(), "CORRUPT");
		assert!(parse_header(&good, 8192).is_ok());

		// 8. target_size > i64::MAX
		let mut huge = vec![0u8; 4096];
		huge[0..8].copy_from_slice(MAGIC);
		huge[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
		assert_eq!(parse_header(&huge, 4096).unwrap_err().code(), "CORRUPT");
	}

	#[test]
	fn diff_ranges_covers_target_holes_over_base_data_b1() {
		// Base has 3 blocks [0, 12288); target punched a hole in block 1 [4096, 8192).
		let base =
			vec![Extent { logical_offset: 0, physical_offset: 100_000, length: 12288, shared: true }];
		let target = vec![
			Extent { logical_offset: 0, physical_offset: 100_000, length: 4096, shared: true },
			Extent { logical_offset: 8192, physical_offset: 108_192, length: 4096, shared: true },
		];
		let ranges = diff_ranges(&target, Some(&base), 12288, 12288).unwrap();
		assert_eq!(ranges, vec![DiffRange { logical_offset: 4096, length: 4096 }]);
	}

	#[test]
	fn diff_ranges_clamps_unaligned_eof_b2_and_rounds_1k_blocks_outward() {
		// Non-4 KiB target (5000 bytes) with block-rounded extent [0, 8192).
		let target =
			vec![Extent { logical_offset: 0, physical_offset: 4096, length: 8192, shared: false }];
		let ranges = diff_ranges(&target, None, 5000, 0).unwrap();
		assert_eq!(ranges, vec![DiffRange { logical_offset: 0, length: 5000 }]);

		// 1 KiB block filesystem: two sub-block diffs in block 0 coalesce into [0, 4096).
		let base =
			vec![Extent { logical_offset: 0, physical_offset: 1000, length: 8192, shared: true }];
		let target_1k = vec![
			Extent { logical_offset: 0, physical_offset: 1000, length: 1024, shared: true },
			Extent { logical_offset: 1024, physical_offset: 9000, length: 1024, shared: false },
			Extent { logical_offset: 2048, physical_offset: 3048, length: 6144, shared: true },
		];
		let ranges_1k = diff_ranges(&target_1k, Some(&base), 8192, 8192).unwrap();
		assert_eq!(ranges_1k, vec![DiffRange { logical_offset: 0, length: 4096 }]);
	}

	#[test]
	fn diff_ranges_base_grows_past_unaligned_base_size() {
		let base =
			vec![Extent { logical_offset: 0, physical_offset: 10_000, length: 8192, shared: true }];
		let target =
			vec![Extent { logical_offset: 0, physical_offset: 10_000, length: 8192, shared: true }];
		// Base was 5000 bytes, target grew to 8192 bytes: block [4096, 8192) must be emitted.
		let ranges = diff_ranges(&target, Some(&base), 8192, 5000).unwrap();
		assert_eq!(ranges, vec![DiffRange { logical_offset: 4096, length: 4096 }]);
	}

	#[test]
	fn content_engine_round_trip_unaligned_and_block_hashes() {
		let dir = temp_test_dir("content");
		let base = dir.join("base.bin");
		let target = dir.join("target.bin");
		let bdiff = dir.join("diff.bdiff");
		let bdiff_hashed = dir.join("diff_hashed.bdiff");
		let restored = dir.join("restored.bin");

		let mut base_data = vec![b'A'; 10_000];
		base_data[4096..8192].fill(b'B');
		fs::write(&base, &base_data).unwrap();

		let mut target_data = base_data.clone();
		target_data[5000] = b'Z';
		target_data.extend_from_slice(b"tail-bytes-123");
		fs::write(&target, &target_data).unwrap();

		let res = create_diff(&CreateOptions {
			bdiff_output: &bdiff,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::Content,
			base_block_hashes: None,
			base_size: None,
			verify: true,
		})
		.unwrap();
		assert_eq!(res.engine, CaptureEngine::Content);
		assert_eq!(res.target_size, target_data.len() as u64);
		assert_eq!(res.base_size, base_data.len() as u64);
		assert_eq!(res.bdiff_sha256, Some(sha256_file(&bdiff).unwrap()));

		// Also create using only block hashes (no base file read!)
		let hashes = compute_block_hashes(&base).unwrap();
		let res_h = create_diff(&CreateOptions {
			bdiff_output: &bdiff_hashed,
			target_file: &target,
			base_file: None,
			engine: EngineRequest::Content,
			base_block_hashes: Some(&hashes.block_hashes),
			base_size: Some(hashes.file_size),
			verify: false,
		})
		.unwrap();
		assert_eq!(res_h.range_count, res.range_count);
		assert!(res_h.bdiff_sha256.is_none());
		assert_eq!(fs::read(&bdiff).unwrap(), fs::read(&bdiff_hashed).unwrap());

		// Pre-populate restored with larger stale data to verify bug B3 fix (truncation + atomic replace).
		fs::write(&restored, vec![b'X'; 32_768]).unwrap();

		// Wrong base hash must be refused before modifying target.
		let bad_hash = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&base),
			expected_base_sha256: Some(
				"0000000000000000000000000000000000000000000000000000000000000000",
			),
			allow_no_base: false,
		});
		assert_eq!(bad_hash.unwrap_err().code(), "BASE_HASH_MISMATCH");
		assert_eq!(fs::read(&restored).unwrap().len(), 32_768);

		// Correct apply reproduces target byte for byte.
		let applied = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&base),
			expected_base_sha256: Some(&hashes.file_sha256),
			allow_no_base: false,
		})
		.unwrap();
		assert_eq!(applied.target_size, target_data.len() as u64);
		assert_eq!(fs::read(&restored).unwrap(), target_data);

		// Wrong base size must be refused (bug B4 fix).
		let wrong_base = dir.join("wrong_base.bin");
		fs::write(&wrong_base, vec![b'A'; 4096]).unwrap();
		let err = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&wrong_base),
			expected_base_sha256: None,
			allow_no_base: false,
		})
		.unwrap_err();
		assert_eq!(err.code(), "BASE_SIZE_MISMATCH");

		// Omitting --base when header.base_size > 0 must also be refused with BASE_SIZE_MISMATCH.
		let no_base_err = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: None,
			expected_base_sha256: None,
			allow_no_base: false,
		})
		.unwrap_err();
		assert_eq!(no_base_err.code(), "BASE_SIZE_MISMATCH");
		assert!(no_base_err.to_string().contains("--no-base"));

		// Upstream-style compact .bdiff (writes base_size == target_size with all non-zero blocks)
		// is refused without --no-base and restored accurately with allow_no_base: true (A6).
		let upstream_compact = dir.join("upstream-compact.bdiff");
		let compact_data = vec![b'U'; 8192];
		let mut compact_hdr = serialize_header(&BDiffHeader::new(
			8192,
			8192,
			vec![DiffRange { logical_offset: 0, length: 8192 }],
		))
		.unwrap();
		compact_hdr.extend_from_slice(&compact_data);
		fs::write(&upstream_compact, &compact_hdr).unwrap();

		let compact_out = dir.join("compact-restored.bin");
		assert_eq!(
			apply_diff(&ApplyOptions {
				bdiff_input: &upstream_compact,
				target_file: &compact_out,
				base_file: None,
				expected_base_sha256: None,
				allow_no_base: false,
			})
			.unwrap_err()
			.code(),
			"BASE_SIZE_MISMATCH"
		);
		assert!(!compact_out.exists());

		apply_diff(&ApplyOptions {
			bdiff_input: &upstream_compact,
			target_file: &compact_out,
			base_file: None,
			expected_base_sha256: None,
			allow_no_base: true,
		})
		.unwrap();
		assert_eq!(fs::read(&compact_out).unwrap(), compact_data);

		// Dead-PID stale sibling temp files are reaped on next create/apply (A1).
		let orphan = dir.join(".blockdiff-apply-99999999-0-deadbeef.tmp");
		fs::write(&orphan, b"stale-orphan").unwrap();
		assert!(orphan.exists());
		atomic_file::reap_stale_siblings(&dir);
		assert!(!orphan.exists());

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn view_bdiff_and_offset_filter_no_overflow() {
		let dir = temp_test_dir("view");
		let target = dir.join("t.bin");
		let bdiff = dir.join("t.bdiff");
		fs::write(&target, vec![1u8; 8192]).unwrap();
		create_diff(&CreateOptions {
			bdiff_output: &bdiff,
			target_file: &target,
			base_file: None,
			engine: EngineRequest::Content,
			base_block_hashes: None,
			base_size: None,
			verify: false,
		})
		.unwrap();

		let view = view_path(&bdiff).unwrap();
		let text = format_view(&view, Some(0x1000));
		assert!(text.contains("BDiff File:"));
		assert!(text.contains(">0: offset=0x0 length=0x2000"));
		let max_text = format_view(&view, Some(u64::MAX));
		assert!(max_text.contains("No range contains offset"));

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn hostile_sparse_huge_range_count_is_rejected_without_oom() {
		let dir = temp_test_dir("hostile-sparse");
		let target_out = dir.join("out.bin");

		// Case 1: target_size = 4096, count = 2^40, extended sparse to 16 TiB+ (if FS supports 16 TiB).
		// Even on filesystems with smaller max file sizes (e.g., 16 GiB), test count = 2^28 (4 GiB sparse)
		// AND test parse_header_prefix directly for count = 2^40!
		let mut prefix_40 = [0u8; 32];
		prefix_40[0..8].copy_from_slice(MAGIC);
		prefix_40[8..16].copy_from_slice(&4096u64.to_le_bytes());
		prefix_40[16..24].copy_from_slice(&0u64.to_le_bytes());
		prefix_40[24..32].copy_from_slice(&(1u64 << 40).to_le_bytes());
		let file_len_40 = header_padded_len(1u64 << 40).unwrap();
		assert_eq!(parse_header_prefix(&prefix_40, file_len_40).unwrap_err().code(), "CORRUPT");

		// Case 2: huge target_size (64 TiB) AND huge count (MAX_RANGE_COUNT + 1) -> rejected by hard cap.
		let mut prefix_cap = [0u8; 32];
		prefix_cap[0..8].copy_from_slice(MAGIC);
		prefix_cap[8..16].copy_from_slice(&((MAX_RANGE_COUNT + 2) * BLOCK_SIZE).to_le_bytes());
		prefix_cap[24..32].copy_from_slice(&(MAX_RANGE_COUNT + 1).to_le_bytes());
		let file_len_cap = header_padded_len(MAX_RANGE_COUNT + 1).unwrap();
		assert_eq!(parse_header_prefix(&prefix_cap, file_len_cap).unwrap_err().code(), "CORRUPT");

		// Case 3: live sparse file on disk with count = 2^24 (within cap, large target_size) where range 0 is all zeros:
		// streaming parser must fail immediately on range 0 in the first 64 KiB chunk without allocating 256 MiB!
		let sparse_bdiff = dir.join("sparse-zeros.bdiff");
		let count = MAX_RANGE_COUNT;
		let big_target_size = count * BLOCK_SIZE;
		let padded = header_padded_len(count).unwrap();
		{
			let mut f = fs::File::create(&sparse_bdiff).unwrap();
			f.write_all(MAGIC).unwrap();
			f.write_all(&big_target_size.to_le_bytes()).unwrap();
			f.write_all(&0u64.to_le_bytes()).unwrap();
			f.write_all(&count.to_le_bytes()).unwrap();
			f.set_len(padded).unwrap();
		}
		let start = std::time::Instant::now();
		let err = apply_diff(&ApplyOptions {
			bdiff_input: &sparse_bdiff,
			target_file: &target_out,
			base_file: None,
			expected_base_sha256: None,
			allow_no_base: false,
		})
		.unwrap_err();
		assert_eq!(err.code(), "CORRUPT");
		assert!(err.to_string().contains("range 0 has zero length"));
		assert!(
			start.elapsed() < std::time::Duration::from_secs(2),
			"streaming rejection should be instant"
		);
		assert!(!target_out.exists());

		// Case 4: live 16 TiB sparse file with count = 2^40 (if filesystem allows 16 TiB sparse length, e.g. XFS/ext4)
		let huge_sparse = dir.join("sparse-2pow40.bdiff");
		if let Ok(mut f) = fs::File::create(&huge_sparse) {
			f.write_all(&prefix_40).unwrap();
			if f.set_len(file_len_40).is_ok() {
				drop(f);
				let err40 = apply_diff(&ApplyOptions {
					bdiff_input: &huge_sparse,
					target_file: &target_out,
					base_file: None,
					expected_base_sha256: None,
					allow_no_base: false,
				})
				.unwrap_err();
				assert_eq!(err40.code(), "CORRUPT");
				assert!(!target_out.exists());
			}
		}

		let _ = fs::remove_dir_all(&dir);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn xfs_metadata_only_holes_unaligned_and_cross_device_refusal() {
		let Ok(xfs_root) = std::env::var("ATOMIC_BLOCKDIFF_XFS_DIR") else {
			return;
		};
		let xfs_dir = PathBuf::from(xfs_root).join(format!("blockdiff-xfs-{}", std::process::id()));
		fs::create_dir_all(&xfs_dir).unwrap();

		let cap = probe_capabilities(&xfs_dir).unwrap();
		assert_eq!(cap.fs_type, "xfs");
		assert_eq!(cap.recommended_engine, CaptureEngine::MetadataOnly);
		assert!(cap.block_map);
		assert!(cap.whole_file_clone);
		assert!(cap.range_clone);

		// 1. Hole punched in target over base data (bug B1 / U2)
		let base = xfs_dir.join("base.img");
		let target = xfs_dir.join("target.img");
		let bdiff = xfs_dir.join("hole.bdiff");
		let out = xfs_dir.join("out.img");
		fs::write(&base, vec![b'A'; 12_288]).unwrap();
		let status = std::process::Command::new("cp")
			.args(["--reflink=always"])
			.arg(&base)
			.arg(&target)
			.status()
			.unwrap();
		assert!(status.success());
		let punch = std::process::Command::new("fallocate")
			.args(["-p", "-o", "4096", "-l", "4096"])
			.arg(&target)
			.status()
			.unwrap();
		assert!(punch.success());

		let res = create_diff(&CreateOptions {
			bdiff_output: &bdiff,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::MetadataOnly,
			base_block_hashes: None,
			base_size: None,
			verify: true,
		})
		.unwrap();
		assert_eq!(res.engine, CaptureEngine::MetadataOnly);
		assert!(res.shared_extents_found);
		assert_eq!(res.range_count, 1);
		assert_eq!(res.diff_data_bytes, 4096);
		assert!(res.bdiff_sha256.is_some());

		let applied = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &out,
			base_file: Some(&base),
			expected_base_sha256: None,
			allow_no_base: false,
		})
		.unwrap();
		assert!(applied.used_reflink);
		assert_eq!(fs::read(&out).unwrap(), fs::read(&target).unwrap());

		// 2. Non-4 KiB-aligned file size (bug B2 / U1)
		let small_base = xfs_dir.join("small_base.bin");
		let small_target = xfs_dir.join("small_target.bin");
		let small_bdiff = xfs_dir.join("small.bdiff");
		let small_out = xfs_dir.join("small_out.bin");
		fs::write(&small_base, vec![b'M'; 5000]).unwrap();
		let mut st = fs::File::create(&small_target).unwrap();
		st.write_all(&vec![b'M'; 4096]).unwrap();
		st.write_all(&vec![b'N'; 1111]).unwrap();
		st.sync_all().unwrap();

		let sres = create_diff(&CreateOptions {
			bdiff_output: &small_bdiff,
			target_file: &small_target,
			base_file: Some(&small_base),
			engine: EngineRequest::MetadataOnly,
			base_block_hashes: None,
			base_size: None,
			verify: false,
		})
		.unwrap();
		assert_eq!(sres.target_size, 5207);
		apply_diff(&ApplyOptions {
			bdiff_input: &small_bdiff,
			target_file: &small_out,
			base_file: Some(&small_base),
			expected_base_sha256: None,
			allow_no_base: false,
		})
		.unwrap();
		assert_eq!(fs::read(&small_out).unwrap(), fs::read(&small_target).unwrap());

		// 3. Appending bytes to a large reflink copy (triggers XFS speculative post-EOF UNWRITTEN extent)
		// must still succeed on metadata-only without falling back to content.
		let append_base = xfs_dir.join("append_base.img");
		let append_target = xfs_dir.join("append_target.img");
		let append_bdiff = xfs_dir.join("append.bdiff");
		let append_out = xfs_dir.join("append_out.img");
		fs::write(&append_base, vec![b'Q'; 4 * 1024 * 1024]).unwrap();
		let cp_status = std::process::Command::new("cp")
			.args(["--reflink=always"])
			.arg(&append_base)
			.arg(&append_target)
			.status()
			.unwrap();
		assert!(cp_status.success());
		{
			use std::io::{Seek, SeekFrom};
			let mut f = fs::OpenOptions::new().read(true).write(true).open(&append_target).unwrap();
			f.seek(SeekFrom::Start(8192)).unwrap();
			f.write_all(b"X").unwrap();
			f.seek(SeekFrom::End(0)).unwrap();
			f.write_all(b"tail").unwrap();
			f.sync_all().unwrap();
		}
		let append_res = create_diff(&CreateOptions {
			bdiff_output: &append_bdiff,
			target_file: &append_target,
			base_file: Some(&append_base),
			engine: EngineRequest::MetadataOnly,
			base_block_hashes: None,
			base_size: None,
			verify: false,
		})
		.unwrap();
		assert_eq!(append_res.engine, CaptureEngine::MetadataOnly);
		assert_eq!(append_res.target_size, 4 * 1024 * 1024 + 4);
		assert!(append_res.shared_extents_found);
		assert!(append_res.fallback_reason.is_none());
		apply_diff(&ApplyOptions {
			bdiff_input: &append_bdiff,
			target_file: &append_out,
			base_file: Some(&append_base),
			expected_base_sha256: None,
			allow_no_base: false,
		})
		.unwrap();
		assert_eq!(fs::read(&append_out).unwrap(), fs::read(&append_target).unwrap());

		// 4. Cross-device base refusal under metadata-only (bug U5), and auto fallback reports fallback_reason
		let other_dir = temp_test_dir("xdev");
		let other_base = other_dir.join("other_base.bin");
		fs::write(&other_base, vec![b'A'; 12_288]).unwrap();
		use std::os::unix::fs::MetadataExt;
		if fs::metadata(&other_base).unwrap().dev() != fs::metadata(&target).unwrap().dev() {
			let xdev_err = create_diff(&CreateOptions {
				bdiff_output: &xfs_dir.join("xdev.bdiff"),
				target_file: &target,
				base_file: Some(&other_base),
				engine: EngineRequest::MetadataOnly,
				base_block_hashes: None,
				base_size: None,
				verify: false,
			})
			.unwrap_err();
			assert_eq!(xdev_err.code(), "UNSUPPORTED");

			let auto_res = create_diff(&CreateOptions {
				bdiff_output: &xfs_dir.join("xdev-auto.bdiff"),
				target_file: &target,
				base_file: Some(&other_base),
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: false,
			})
			.unwrap();
			assert_eq!(auto_res.engine, CaptureEngine::Content);
			assert!(auto_res.fallback_reason.is_some());
		}
		let _ = fs::remove_dir_all(&other_dir);
		let _ = fs::remove_dir_all(&xfs_dir);
	}

	/// Independent byte-level model of `apply` + differential check across 400 randomized
	/// extent/hole/block-size configurations (including 512 B, 1 KiB, 4 KiB, and 16 KiB extents).
	#[test]
	fn diff_ranges_differential_against_byte_model() {
		struct Lcg(u64);
		impl Lcg {
			fn next(&mut self) -> u64 {
				self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
				self.0 >> 16
			}
			fn range(&mut self, max: u64) -> u64 {
				if max == 0 { 0 } else { self.next() % max }
			}
		}

		let mut rng = Lcg(0xB10C_D1FF_2026);
		let block_sizes = [512u64, 1024, 4096, 16384];

		for case_idx in 0..400u64 {
			let unit = block_sizes[(case_idx as usize) % block_sizes.len()];
			let max_units = if unit == 16384 { 4 } else { 12 };
			let base_size = rng.range(max_units * unit + 1);
			let target_size = rng.range(max_units * unit + 1);
			let has_base = rng.range(5) != 0;

			// Build an abstract physical disk where physical offset -> deterministic non-zero byte.
			let disk_byte =
				|phys: u64| -> u8 { ((phys.wrapping_mul(31) ^ (phys >> 7)) % 251 + 1) as u8 };

			let mut base_extents = Vec::new();
			let mut next_phys = 65536u64;
			if has_base && base_size > 0 {
				let mut off = 0u64;
				while off < base_size {
					let span_units = rng.range(3) + 1;
					let len = span_units * unit;
					if rng.range(3) != 0 {
						base_extents.push(Extent {
							logical_offset: off,
							physical_offset: next_phys,
							length: len,
							shared: rng.range(4) != 0,
						});
						next_phys += len + unit;
					}
					off += len;
				}
			}

			// Build target extents: some shared with base, some new physical, some holes.
			let mut target_extents = Vec::new();
			if target_size > 0 {
				let mut off = 0u64;
				while off < target_size {
					let span_units = rng.range(3) + 1;
					let len = span_units * unit;
					let mode = rng.range(4);
					if mode == 0 {
						// Hole in target
					} else if mode == 1 && has_base {
						// Try to share physical mapping with base if base has a covering extent here
						if let Some(b) = base_extents
							.iter()
							.find(|b| b.logical_offset <= off && off + len <= b.logical_offset + b.length)
						{
							target_extents.push(Extent {
								logical_offset: off,
								physical_offset: b.physical_offset + (off - b.logical_offset),
								length: len,
								shared: b.shared && rng.range(5) != 0,
							});
						} else {
							target_extents.push(Extent {
								logical_offset: off,
								physical_offset: next_phys,
								length: len,
								shared: false,
							});
							next_phys += len + unit;
						}
					} else {
						target_extents.push(Extent {
							logical_offset: off,
							physical_offset: next_phys,
							length: len,
							shared: rng.range(3) == 0,
						});
						next_phys += len + unit;
					}
					off += len;
				}
			}

			let materialize = |extents: &[Extent], size: u64| -> Vec<u8> {
				let mut out = vec![0u8; size as usize];
				for ext in extents {
					let start = ext.logical_offset.min(size);
					let end = ext.logical_offset.saturating_add(ext.length).min(size);
					for pos in start..end {
						out[pos as usize] = disk_byte(ext.physical_offset + (pos - ext.logical_offset));
					}
				}
				out
			};

			let base_bytes = if has_base { materialize(&base_extents, base_size) } else { Vec::new() };
			let target_bytes = materialize(&target_extents, target_size);

			let ranges = diff_ranges(
				&target_extents,
				if has_base { Some(&base_extents) } else { None },
				target_size,
				if has_base { base_size } else { 0 },
			)
			.unwrap();

			// 1. Validate header invariants on every generated diff
			let hdr =
				BDiffHeader::new(target_size, if has_base { base_size } else { 0 }, ranges.clone());
			let serialized = serialize_header(&hdr).unwrap();
			let diff_bytes: u64 = ranges.iter().map(|r| r.length).sum();
			let parsed = parse_header(&serialized, serialized.len() as u64 + diff_bytes).unwrap();
			assert_eq!(parsed, hdr);

			// 2. Apply ranges in the byte model and assert byte-for-byte equality with target
			let mut rebuilt = if has_base { base_bytes.clone() } else { Vec::new() };
			rebuilt.resize(target_size as usize, 0);
			for r in &ranges {
				let s = r.logical_offset as usize;
				let e = (r.logical_offset + r.length) as usize;
				rebuilt[s..e].copy_from_slice(&target_bytes[s..e]);
			}
			assert_eq!(
				rebuilt, target_bytes,
				"differential mismatch on case {case_idx} (unit={unit}, base_size={base_size}, target_size={target_size}, has_base={has_base})"
			);
		}
	}
}
