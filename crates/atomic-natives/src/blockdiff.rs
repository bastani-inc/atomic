//! Async N-API bindings for the vendored `blockdiff` crate (derived from CognitionAI/blockdiff).
//!
//! Every function runs its filesystem I/O on Tokio's blocking thread pool (`spawn_blocking`) via
//! `Env::spawn_future_with_callback` so long VM-image operations neither stall the JS event loop
//! nor starve libuv's default 4-thread pool used by Node's `fs`, `dns`, and `zlib`. Rejections
//! construct a JS `Error` whose `error.code` property carries the stable `BlockdiffError::code()`.

#[cfg(unix)]
use std::collections::HashSet;
use std::path::PathBuf;
#[cfg(unix)]
use std::sync::{LazyLock, Mutex};

use blockdiff::{
	ApplyOptions, BlockdiffError, CapabilityReport, CaptureEngine, CreateOptions, EngineRequest,
	RangeBudget, ViewResult, apply_diff, clone_file, compute_block_hashes, create_diff_with_handles,
	dup_target_fd, format_view, measure_diff, measure_diff_from_files, parse_hex_offset,
	probe_capabilities,
	segment_hash::{hash_file_segments, verify_segment_hashes},
	view_path,
};
use napi::bindgen_prelude::{Buffer, Env, JsObjectValue, PromiseRaw, ToNapiValue};
use napi_derive::napi;

fn spawn_blockdiff<'env, T, F>(env: &'env Env, work: F) -> napi::Result<PromiseRaw<'env, T>>
where
	T: ToNapiValue + Send + 'static,
	F: FnOnce() -> Result<T, BlockdiffError> + Send + 'static,
{
	env.spawn_future_with_callback(
		async move {
			napi::tokio::task::spawn_blocking(work)
				.await
				.map_err(|err| napi::Error::from_reason(format!("blockdiff worker failed: {err}")))
		},
		|env, outcome| match outcome {
			Ok(value) => Ok(value),
			Err(error) => {
				let mut js_err = env.create_error(napi::Error::from_reason(error.to_string()))?;
				js_err.set_named_property("code", error.code())?;
				Err(napi::Error::from(js_err.into_unknown(env)?))
			},
		},
	)
}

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
	/// Output path for the `.bdiff` file (written via temp file and atomic rename). On Linux and macOS, its folder
	/// and every folder above it must be owned by you or root and changeable by no other account unless sticky (as
	/// `/tmp` is); otherwise the call fails with `UNSAFE_OUTPUT_FOLDER`.
	pub bdiff_output: String,
	/// Path to the target file to snapshot or compactify. Omit when passing `targetFd`.
	pub target_file: Option<String>,
	/// Already-open read-only OS file descriptor (Unix) or `HANDLE` (Windows) for the target file.
	/// Diffs directly from a duplicated handle without reopening any path (required when a privileged
	/// mount helper hands over a root-only clone via `SCM_RIGHTS` or `DuplicateHandle`), with positioned
	/// reads only, so another holder moving the shared file offset doesn't change what is read.
	pub target_fd: Option<i64>,
	/// Optional path to the base file to diff against. When `baseFd` is also supplied, this is used
	/// as the diagnostic label only and is never reopened.
	pub base_file: Option<String>,
	/// Already-open read-only OS file descriptor (Unix) or `HANDLE` (Windows) for the base file.
	/// Diffs directly from a duplicated handle without reopening any path.
	pub base_fd: Option<i64>,
	/// Engine selection mode (default: `"auto"`).
	pub engine: Option<BlockdiffEngine>,
	/// Optional concatenated 32-byte SHA-256 digests of the base file's 4 KiB blocks.
	pub base_block_hashes: Option<Buffer>,
	/// Base file size in bytes when `baseBlockHashes` is supplied without `baseFile`.
	pub base_size: Option<i64>,
	/// When true, read back and SHA-256 hash the generated `.bdiff` before publishing it.
	pub verify: Option<bool>,
	/// When set, a target larger than this many bytes is refused with code `TARGET_TOO_LARGE` before any of it is read.
	pub max_target_bytes: Option<i64>,
	/// When set and the record of the diff's ranges (a piece per bucket a range crosses, a record per bucket touched)
	/// would pass it, neighbouring ranges within one bucket are merged across the smallest gaps first, the gaps' bytes
	/// copied from the target, which equal the base's there. A hole in a merged gap is stored as zeros. The file stays
	/// plain `BDIFFv1`.
	pub range_budget: Option<BlockdiffRangeBudget>,
}

/// What the record of a diff's ranges may take (see [`BlockdiffCreateOptions::range_budget`]).
#[napi(object)]
pub struct BlockdiffRangeBudget {
	/// The size of the buckets the record splits ranges into.
	pub bucket_size: i64,
	/// What each piece of a range within one bucket takes in the record.
	pub piece_bytes: i64,
	/// What each bucket the ranges touch takes in the record.
	pub bucket_record_bytes: i64,
	/// The most the record may take.
	pub max_record_bytes: i64,
	/// The most bytes the `.bdiff` may take, its header included, once the gaps it merges are counted.
	pub max_diff_bytes: Option<i64>,
}

/// Input options for [`blockdiff_measure`].
#[napi(object)]
pub struct BlockdiffMeasureOptions {
	/// Path to the target file. Omit when passing `targetFd`.
	pub target_file: Option<String>,
	/// Already-open read-only OS file descriptor for the target file, read through a duplicate and never reopened.
	pub target_fd: Option<i64>,
	/// Path to the base file to measure against, on the target's device. Optional when `baseFd` is supplied.
	pub base_file: Option<String>,
	/// Already-open read-only OS file descriptor for the base file, read through a duplicate and never reopened.
	pub base_fd: Option<i64>,
}

/// Result returned by [`blockdiff_measure`].
#[napi(object)]
pub struct BlockdiffMeasureResult {
	pub target_size: i64,
	pub base_size: i64,
	/// How many ranges the `.bdiff` would carry.
	pub range_count: u32,
	/// How many bytes of the target those ranges hold.
	pub diff_data_bytes: i64,
	/// True when the target shares data with the base at the same offset.
	pub shared_extents_found: bool,
	/// True when `baseFd` was duplicated and used directly without opening a base pathname.
	pub used_base_fd: Option<bool>,
}

/// Input options for [`mount_helper_request`].
#[napi(object)]
pub struct MountHelperRequestOptions {
	/// Unix domain socket path on Linux/macOS or named pipe path (`\\.\pipe\...`) on Windows.
	pub socket_path: String,
	/// Single-line JSON request payload (at most 4096 UTF-8 bytes).
	pub request_json: String,
	/// Timeout in milliseconds (default: 60000). On Windows it covers connect, write, and read;
	/// on Unix it applies to individual reads and writes.
	pub timeout_ms: Option<u32>,
}

/// Response returned by [`mount_helper_request`].
#[napi(object)]
pub struct MountHelperResponse {
	/// Single-line JSON response returned by the privileged mount helper.
	pub response_json: String,
	/// Optional read-only file descriptor received via Unix `SCM_RIGHTS`. Release it only with `closeNativeFd`.
	pub fd: Option<i64>,
	/// Every descriptor received with the answer, in the order the helper sent them (`fd` is the first). Release
	/// each only with `closeNativeFd`.
	pub fds: Vec<i64>,
	/// True when the answer carried more than four descriptors, or more than fit: every one was closed, so `fd` and
	/// `fds` are empty, and only the answer's text is left, for the caller to give back what it names and refuse.
	pub descriptors_refused: bool,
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
	/// True when `baseFd` was duplicated and used directly without opening a base pathname.
	pub used_base_fd: Option<bool>,
}

/// Input options for [`blockdiff_apply`].
#[napi(object)]
pub struct BlockdiffApplyOptions {
	/// Path to the `.bdiff` file to apply.
	pub bdiff_input: String,
	/// Output path to materialize (written via a temp file in the same folder, which on macOS APFS starts as a clone
	/// of the base, and an atomic rename). On Linux and macOS, its folder and every folder above it must be owned by
	/// you or root and changeable by no other account unless sticky (as `/tmp` is); otherwise the call fails with
	/// `UNSAFE_OUTPUT_FOLDER`.
	pub target_file: String,
	/// Optional path to the base file.
	pub base_file: Option<String>,
	/// Optional expected lowercase hex SHA-256 of the base file, checked before apply.
	pub expected_base_sha256: Option<String>,
	/// Explicitly apply without a base even when `header.baseSize == header.targetSize`.
	/// Only valid for self-contained compact `.bdiff` files created without `--base` (such as
	/// upstream `blockdiff create <out> <target>`); passing this on a delta diff produces zeros
	/// for unchanged blocks.
	pub allow_no_base: Option<bool>,
	/// When true, read back and SHA-256 hash the materialized target file before publishing it.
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
/// the recommended capture engine tier, on a Tokio blocking thread.
#[napi(js_name = "blockdiffProbe")]
pub fn blockdiff_probe<'env>(
	env: &'env Env,
	directory: String,
) -> napi::Result<PromiseRaw<'env, BlockdiffCapabilities>> {
	spawn_blockdiff(env, move || {
		let report = probe_capabilities(&PathBuf::from(directory))?;
		BlockdiffCapabilities::try_from(report)
	})
}

/// Clones `source` into the new file `destination` on the same volume by sharing its whole clusters and copying only
/// the bytes of a last partial cluster (ReFS and Dev Drive block cloning on Windows), on a Tokio blocking thread.
/// Resolves `false` and leaves nothing when the volume can't share blocks (NTFS) or its file system refuses the clone.
/// Rejects with code `IN_USE` while another handle has `source` open for writing, with `IO` when `destination` exists
/// (it is left as it was) or the clone fails (a partial `destination` it created is removed), and with `UNSUPPORTED` on
/// other operating systems.
#[napi(js_name = "blockdiffCloneFile")]
pub fn blockdiff_clone_file<'env>(
	env: &'env Env,
	source: String,
	destination: String,
) -> napi::Result<PromiseRaw<'env, bool>> {
	spawn_blockdiff(env, move || clone_file(&PathBuf::from(source), &PathBuf::from(destination)))
}

/// Creates a `.bdiff` file atomically on a Tokio blocking thread.
#[napi(js_name = "blockdiffCreate")]
pub fn blockdiff_create<'env>(
	env: &'env Env,
	options: BlockdiffCreateOptions,
) -> napi::Result<PromiseRaw<'env, BlockdiffCreateResult>> {
	let bdiff_output = PathBuf::from(options.bdiff_output);
	let target_file_opt = options.target_file.map(PathBuf::from);
	let target_fd_opt = options.target_fd;
	let base_file = options.base_file.map(PathBuf::from);
	let base_fd_opt = options.base_fd;
	let engine = options.engine.map(EngineRequest::from).unwrap_or(EngineRequest::Auto);
	let base_block_hashes = options.base_block_hashes.map(|b| b.to_vec());
	let base_size_raw = options.base_size;
	let max_target_bytes_raw = options.max_target_bytes;
	let range_budget_raw = options.range_budget;
	let verify = options.verify.unwrap_or(false);

	// Duplicate `targetFd` and `baseFd` synchronously on the calling thread so the Tokio worker owns
	// independent descriptors even if the caller releases or closes its handles concurrently.
	let duped_target = target_fd_opt.map(|fd| (fd, dup_target_fd(fd)));
	let duped_base = base_fd_opt.map(|fd| (fd, dup_target_fd(fd)));

	spawn_blockdiff(env, move || {
		if duped_base.is_some() && base_block_hashes.is_some() {
			return Err(BlockdiffError::invalid_input(
				"baseFd cannot be combined with baseBlockHashes",
			));
		}
		let base_size = match base_size_raw {
			Some(v) => Some(i64_to_u64(v, "baseSize")?),
			None => None,
		};
		let range_budget = match range_budget_raw {
			Some(budget) => Some(RangeBudget {
				bucket_size: i64_to_u64(budget.bucket_size, "rangeBudget.bucketSize")?,
				piece_bytes: i64_to_u64(budget.piece_bytes, "rangeBudget.pieceBytes")?,
				bucket_record_bytes: i64_to_u64(
					budget.bucket_record_bytes,
					"rangeBudget.bucketRecordBytes",
				)?,
				max_record_bytes: i64_to_u64(budget.max_record_bytes, "rangeBudget.maxRecordBytes")?,
				max_diff_bytes: match budget.max_diff_bytes {
					Some(v) => Some(i64_to_u64(v, "rangeBudget.maxDiffBytes")?),
					None => None,
				},
			}),
			None => None,
		};
		let max_target_bytes = match max_target_bytes_raw {
			Some(v) => Some(i64_to_u64(v, "maxTargetBytes")?),
			None => None,
		};
		let mut target_pair = match duped_target {
			Some((fd, file_res)) => {
				let file = file_res?;
				let label =
					target_file_opt.clone().unwrap_or_else(|| PathBuf::from(format!("<fd:{fd}>")));
				Some((file, label))
			},
			None => None,
		};
		let target_path = if let Some((_, ref label)) = target_pair {
			label.clone()
		} else {
			target_file_opt.ok_or_else(|| {
				BlockdiffError::invalid_input("either targetFile or targetFd is required")
			})?
		};
		let mut base_pair = match duped_base {
			Some((fd, file_res)) => {
				let file = file_res?;
				let label = base_file.clone().unwrap_or_else(|| PathBuf::from(format!("<fd:{fd}>")));
				Some((file, label))
			},
			None => None,
		};
		let has_base_fd = base_pair.is_some();
		let target_arg = target_pair.as_mut().map(|(f, l)| (f, l.as_path()));
		let base_arg = base_pair.as_mut().map(|(f, l)| (f, l.as_path()));
		let res = create_diff_with_handles(
			target_arg,
			base_arg,
			&CreateOptions {
				bdiff_output: &bdiff_output,
				target_file: &target_path,
				base_file: if has_base_fd { None } else { base_file.as_deref() },
				engine,
				base_block_hashes: base_block_hashes.as_deref(),
				base_size,
				verify,
				max_target_bytes,
				range_budget,
			},
		)?;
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
			used_base_fd: if has_base_fd { Some(true) } else { None },
		})
	})
}

/// Measures the `.bdiff` the metadata-only engine would write for the target against `baseFile`, from the two files'
/// extent maps alone, on a Tokio blocking thread: no `.bdiff` is written and neither file's bytes are read. Reading a
/// map flushes that file's written data first. On Linux the first measure on a device probes it with a scratch reflink
/// copy in the target's or the base's folder; on macOS a measure runs no probe and rejects with `UNSUPPORTED` until a
/// probe of that volume has run in this process (a `blockdiffCreate` on it, or `blockdiffProbe`). Linux XFS
/// (`reflink=1`) and btrfs, and APFS on macOS; elsewhere, or across devices, it rejects with code `UNSUPPORTED`.
#[napi(js_name = "blockdiffMeasure")]
pub fn blockdiff_measure<'env>(
	env: &'env Env,
	options: BlockdiffMeasureOptions,
) -> napi::Result<PromiseRaw<'env, BlockdiffMeasureResult>> {
	let target_file_opt = options.target_file.map(PathBuf::from);
	let base_file_opt = options.base_file.map(PathBuf::from);
	// Duplicate `targetFd` and `baseFd` on the calling thread, as `blockdiffCreate` does.
	let duped_target = options.target_fd.map(|fd| (fd, dup_target_fd(fd)));
	let duped_base = options.base_fd.map(|fd| (fd, dup_target_fd(fd)));
	spawn_blockdiff(env, move || {
		let (mut target_file, target_label, is_fd_only) = match duped_target {
			Some((fd, file_res)) => {
				let file = file_res?;
				let label = target_file_opt.unwrap_or_else(|| PathBuf::from(format!("<fd:{fd}>")));
				(file, label, true)
			},
			None => {
				let path = target_file_opt.ok_or_else(|| {
					BlockdiffError::invalid_input("either targetFile or targetFd is required")
				})?;
				// Opened without waiting (a FIFO or device at the path would block a plain open); the measure then refuses
				// anything but a regular file.
				let mut open_options = std::fs::OpenOptions::new();
				open_options.read(true);
				#[cfg(unix)]
				std::os::unix::fs::OpenOptionsExt::custom_flags(&mut open_options, libc::O_NONBLOCK);
				let file = open_options.open(&path).map_err(|err| {
					BlockdiffError::io(format!("Failed to open target file '{}'", path.display()), err)
				})?;
				(file, path, false)
			},
		};
		let has_base_fd = duped_base.is_some();
		let res = match duped_base {
			Some((fd, file_res)) => {
				let mut base_file = file_res?;
				let base_label = base_file_opt.unwrap_or_else(|| PathBuf::from(format!("<fd:{fd}>")));
				measure_diff_from_files(
					&mut target_file,
					&target_label,
					is_fd_only,
					&mut base_file,
					&base_label,
				)?
			},
			None => {
				let base_file = base_file_opt.ok_or_else(|| {
					BlockdiffError::invalid_input("either baseFile or baseFd is required")
				})?;
				measure_diff(&mut target_file, &target_label, is_fd_only, &base_file)?
			},
		};
		Ok(BlockdiffMeasureResult {
			target_size: u64_to_i64(res.target_size, "targetSize")?,
			base_size: u64_to_i64(res.base_size, "baseSize")?,
			range_count: crate::clamp_u32(res.range_count as u64),
			diff_data_bytes: u64_to_i64(res.diff_data_bytes, "diffDataBytes")?,
			shared_extents_found: res.shared_extents_found,
			used_base_fd: if has_base_fd { Some(true) } else { None },
		})
	})
}

/// Applies a `.bdiff` file atomically to create `options.targetFile` on a Tokio blocking thread.
#[napi(js_name = "blockdiffApply")]
pub fn blockdiff_apply<'env>(
	env: &'env Env,
	options: BlockdiffApplyOptions,
) -> napi::Result<PromiseRaw<'env, BlockdiffApplyResult>> {
	let bdiff_input = PathBuf::from(options.bdiff_input);
	let target_file = PathBuf::from(options.target_file);
	let base_file = options.base_file.map(PathBuf::from);
	let expected_base_sha256 = options.expected_base_sha256;
	let allow_no_base = options.allow_no_base.unwrap_or(false);
	let verify = options.verify.unwrap_or(false);

	spawn_blockdiff(env, move || {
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

/// Inspects a `.bdiff` header and ranges, or a regular file's filesystem extents, on a Tokio blocking thread.
/// Pass `includeFormatted = false` to omit the formatted text table when consuming JSON output.
#[napi(js_name = "blockdiffView")]
pub fn blockdiff_view<'env>(
	env: &'env Env,
	input_path: String,
	offset: Option<String>,
	include_formatted: Option<bool>,
) -> napi::Result<PromiseRaw<'env, BlockdiffViewResult>> {
	let path = PathBuf::from(input_path);
	let format_text = include_formatted.unwrap_or(true);

	spawn_blockdiff(env, move || {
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

/// Computes the file SHA-256 and concatenated 32-byte 4 KiB block hashes on a Tokio blocking thread.
#[napi(js_name = "blockdiffBlockHashes")]
pub fn blockdiff_block_hashes<'env>(
	env: &'env Env,
	file_path: String,
) -> napi::Result<PromiseRaw<'env, BlockdiffBlockHashesResult>> {
	let path = PathBuf::from(file_path);
	spawn_blockdiff(env, move || {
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

/// SHA-256 of a file and its state at every segment boundary inside it (see [`blockdiff_hash_segments`]).
#[napi(object)]
pub struct BlockdiffSegmentHashesResult {
	pub size: i64,
	pub sha256: String,
	/// The SHA-256 state after each whole segment before the file's end, as 64 lowercase hex characters.
	pub segment_states: Vec<String>,
}

/// What [`blockdiff_verify_segment_hashes`] found.
#[napi(object)]
pub struct BlockdiffSegmentCheckResult {
	pub size: i64,
	/// True only when SHA-256 of every byte of the file equals the expected digest.
	pub matches: bool,
}

fn segment_bytes_u64(segment_bytes: i64) -> Result<u64, BlockdiffError> {
	u64::try_from(segment_bytes).map_err(|_| {
		BlockdiffError::invalid_input(format!("segment size {segment_bytes} is negative"))
	})
}

/// Hashes a file in one pass on a Tokio blocking thread, returning its SHA-256 and the SHA-256 state at every
/// `segmentBytes` boundary inside it, so [`blockdiff_verify_segment_hashes`] can later check it on several threads.
#[napi(js_name = "blockdiffHashSegments")]
pub fn blockdiff_hash_segments<'env>(
	env: &'env Env,
	file_path: String,
	segment_bytes: i64,
) -> napi::Result<PromiseRaw<'env, BlockdiffSegmentHashesResult>> {
	let path = PathBuf::from(file_path);
	spawn_blockdiff(env, move || {
		let res = hash_file_segments(&path, segment_bytes_u64(segment_bytes)?)?;
		Ok(BlockdiffSegmentHashesResult {
			size: u64_to_i64(res.size, "size")?,
			sha256: res.sha256,
			segment_states: res.segment_states,
		})
	})
}

/// Checks that SHA-256 of every byte of a file equals `expectedSha256`, hashing its `segmentBytes` segments on up
/// to `maxThreads` threads (at most 16, one 1 MiB buffer each) from the states [`blockdiff_hash_segments`] wrote
/// down. The first segment starts from SHA-256's initial state and the last is padded with the file's true length,
/// so a wrong, missing, extra or reordered state is a mismatch, never a pass.
#[napi(js_name = "blockdiffVerifySegmentHashes")]
pub fn blockdiff_verify_segment_hashes<'env>(
	env: &'env Env,
	file_path: String,
	expected_sha256: String,
	segment_bytes: i64,
	segment_states: Vec<String>,
	max_threads: u32,
) -> napi::Result<PromiseRaw<'env, BlockdiffSegmentCheckResult>> {
	let path = PathBuf::from(file_path);
	spawn_blockdiff(env, move || {
		let res = verify_segment_hashes(
			&path,
			&expected_sha256,
			segment_bytes_u64(segment_bytes)?,
			&segment_states,
			usize::try_from(max_threads).unwrap_or(usize::MAX),
		)?;
		Ok(BlockdiffSegmentCheckResult { size: u64_to_i64(res.size, "size")?, matches: res.matches })
	})
}

const MAX_HELPER_REQUEST_BYTES: usize = 4096;
const MAX_HELPER_RESPONSE_BYTES: usize = 64 * 1024;

#[cfg(unix)]
static MOUNT_HELPER_FDS: LazyLock<Mutex<HashSet<i64>>> = LazyLock::new(Mutex::default);

#[cfg(unix)]
fn send_mount_helper_request_sync(
	socket_path: &str,
	request_json: &str,
	timeout_ms: u32,
) -> Result<MountHelperResponse, BlockdiffError> {
	use std::io::Write;
	use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd, RawFd};
	use std::os::unix::net::UnixStream;
	use std::time::Duration;

	let mut payload = request_json.as_bytes().to_vec();
	if !payload.ends_with(b"\n") {
		payload.push(b'\n');
	}
	if payload.len() > MAX_HELPER_REQUEST_BYTES {
		return Err(BlockdiffError::invalid_input(format!(
			"mount helper request exceeds {MAX_HELPER_REQUEST_BYTES} bytes"
		)));
	}

	let mut stream = UnixStream::connect(socket_path).map_err(|err| {
		BlockdiffError::io(format!("Failed to connect to mount helper socket '{socket_path}'"), err)
	})?;
	let timeout = Duration::from_millis(u64::from(timeout_ms.max(100)));
	let _ = stream.set_read_timeout(Some(timeout));
	let _ = stream.set_write_timeout(Some(timeout));

	stream.write_all(&payload).map_err(|err| {
		BlockdiffError::io(format!("Failed to write request to mount helper '{socket_path}'"), err)
	})?;

	let sock_fd = stream.as_raw_fd();
	let mut response_bytes = Vec::with_capacity(512);
	let mut received_fds: Vec<OwnedFd> = Vec::new();
	// An answer that carried more descriptors than an answer may (or more than fit, so the kernel dropped some) gives
	// none: every descriptor it brought is closed, and the caller gets only its text, marked, to refuse it.
	let mut surplus_fds = false;
	let mut read_buf = [0u8; 4096];

	#[cfg(target_os = "linux")]
	let recv_flags = libc::MSG_CMSG_CLOEXEC;
	#[cfg(not(target_os = "linux"))]
	let recv_flags = 0;

	loop {
		// SAFETY: CMSG_SPACE computes aligned control buffer size for up to 4 RawFds.
		let cmsg_len =
			unsafe { libc::CMSG_SPACE((std::mem::size_of::<RawFd>() * 4) as u32) } as usize;
		let mut cmsg_buf = vec![0u8; cmsg_len];
		let mut iov = libc::iovec { iov_base: read_buf.as_mut_ptr().cast(), iov_len: read_buf.len() };
		let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
		msg.msg_iov = &mut iov;
		msg.msg_iovlen = 1;
		msg.msg_control = cmsg_buf.as_mut_ptr().cast();
		#[allow(clippy::useless_conversion)]
		{
			msg.msg_controllen = cmsg_buf.len().try_into().unwrap_or(0);
		}

		// SAFETY: `sock_fd` is open and `msg` points to valid stack/heap buffers.
		let n = unsafe { libc::recvmsg(sock_fd, &mut msg, recv_flags) };
		if n < 0 {
			let err = std::io::Error::last_os_error();
			if err.kind() == std::io::ErrorKind::Interrupted {
				continue;
			}
			return Err(BlockdiffError::io(
				format!("Failed to read response from mount helper '{socket_path}'"),
				err,
			));
		}
		if msg.msg_flags & libc::MSG_CTRUNC != 0 {
			surplus_fds = true;
		}

		// Extract any SCM_RIGHTS file descriptors.
		// SAFETY: walking cmsg headers populated by kernel recvmsg on `msg`.
		unsafe {
			let mut cmsg = libc::CMSG_FIRSTHDR(&msg);
			while !cmsg.is_null() {
				if (*cmsg).cmsg_level == libc::SOL_SOCKET && (*cmsg).cmsg_type == libc::SCM_RIGHTS {
					let data_ptr = libc::CMSG_DATA(cmsg);
					let header_len = libc::CMSG_LEN(0) as usize;
					#[allow(clippy::unnecessary_cast)]
					let total_len = (*cmsg).cmsg_len as usize;
					if total_len >= header_len {
						let fd_count = (total_len - header_len) / std::mem::size_of::<RawFd>();
						for idx in 0..fd_count {
							let mut fd: RawFd = -1;
							std::ptr::copy_nonoverlapping(
								data_ptr.add(idx * std::mem::size_of::<RawFd>()),
								(&mut fd as *mut RawFd).cast::<u8>(),
								std::mem::size_of::<RawFd>(),
							);
							if fd >= 0 {
								let fd = OwnedFd::from_raw_fd(fd);
								#[cfg(not(target_os = "linux"))]
								{
									libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC);
								}
								// At most four: a checkpoint's clone and, with a memory save, its three memory files.
								if received_fds.len() < 4 {
									received_fds.push(fd);
								} else {
									surplus_fds = true;
								}
							}
						}
					}
				}
				cmsg = libc::CMSG_NXTHDR(&msg, cmsg);
			}
		}

		if n == 0 {
			break;
		}
		let chunk = &read_buf[..(n as usize)];
		if response_bytes.len() + chunk.len() > MAX_HELPER_RESPONSE_BYTES {
			return Err(BlockdiffError::corrupt(format!(
				"mount helper response exceeded {MAX_HELPER_RESPONSE_BYTES} bytes"
			)));
		}
		response_bytes.extend_from_slice(chunk);
		if chunk.contains(&b'\n') {
			break;
		}
	}

	let line = match response_bytes.iter().position(|&b| b == b'\n') {
		Some(pos) => &response_bytes[..pos],
		None => &response_bytes[..],
	};
	let response_json = String::from_utf8(line.to_vec()).map_err(|err| {
		BlockdiffError::corrupt(format!("mount helper response is not valid UTF-8: {err}"))
	})?;
	if surplus_fds {
		// Dropping `received_fds` closes every descriptor the answer brought.
		drop(received_fds);
		return Ok(MountHelperResponse {
			response_json,
			fd: None,
			fds: Vec::new(),
			descriptors_refused: true,
		});
	}
	let fds: Vec<i64> = {
		let mut issued = MOUNT_HELPER_FDS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
		received_fds
			.into_iter()
			.map(|fd| {
				let raw = i64::from(fd.into_raw_fd());
				issued.insert(raw);
				raw
			})
			.collect()
	};
	let fd = fds.first().copied();

	Ok(MountHelperResponse { response_json, fd, fds, descriptors_refused: false })
}

#[cfg(windows)]
fn pipe_wait_ms(deadline: std::time::Instant) -> u32 {
	let remaining = deadline.saturating_duration_since(std::time::Instant::now());
	remaining.as_nanos().div_ceil(1_000_000).min(u128::from(u32::MAX - 1)) as u32
}

#[cfg(windows)]
enum PipeIo<'a> {
	Read(&'a mut [u8]),
	Write(&'a [u8]),
}

#[cfg(windows)]
fn transfer_pipe(
	pipe: &std::fs::File,
	deadline: std::time::Instant,
	operation: PipeIo<'_>,
) -> std::io::Result<usize> {
	use std::io;
	use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
	use std::ptr::{null, null_mut};

	use windows_sys::Win32::Foundation::{ERROR_IO_PENDING, WAIT_TIMEOUT};
	use windows_sys::Win32::Storage::FileSystem::{ReadFile, WriteFile};
	use windows_sys::Win32::System::IO::{
		CancelIoEx, GetOverlappedResult, GetOverlappedResultEx, OVERLAPPED,
	};
	use windows_sys::Win32::System::Threading::CreateEventW;

	if pipe_wait_ms(deadline) == 0 {
		return Err(io::ErrorKind::TimedOut.into());
	}
	// SAFETY: A null security descriptor and name create a private, unnamed event.
	let event = unsafe { CreateEventW(null(), 1, 0, null()) };
	if event.is_null() {
		return Err(io::Error::last_os_error());
	}
	// SAFETY: The successful CreateEventW call returned a new owned handle.
	let event = unsafe { OwnedHandle::from_raw_handle(event) };
	let mut overlapped = OVERLAPPED { hEvent: event.as_raw_handle(), ..Default::default() };
	let overlapped = &raw mut overlapped;
	let handle = pipe.as_raw_handle();
	// SAFETY: The buffer, overlapped record and event remain live until I/O finishes, including on timeout.
	let started = unsafe {
		match operation {
			PipeIo::Read(buf) => {
				ReadFile(handle, buf.as_mut_ptr(), buf.len() as u32, null_mut(), overlapped)
			},
			PipeIo::Write(buf) => {
				WriteFile(handle, buf.as_ptr(), buf.len() as u32, null_mut(), overlapped)
			},
		}
	};
	if started == 0 {
		let err = io::Error::last_os_error();
		if err.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
			return Err(err);
		}
	}

	let mut transferred = 0;
	// SAFETY: This is the same valid overlapped record and handle used to start the operation.
	if unsafe {
		GetOverlappedResultEx(handle, overlapped, &mut transferred, pipe_wait_ms(deadline), 0)
	} != 0
	{
		return Ok(transferred as usize);
	}
	let err = io::Error::last_os_error();
	// SAFETY: CancelIoEx is not synchronous; wait for completion before dropping the buffer or event.
	unsafe {
		CancelIoEx(handle, overlapped);
		GetOverlappedResult(handle, overlapped, &mut transferred, 1);
	}
	if err.raw_os_error() == Some(WAIT_TIMEOUT as i32) {
		return Err(io::ErrorKind::TimedOut.into());
	}
	Err(err)
}

#[cfg(windows)]
fn send_mount_helper_request_sync(
	socket_path: &str,
	request_json: &str,
	timeout_ms: u32,
) -> Result<MountHelperResponse, BlockdiffError> {
	use std::fs::OpenOptions;
	use std::io;
	use std::os::windows::fs::OpenOptionsExt;
	use std::time::{Duration, Instant};

	use windows_sys::Win32::Foundation::{ERROR_PIPE_BUSY, ERROR_SEM_TIMEOUT};
	use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OVERLAPPED;
	use windows_sys::Win32::System::Pipes::WaitNamedPipeW;

	let mut payload = request_json.as_bytes().to_vec();
	if !payload.ends_with(b"\n") {
		payload.push(b'\n');
	}
	if payload.len() > MAX_HELPER_REQUEST_BYTES {
		return Err(BlockdiffError::invalid_input(format!(
			"mount helper request exceeds {MAX_HELPER_REQUEST_BYTES} bytes"
		)));
	}
	const PIPE_PREFIX: &str = r"\\.\pipe\";
	if !socket_path.split_at_checked(PIPE_PREFIX.len()).is_some_and(|(prefix, name)| {
		prefix.eq_ignore_ascii_case(PIPE_PREFIX)
			&& !name.is_empty()
			&& !name.contains(['\\', '/', '\0'])
	}) {
		return Err(BlockdiffError::invalid_input(
			"mount helper path must name a local Windows pipe (\\\\.\\pipe\\...)",
		));
	}

	let deadline = Instant::now() + Duration::from_millis(u64::from(timeout_ms));
	let name: Vec<_> = socket_path.encode_utf16().chain(Some(0)).collect();
	let pipe = (|| loop {
		if pipe_wait_ms(deadline) == 0 {
			return Err(io::ErrorKind::TimedOut.into());
		}
		match OpenOptions::new()
			.read(true)
			.write(true)
			.custom_flags(FILE_FLAG_OVERLAPPED)
			.open(socket_path)
		{
			Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {},
			result => return result,
		}
		let wait_ms = pipe_wait_ms(deadline);
		if wait_ms == 0 {
			return Err(io::ErrorKind::TimedOut.into());
		}
		// SAFETY: name is a NUL-terminated local named-pipe path; the wait is neither default nor infinite.
		if unsafe { WaitNamedPipeW(name.as_ptr(), wait_ms) } == 0 {
			let err = io::Error::last_os_error();
			return Err(if err.raw_os_error() == Some(ERROR_SEM_TIMEOUT as i32) {
				io::ErrorKind::TimedOut.into()
			} else {
				err
			});
		}
	})()
	.map_err(|err| {
		BlockdiffError::io(format!("Failed to connect to mount helper pipe '{socket_path}'"), err)
	})?;

	let mut remaining = payload.as_slice();
	while !remaining.is_empty() {
		let n = transfer_pipe(&pipe, deadline, PipeIo::Write(remaining))
			.and_then(|n| if n == 0 { Err(io::ErrorKind::WriteZero.into()) } else { Ok(n) })
			.map_err(|err| {
				BlockdiffError::io(
					format!("Failed to write request to mount helper '{socket_path}'"),
					err,
				)
			})?;
		remaining = &remaining[n..];
	}

	let mut bytes = Vec::new();
	let mut buf = [0u8; 4096];
	loop {
		let n = match transfer_pipe(&pipe, deadline, PipeIo::Read(&mut buf)) {
			Ok(0) => break,
			Ok(n) => n,
			Err(err) if err.kind() == io::ErrorKind::BrokenPipe => break,
			Err(err) => {
				return Err(BlockdiffError::io(
					format!("Failed to read response from mount helper '{socket_path}'"),
					err,
				));
			},
		};
		let newline = buf[..n].iter().position(|&b| b == b'\n');
		let line_len = newline.map_or(n, |pos| pos + 1);
		if bytes.len() + line_len > MAX_HELPER_RESPONSE_BYTES {
			return Err(BlockdiffError::corrupt(format!(
				"mount helper response exceeded {MAX_HELPER_RESPONSE_BYTES} bytes"
			)));
		}
		bytes.extend_from_slice(&buf[..line_len]);
		if newline.is_some() {
			break;
		}
	}
	let line = String::from_utf8(bytes).map_err(|err| {
		BlockdiffError::corrupt(format!("mount helper response is not valid UTF-8: {err}"))
	})?;
	Ok(MountHelperResponse {
		response_json: line.trim_end_matches(['\r', '\n']).to_owned(),
		fd: None,
		fds: Vec::new(),
		descriptors_refused: false,
	})
}

/// Sends one JSON-line request to a host mount helper Unix socket (receiving optional `SCM_RIGHTS`
/// read-only file descriptors on Unix) or Windows named pipe, off the JS event loop.
#[napi(js_name = "mountHelperRequest")]
pub fn mount_helper_request<'env>(
	env: &'env Env,
	options: MountHelperRequestOptions,
) -> napi::Result<PromiseRaw<'env, MountHelperResponse>> {
	let socket_path = options.socket_path;
	let request_json = options.request_json;
	let timeout_ms = options.timeout_ms.unwrap_or(60_000);
	spawn_blockdiff(env, move || {
		send_mount_helper_request_sync(&socket_path, &request_json, timeout_ms)
	})
}

/// Closes a live descriptor issued by `mountHelperRequest`. Other numbers are ignored.
#[napi(js_name = "closeNativeFd")]
pub fn close_native_fd(fd: i64) -> napi::Result<()> {
	#[cfg(unix)]
	{
		let mut issued = MOUNT_HELPER_FDS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
		if issued.remove(&fd) {
			// SAFETY: only descriptors owned by the helper client are entered in this set.
			unsafe { libc::close(fd as libc::c_int) };
		}
	}
	#[cfg(windows)]
	let _ = fd;
	Ok(())
}

/// The type of the file system holding the file open at descriptor `fd`: Linux's `fstatfs` `f_type`, a magic number
/// such as `0x58465342` for XFS. It only reads the descriptor's file system, and throws off Linux.
#[napi(js_name = "fileSystemTypeOfFd")]
pub fn file_system_type_of_fd(fd: i64) -> napi::Result<i64> {
	#[cfg(target_os = "linux")]
	{
		let raw = libc::c_int::try_from(fd)
			.ok()
			.filter(|raw| *raw >= 0)
			.ok_or_else(|| napi::Error::from_reason(format!("invalid file descriptor {fd}")))?;
		// SAFETY: `statfs` is plain data, so all zeroes is a valid value for the call to fill in.
		let mut info: libc::statfs = unsafe { std::mem::zeroed() };
		// SAFETY: `fstatfs` only reads the descriptor; a closed or invalid one fails with EBADF. `info` is writable.
		if unsafe { libc::fstatfs(raw, &mut info) } != 0 {
			return Err(napi::Error::from_reason(format!(
				"fstatfs: {}",
				std::io::Error::last_os_error()
			)));
		}
		#[allow(clippy::unnecessary_cast)]
		Ok(info.f_type as i64)
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = fd;
		Err(napi::Error::from_reason("the file system of a descriptor is read only on Linux"))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[cfg(unix)]
	#[test]
	fn close_native_fd_leaves_unrelated_descriptors_open() {
		use std::os::fd::IntoRawFd;

		let fd = std::fs::File::open("/dev/null").unwrap().into_raw_fd();
		close_native_fd(i64::from(fd)).unwrap();
		let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
		if flags != -1 {
			unsafe { libc::close(fd) };
		}
		assert_ne!(flags, -1, "close_native_fd closed a descriptor it did not issue");
	}

	#[cfg(windows)]
	#[test]
	fn mount_helper_times_out_waiting_for_the_rest_of_the_response() {
		use std::fs::File;
		use std::io::{BufRead, BufReader, Error, ErrorKind, Write};
		use std::os::windows::io::{AsRawHandle, FromRawHandle};
		use std::ptr::{null, null_mut};
		use std::sync::mpsc;
		use std::time::Duration;

		use windows_sys::Win32::Foundation::{ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE};
		use windows_sys::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
		use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, PIPE_WAIT};

		let path = format!(r"\\.\pipe\atomic-blockdiff-timeout-{}", std::process::id());
		let name: Vec<_> = path.encode_utf16().chain(Some(0)).collect();
		let handle = unsafe {
			CreateNamedPipeW(name.as_ptr(), PIPE_ACCESS_DUPLEX, PIPE_WAIT, 1, 4096, 4096, 0, null())
		};
		assert_ne!(handle, INVALID_HANDLE_VALUE, "{}", Error::last_os_error());
		let mut server = unsafe { File::from_raw_handle(handle) };
		let (client_finished, wait_for_client) = mpsc::channel();
		let (sent_partial, wait_for_partial) = mpsc::channel();
		let peer = std::thread::spawn(move || {
			let connected = unsafe { ConnectNamedPipe(server.as_raw_handle(), null_mut()) };
			if connected == 0 {
				assert_eq!(Error::last_os_error().raw_os_error(), Some(ERROR_PIPE_CONNECTED as i32));
			}
			let mut line = String::new();
			BufReader::new(&mut server).read_line(&mut line).unwrap();
			assert_eq!(line, "{}\n");
			server.write_all(b"{\"ok\":").unwrap();
			sent_partial.send(()).unwrap();
			let _ = wait_for_client.recv_timeout(Duration::from_secs(5));
		});

		let result = send_mount_helper_request_sync(&path, "{}", 1_000);
		client_finished.send(()).ok();
		wait_for_partial.recv_timeout(Duration::from_secs(2)).unwrap();
		peer.join().unwrap();
		match result {
			Err(BlockdiffError::Io { source, .. }) => assert_eq!(source.kind(), ErrorKind::TimedOut),
			Err(err) => panic!("expected timeout, got {err}"),
			Ok(_) => panic!("accepted a response that never finished"),
		}
	}

	#[test]
	fn error_codes_match_expected_constants() {
		assert_eq!(BlockdiffError::corrupt("bad magic").code(), "CORRUPT");
		assert_eq!(BlockdiffError::unsupported("ext4").code(), "UNSUPPORTED");
		assert_eq!(BlockdiffError::TargetTooLarge { limit: 1, actual: 2 }.code(), "TARGET_TOO_LARGE");
		assert_eq!(
			BlockdiffError::BaseSizeMismatch { expected: 4096, actual: 0 }.code(),
			"BASE_SIZE_MISMATCH"
		);
	}
}
