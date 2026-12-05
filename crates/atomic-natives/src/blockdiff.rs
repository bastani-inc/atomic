//! Async N-API bindings for the vendored `blockdiff` crate (adapted from CognitionAI/blockdiff).
//!
//! Every function runs its filesystem I/O on a libuv worker thread via `AsyncTask` so the
//! JavaScript event loop is never stalled, and rejects with a JS `Error` whose `error.code`
//! property is set to the stable `BlockdiffError::code()` string.

use std::path::PathBuf;

use blockdiff::{
	ApplyOptions, BlockdiffError, CapabilityReport, CaptureEngine, CreateOptions, EngineRequest,
	ViewResult, apply_diff, compute_block_hashes, create_diff, format_view, parse_hex_offset,
	probe_capabilities, view_path,
};
use napi::bindgen_prelude::{AsyncTask, Buffer, Env, JsObjectValue, Task, ToNapiValue};
use napi_derive::napi;

macro_rules! define_blockdiff_task {
	($name:ident, $ret:ty) => {
		pub struct $name {
			work: Option<Box<dyn FnOnce() -> Result<$ret, BlockdiffError> + Send>>,
		}

		impl $name {
			fn new<F>(work: F) -> AsyncTask<Self>
			where
				F: FnOnce() -> Result<$ret, BlockdiffError> + Send + 'static,
			{
				AsyncTask::new(Self { work: Some(Box::new(work)) })
			}
		}

		impl Task for $name {
			type Output = Result<$ret, BlockdiffError>;
			type JsValue = $ret;

			fn compute(&mut self) -> napi::Result<Self::Output> {
				let work = self
					.work
					.take()
					.ok_or_else(|| napi::Error::from_reason("blockdiff task already consumed"))?;
				Ok(work())
			}

			fn resolve(&mut self, env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
				match output {
					Ok(value) => Ok(value),
					Err(error) => {
						let mut js_err = env.create_error(napi::Error::from_reason(error.to_string()))?;
						js_err.set_named_property("code", error.code())?;
						Err(napi::Error::from(js_err.into_unknown(&env)?))
					},
				}
			}
		}
	};
}

define_blockdiff_task!(BlockdiffProbeTask, BlockdiffCapabilities);
define_blockdiff_task!(BlockdiffCreateTask, BlockdiffCreateResult);
define_blockdiff_task!(BlockdiffApplyTask, BlockdiffApplyResult);
define_blockdiff_task!(BlockdiffViewTask, BlockdiffViewResult);
define_blockdiff_task!(BlockdiffBlockHashesTask, BlockdiffBlockHashesResult);

fn u64_to_i64(value: u64, label: &str) -> Result<i64, BlockdiffError> {
	i64::try_from(value).map_err(|_| {
		BlockdiffError::corrupt(format!("{label} ({value}) exceeds signed 64-bit integer range"))
	})
}

fn i64_to_u64(value: i64, label: &str) -> Result<u64, BlockdiffError> {
	u64::try_from(value).map_err(|_| {
		BlockdiffError::invalid_input(format!("{label} must be a non-negative integer, got {value}"))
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
	type Error = BlockdiffError;

	fn try_from(report: CapabilityReport) -> Result<Self, Self::Error> {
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
	/// When true, read back and SHA-256 hash the materialized target file after apply.
	pub verify: Option<bool>,
}

/// Result returned by [`blockdiff_apply`].
#[napi(object)]
pub struct BlockdiffApplyResult {
	pub target_size: i64,
	pub base_size: i64,
	pub range_count: u32,
	pub diff_data_bytes: i64,
	pub used_reflink: bool,
	/// Lowercase hex SHA-256 of the materialized target file when `verify` was true.
	pub target_sha256: Option<String>,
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
	/// Human-readable formatted view output, populated only when `includeFormatted` is true (default).
	pub formatted: Option<String>,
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
#[napi(js_name = "blockdiffProbe", ts_return_type = "Promise<BlockdiffCapabilities>")]
pub fn blockdiff_probe(directory: String) -> AsyncTask<BlockdiffProbeTask> {
	BlockdiffProbeTask::new(move || {
		let report = probe_capabilities(&PathBuf::from(directory))?;
		BlockdiffCapabilities::try_from(report)
	})
}

/// Creates a `.bdiff` file atomically on a worker thread.
#[napi(js_name = "blockdiffCreate", ts_return_type = "Promise<BlockdiffCreateResult>")]
pub fn blockdiff_create(options: BlockdiffCreateOptions) -> AsyncTask<BlockdiffCreateTask> {
	let bdiff_output = PathBuf::from(options.bdiff_output);
	let target_file = PathBuf::from(options.target_file);
	let base_file = options.base_file.map(PathBuf::from);
	let engine = options.engine.map(EngineRequest::from).unwrap_or(EngineRequest::Auto);
	let base_block_hashes = options.base_block_hashes.map(|b| b.to_vec());
	let base_size_raw = options.base_size;
	let verify = options.verify.unwrap_or(false);

	BlockdiffCreateTask::new(move || {
		let base_size = match base_size_raw {
			Some(v) => Some(i64_to_u64(v, "baseSize")?),
			None => None,
		};
		let res = create_diff(&CreateOptions {
			bdiff_output: &bdiff_output,
			target_file: &target_file,
			base_file: base_file.as_deref(),
			engine,
			base_block_hashes: base_block_hashes.as_deref(),
			base_size,
			verify,
		})?;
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
	})
}

/// Applies a `.bdiff` file atomically to create `options.targetFile` on a worker thread.
#[napi(js_name = "blockdiffApply", ts_return_type = "Promise<BlockdiffApplyResult>")]
pub fn blockdiff_apply(options: BlockdiffApplyOptions) -> AsyncTask<BlockdiffApplyTask> {
	let bdiff_input = PathBuf::from(options.bdiff_input);
	let target_file = PathBuf::from(options.target_file);
	let base_file = options.base_file.map(PathBuf::from);
	let expected_base_sha256 = options.expected_base_sha256;
	let allow_no_base = options.allow_no_base.unwrap_or(false);
	let verify = options.verify.unwrap_or(false);

	BlockdiffApplyTask::new(move || {
		let res = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff_input,
			target_file: &target_file,
			base_file: base_file.as_deref(),
			expected_base_sha256: expected_base_sha256.as_deref(),
			allow_no_base,
			verify,
		})?;
		Ok(BlockdiffApplyResult {
			target_size: u64_to_i64(res.target_size, "targetSize")?,
			base_size: u64_to_i64(res.base_size, "baseSize")?,
			range_count: crate::clamp_u32(res.range_count as u64),
			diff_data_bytes: u64_to_i64(res.diff_data_bytes, "diffDataBytes")?,
			used_reflink: res.used_reflink,
			target_sha256: res.target_sha256,
		})
	})
}

/// Inspects a `.bdiff` header and ranges, or a regular file's filesystem extents, on a worker thread.
/// Pass `includeFormatted = false` to omit the formatted text table when consuming JSON output.
#[napi(js_name = "blockdiffView", ts_return_type = "Promise<BlockdiffViewResult>")]
pub fn blockdiff_view(
	input_path: String,
	offset: Option<String>,
	include_formatted: Option<bool>,
) -> AsyncTask<BlockdiffViewTask> {
	let path = PathBuf::from(input_path);
	let format_text = include_formatted.unwrap_or(true);

	BlockdiffViewTask::new(move || {
		let filter = match offset {
			Some(raw) => Some(parse_hex_offset(&raw)?),
			None => None,
		};
		let view = view_path(&path)?;
		let formatted = if format_text { Some(format_view(&view, filter)) } else { None };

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
	})
}

/// Computes the file SHA-256 and concatenated 32-byte 4 KiB block hashes on a worker thread.
#[napi(js_name = "blockdiffBlockHashes", ts_return_type = "Promise<BlockdiffBlockHashesResult>")]
pub fn blockdiff_block_hashes(file_path: String) -> AsyncTask<BlockdiffBlockHashesTask> {
	let path = PathBuf::from(file_path);
	BlockdiffBlockHashesTask::new(move || {
		let res = compute_block_hashes(&path)?;
		Ok(BlockdiffBlockHashesResult {
			file_size: u64_to_i64(res.file_size, "fileSize")?,
			block_size: u64_to_i64(res.block_size, "blockSize")?,
			block_count: u64_to_i64(res.block_count, "blockCount")?,
			file_sha256: res.file_sha256,
			block_hashes: Buffer::from(res.block_hashes),
		})
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn error_codes_match_expected_constants() {
		assert_eq!(BlockdiffError::corrupt("bad magic").code(), "CORRUPT");
		assert_eq!(BlockdiffError::unsupported("ext4").code(), "UNSUPPORTED");
		assert_eq!(
			BlockdiffError::BaseSizeMismatch { expected: 4096, actual: 0 }.code(),
			"BASE_SIZE_MISMATCH"
		);
	}
}
