//! Async N-API bindings for the vendored `blockdiff` crate (adapted from CognitionAI/blockdiff).
//!
//! Every function runs its filesystem I/O on a blocking worker thread so the JavaScript event loop
//! is never stalled. Errors carry the stable `BlockdiffError::code()` string as `error.code`.

use std::path::PathBuf;

use blockdiff::{
	ApplyOptions, BlockdiffError, CapabilityReport, CaptureEngine, CreateOptions, EngineRequest,
	ViewResult, apply_diff, compute_block_hashes, create_diff, format_view, parse_hex_offset,
	probe_capabilities, view_path,
};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

fn to_napi_error(error: BlockdiffError) -> napi::Error {
	napi::Error::new(napi::Status::GenericFailure, format!("[{}] {error}", error.code()))
}

fn join_error(error: napi::tokio::task::JoinError) -> napi::Error {
	napi::Error::new(napi::Status::GenericFailure, format!("[IO] blockdiff worker failed: {error}"))
}

fn u64_to_i64(value: u64, label: &str) -> napi::Result<i64> {
	i64::try_from(value).map_err(|_| {
		napi::Error::new(
			napi::Status::GenericFailure,
			format!("[CORRUPT] {label} ({value}) exceeds signed 64-bit integer range"),
		)
	})
}

fn i64_to_u64(value: i64, label: &str) -> napi::Result<u64> {
	u64::try_from(value).map_err(|_| {
		napi::Error::new(
			napi::Status::InvalidArg,
			format!("[INVALID_INPUT] {label} must be a non-negative integer, got {value}"),
		)
	})
}

/// Active blockdiff engine tier that ran or is recommended for a directory.
#[napi(string_enum)]
pub enum BlockdiffActiveEngine {
	#[napi(value = "metadata-only")]
	MetadataOnly,
	#[napi(value = "clone-base")]
	CloneBase,
	#[napi(value = "content")]
	Content,
}

impl From<CaptureEngine> for BlockdiffActiveEngine {
	fn from(engine: CaptureEngine) -> Self {
		match engine {
			CaptureEngine::MetadataOnly => Self::MetadataOnly,
			CaptureEngine::CloneBase => Self::CloneBase,
			CaptureEngine::Content => Self::Content,
		}
	}
}

/// Requested blockdiff engine selection mode.
#[napi(string_enum)]
pub enum BlockdiffEngine {
	#[napi(value = "auto")]
	Auto,
	#[napi(value = "metadata-only")]
	MetadataOnly,
	#[napi(value = "clone-base")]
	CloneBase,
	#[napi(value = "content")]
	Content,
}

impl From<BlockdiffEngine> for EngineRequest {
	fn from(engine: BlockdiffEngine) -> Self {
		match engine {
			BlockdiffEngine::Auto => Self::Auto,
			BlockdiffEngine::MetadataOnly => Self::MetadataOnly,
			BlockdiffEngine::CloneBase => Self::CloneBase,
			BlockdiffEngine::Content => Self::Content,
		}
	}
}

/// Probed filesystem capabilities for blockdiff on a directory.
#[napi(object)]
pub struct BlockdiffCapabilities {
	pub platform: String,
	pub fs_type: String,
	pub block_map: bool,
	pub whole_file_clone: bool,
	pub range_clone: bool,
	pub block_size: i64,
	pub cluster_size: i64,
	pub recommended_engine: BlockdiffActiveEngine,
	pub reason: Option<String>,
}

impl TryFrom<CapabilityReport> for BlockdiffCapabilities {
	type Error = napi::Error;

	fn try_from(report: CapabilityReport) -> napi::Result<Self> {
		Ok(Self {
			platform: report.platform,
			fs_type: report.fs_type,
			block_map: report.block_map,
			whole_file_clone: report.whole_file_clone,
			range_clone: report.range_clone,
			block_size: u64_to_i64(report.block_size, "block_size")?,
			cluster_size: u64_to_i64(report.cluster_size, "cluster_size")?,
			recommended_engine: report.recommended_engine.into(),
			reason: report.reason,
		})
	}
}

/// Input options for [`blockdiff_create`].
#[napi(object)]
pub struct BlockdiffCreateOptions {
	/// Output path for the `.bdiff` file (written via temp file and atomic rename).
	pub bdiff_output: String,
	/// Path to the target file to snapshot or compactify.
	pub target_file: String,
	/// Optional path to the base file to diff against.
	pub base_file: Option<String>,
	/// Engine selection mode (default: `"auto"`).
	pub engine: Option<BlockdiffEngine>,
	/// Optional concatenated 32-byte SHA-256 digests of the base file's 4 KiB blocks.
	pub base_block_hashes: Option<Buffer>,
	/// Base file size in bytes when `baseBlockHashes` is supplied without `baseFile`.
	pub base_size: Option<i64>,
	/// When true, read back and SHA-256 hash the generated `.bdiff` to confirm readability.
	pub verify: Option<bool>,
}

/// Result returned by [`blockdiff_create`].
#[napi(object)]
pub struct BlockdiffCreateResult {
	pub engine: BlockdiffActiveEngine,
	pub target_size: i64,
	pub base_size: i64,
	pub range_count: u32,
	pub diff_data_bytes: i64,
	pub bdiff_file_bytes: i64,
	pub shared_extents_found: bool,
	/// Present when `engine: "auto"` fell back from a faster engine, explaining why.
	pub fallback_reason: Option<String>,
	/// Lowercase hex SHA-256 of the written `.bdiff` when `verify` was true.
	pub bdiff_sha256: Option<String>,
}

/// Input options for [`blockdiff_apply`].
#[napi(object)]
pub struct BlockdiffApplyOptions {
	/// Path to the `.bdiff` file to apply.
	pub bdiff_input: String,
	/// Output path to materialize (written via temp file and atomic rename).
	pub target_file: String,
	/// Optional path to the base file.
	pub base_file: Option<String>,
	/// Optional expected lowercase hex SHA-256 of the base file, checked before apply.
	pub expected_base_sha256: Option<String>,
	/// Explicitly apply without a base even when `header.baseSize > 0` (only for self-contained
	/// compact `.bdiff` files created with no base, such as upstream `blockdiff create <out> <target>`).
	pub allow_no_base: Option<bool>,
}

/// Result returned by [`blockdiff_apply`].
#[napi(object)]
pub struct BlockdiffApplyResult {
	pub target_size: i64,
	pub base_size: i64,
	pub range_count: u32,
	pub diff_data_bytes: i64,
	pub used_reflink: bool,
}

/// One byte range inside a `.bdiff` file.
#[napi(object)]
pub struct BlockdiffRangeInfo {
	pub logical_offset: i64,
	pub length: i64,
}

/// One filesystem extent returned when viewing a non-`.bdiff` file.
#[napi(object)]
pub struct BlockdiffExtentInfo {
	pub logical_offset: i64,
	pub physical_offset: i64,
	pub length: i64,
	pub shared: bool,
	pub flags: String,
}

/// Structured result of [`blockdiff_view`].
#[napi(object)]
pub struct BlockdiffViewResult {
	/// `"bdiff"` when inspecting a `.bdiff` file, or `"extents"` for a regular file's extent map.
	pub kind: String,
	pub file: String,
	pub target_size: Option<i64>,
	pub base_size: Option<i64>,
	pub total_bytes: i64,
	pub count: u32,
	pub ranges: Option<Vec<BlockdiffRangeInfo>>,
	pub extents: Option<Vec<BlockdiffExtentInfo>>,
	/// Upstream-compatible formatted human-readable output.
	pub formatted: String,
}

/// Result of [`blockdiff_block_hashes`].
#[napi(object)]
pub struct BlockdiffBlockHashesResult {
	pub file_size: i64,
	pub block_size: i64,
	pub block_count: i64,
	pub file_sha256: String,
	/// Concatenated 32-byte SHA-256 digests, one per 4 KiB block.
	pub block_hashes: Buffer,
}

/// Probes the filesystem containing `directory` and returns available blockdiff primitives and
/// the recommended capture engine tier, on a worker thread.
#[napi(js_name = "blockdiffProbe")]
pub async fn blockdiff_probe(directory: String) -> napi::Result<BlockdiffCapabilities> {
	let report =
		napi::tokio::task::spawn_blocking(move || probe_capabilities(&PathBuf::from(directory)))
			.await
			.map_err(join_error)?
			.map_err(to_napi_error)?;
	BlockdiffCapabilities::try_from(report)
}

/// Creates a `.bdiff` file atomically on a worker thread.
#[napi(js_name = "blockdiffCreate")]
pub async fn blockdiff_create(
	options: BlockdiffCreateOptions,
) -> napi::Result<BlockdiffCreateResult> {
	let base_size = match options.base_size {
		Some(v) => Some(i64_to_u64(v, "baseSize")?),
		None => None,
	};
	let bdiff_output = PathBuf::from(options.bdiff_output);
	let target_file = PathBuf::from(options.target_file);
	let base_file = options.base_file.map(PathBuf::from);
	let engine = options.engine.map(EngineRequest::from).unwrap_or(EngineRequest::Auto);
	let base_block_hashes = options.base_block_hashes.map(|b| b.to_vec());
	let verify = options.verify.unwrap_or(false);

	let res = napi::tokio::task::spawn_blocking(move || {
		create_diff(&CreateOptions {
			bdiff_output: &bdiff_output,
			target_file: &target_file,
			base_file: base_file.as_deref(),
			engine,
			base_block_hashes: base_block_hashes.as_deref(),
			base_size,
			verify,
		})
	})
	.await
	.map_err(join_error)?
	.map_err(to_napi_error)?;

	Ok(BlockdiffCreateResult {
		engine: res.engine.into(),
		target_size: u64_to_i64(res.target_size, "targetSize")?,
		base_size: u64_to_i64(res.base_size, "baseSize")?,
		range_count: crate::clamp_u32(res.range_count as u64),
		diff_data_bytes: u64_to_i64(res.diff_data_bytes, "diffDataBytes")?,
		bdiff_file_bytes: u64_to_i64(res.bdiff_file_bytes, "bdiffFileBytes")?,
		shared_extents_found: res.shared_extents_found,
		fallback_reason: res.fallback_reason,
		bdiff_sha256: res.bdiff_sha256,
	})
}

/// Applies a `.bdiff` file atomically to create `options.targetFile` on a worker thread.
#[napi(js_name = "blockdiffApply")]
pub async fn blockdiff_apply(options: BlockdiffApplyOptions) -> napi::Result<BlockdiffApplyResult> {
	let bdiff_input = PathBuf::from(options.bdiff_input);
	let target_file = PathBuf::from(options.target_file);
	let base_file = options.base_file.map(PathBuf::from);
	let expected_base_sha256 = options.expected_base_sha256;
	let allow_no_base = options.allow_no_base.unwrap_or(false);

	let res = napi::tokio::task::spawn_blocking(move || {
		apply_diff(&ApplyOptions {
			bdiff_input: &bdiff_input,
			target_file: &target_file,
			base_file: base_file.as_deref(),
			expected_base_sha256: expected_base_sha256.as_deref(),
			allow_no_base,
		})
	})
	.await
	.map_err(join_error)?
	.map_err(to_napi_error)?;

	Ok(BlockdiffApplyResult {
		target_size: u64_to_i64(res.target_size, "targetSize")?,
		base_size: u64_to_i64(res.base_size, "baseSize")?,
		range_count: crate::clamp_u32(res.range_count as u64),
		diff_data_bytes: u64_to_i64(res.diff_data_bytes, "diffDataBytes")?,
		used_reflink: res.used_reflink,
	})
}

/// Inspects a `.bdiff` header and ranges, or a regular file's filesystem extents, on a worker thread.
#[napi(js_name = "blockdiffView")]
pub async fn blockdiff_view(
	input_path: String,
	offset: Option<String>,
) -> napi::Result<BlockdiffViewResult> {
	let filter = match offset {
		Some(raw) => Some(parse_hex_offset(&raw).map_err(to_napi_error)?),
		None => None,
	};
	let path = PathBuf::from(input_path);

	let view = napi::tokio::task::spawn_blocking(move || view_path(&path))
		.await
		.map_err(join_error)?
		.map_err(to_napi_error)?;
	let formatted = format_view(&view, filter);

	match view {
		ViewResult::BDiff { file, target_size, base_size, total_diff_bytes, ranges, .. } => {
			let count = crate::clamp_u32(ranges.len() as u64);
			let mut js_ranges = Vec::with_capacity(ranges.len());
			for range in ranges {
				js_ranges.push(BlockdiffRangeInfo {
					logical_offset: u64_to_i64(range.logical_offset, "logicalOffset")?,
					length: u64_to_i64(range.length, "length")?,
				});
			}
			Ok(BlockdiffViewResult {
				kind: "bdiff".to_string(),
				file,
				target_size: Some(u64_to_i64(target_size, "targetSize")?),
				base_size: Some(u64_to_i64(base_size, "baseSize")?),
				total_bytes: u64_to_i64(total_diff_bytes, "totalBytes")?,
				count,
				ranges: Some(js_ranges),
				extents: None,
				formatted,
			})
		},
		ViewResult::Extents { file, total_bytes, extents } => {
			let count = crate::clamp_u32(extents.len() as u64);
			let mut js_extents = Vec::with_capacity(extents.len());
			for extent in extents {
				js_extents.push(BlockdiffExtentInfo {
					logical_offset: u64_to_i64(extent.logical_offset, "logicalOffset")?,
					physical_offset: u64_to_i64(extent.physical_offset, "physicalOffset")?,
					length: u64_to_i64(extent.length, "length")?,
					shared: extent.shared,
					flags: extent.flags,
				});
			}
			Ok(BlockdiffViewResult {
				kind: "extents".to_string(),
				file,
				target_size: None,
				base_size: None,
				total_bytes: u64_to_i64(total_bytes, "totalBytes")?,
				count,
				ranges: None,
				extents: Some(js_extents),
				formatted,
			})
		},
	}
}

/// Computes the file SHA-256 and concatenated 32-byte 4 KiB block hashes on a worker thread.
#[napi(js_name = "blockdiffBlockHashes")]
pub async fn blockdiff_block_hashes(file_path: String) -> napi::Result<BlockdiffBlockHashesResult> {
	let path = PathBuf::from(file_path);
	let res = napi::tokio::task::spawn_blocking(move || compute_block_hashes(&path))
		.await
		.map_err(join_error)?
		.map_err(to_napi_error)?;

	Ok(BlockdiffBlockHashesResult {
		file_size: u64_to_i64(res.file_size, "fileSize")?,
		block_size: u64_to_i64(res.block_size, "blockSize")?,
		block_count: u64_to_i64(res.block_count, "blockCount")?,
		file_sha256: res.file_sha256,
		block_hashes: Buffer::from(res.block_hashes),
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn error_conversion_preserves_stable_code() {
		let err = to_napi_error(BlockdiffError::corrupt("bad magic"));
		assert!(err.reason.starts_with("[CORRUPT] "));
		assert!(err.reason.contains("bad magic"));
	}
}
