// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Public library entry point exposing Cognition's `.bdiff` format, filesystem capability
// probing, diff creation and application, and inspection.

mod atomic_file;
pub mod diff;
pub mod error;
pub mod format;
mod output_folder;
pub mod platform;
pub mod segment_hash;
pub mod view;

use std::fs::File;
use std::path::Path;

pub use diff::{BlockMapRun, Extent, diff_ranges, extents_from_runs, unmapped_skipped_regions};
pub use error::BlockdiffError;
pub use format::{
	BDiffHeader, BLOCK_SIZE, DiffRange, HEADER_FIXED_LEN, HeaderPrefix, MAGIC, MAX_RANGE_COUNT,
	RANGE_ENCODED_LEN, RangeBudget, format_size, header_padded_len, header_unpadded_len,
	max_ranges_for_target_size, parse_header, parse_header_prefix, serialize_header,
	validate_header, validate_next_range,
};
/// Makes a folder this process just made private: no access control entries, mode 0700 (see
/// `output_folder::make_folder_private`).
#[cfg(unix)]
pub use output_folder::{make_folder_private, make_private};
pub use platform::content::{compute_block_hashes, sha256_file};
pub use platform::{
	CapabilityReport, CaptureEngine, EngineRequest, FileExtent, ProbeFacts, TargetOs, clone_file,
	probe_capabilities, select_engine,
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
	/// When set, a target larger than this many bytes is refused with `TargetTooLarge` before any of it is read.
	pub max_target_bytes: Option<u64>,
	/// When set and the record of the diff's ranges would pass it, neighbouring ranges within one bucket are merged across
	/// the smallest gaps first, their gap bytes written from the target (see [`format::coalesce_ranges`]).
	pub range_budget: Option<RangeBudget>,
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
	/// True when the block-map engine found shared data at the same offset in target and base.
	pub shared_extents_found: bool,
	/// Present when `--engine auto` fell back from a faster engine, explaining why.
	pub fallback_reason: Option<String>,
	/// Lowercase hex SHA-256 of the written `.bdiff` when `verify` was true.
	pub bdiff_sha256: Option<String>,
}

/// Result returned by [`measure_diff`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeasureResult {
	pub target_size: u64,
	pub base_size: u64,
	/// How many ranges the `.bdiff` would carry.
	pub range_count: usize,
	/// How many bytes of the target those ranges hold.
	pub diff_data_bytes: u64,
	/// True when the target shares data with the base at the same offset.
	pub shared_extents_found: bool,
}

/// Measures the `.bdiff` the metadata-only engine would write for the open `target` against `base_file`, from the two
/// files' extent maps alone: no `.bdiff` is written and neither file's bytes are read, so it costs no more than the
/// extent maps however much changed. Reading a map flushes that file's written data first. On Linux the first measure
/// on a device probes it with a scratch reflink copy in the target's or the base's folder, so one of them must be
/// writable; on macOS a measure runs no probe and is `Unsupported` until a probe of that volume has run in this process
/// (a create on it, or [`probe_capabilities`]). Linux XFS (`reflink=1`) and btrfs, and APFS on macOS; elsewhere, and
/// where the two files aren't on one device, it is `Unsupported`. Holes and a size change count as changed, as they do
/// in the `.bdiff`.
pub fn measure_diff(
	target: &mut File,
	target_label: &Path,
	is_fd_only: bool,
	base_file: &Path,
) -> Result<MeasureResult, BlockdiffError> {
	measure_diff_with_base(target, target_label, is_fd_only, DiffBase::Path(base_file))
}

/// Same as [`measure_diff`], comparing against an already-open `base` handle without reopening its path.
pub fn measure_diff_from_files(
	target: &mut File,
	target_label: &Path,
	is_fd_only: bool,
	base: &mut File,
	base_label: &Path,
) -> Result<MeasureResult, BlockdiffError> {
	measure_diff_with_base(target, target_label, is_fd_only, DiffBase::File(base, base_label))
}

fn measure_diff_with_base(
	target: &mut File,
	target_label: &Path,
	is_fd_only: bool,
	base: DiffBase<'_>,
) -> Result<MeasureResult, BlockdiffError> {
	#[cfg(target_os = "linux")]
	{
		platform::linux::measure_diff_metadata_with_base(target, target_label, is_fd_only, base)
	}
	#[cfg(target_os = "macos")]
	{
		platform::macos::measure_diff_metadata_with_base(target, target_label, is_fd_only, base)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	{
		let _ = (target, target_label, is_fd_only, base);
		Err(BlockdiffError::unsupported(
			"measuring a diff from extent maps requires Linux XFS (reflink=1) or btrfs, or APFS on macOS",
		))
	}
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
	/// When true, read back and SHA-256 hash the materialized target file after apply.
	pub verify: bool,
}

/// Result returned by [`apply_diff`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApplyResult {
	pub target_size: u64,
	pub base_size: u64,
	pub range_count: usize,
	pub diff_data_bytes: u64,
	pub used_reflink: bool,
	/// Lowercase hex SHA-256 of the materialized target file when `verify` was true.
	pub target_sha256: Option<String>,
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

/// Duplicates an open OS file descriptor (Unix) or `HANDLE` (Windows) into an owned [`File`]
/// with close-on-exec set so callers keep ownership of the original descriptor and paths are never
/// reopened (avoiding Linux `/proc/self/fd` DAC re-checks on `SCM_RIGHTS` descriptors).
pub fn dup_target_fd(fd: i64) -> Result<File, BlockdiffError> {
	#[cfg(unix)]
	{
		use std::os::fd::{FromRawFd, RawFd};
		let raw = RawFd::try_from(fd)
			.ok()
			.filter(|&v| v >= 0)
			.ok_or_else(|| BlockdiffError::invalid_input(format!("invalid file descriptor {fd}")))?;
		// SAFETY: `F_DUPFD_CLOEXEC` atomically duplicates `raw` with `FD_CLOEXEC` set or fails with EBADF.
		let dup_fd = unsafe { libc::fcntl(raw, libc::F_DUPFD_CLOEXEC, 0) };
		if dup_fd < 0 {
			return Err(BlockdiffError::io(
				format!("Failed to duplicate target file descriptor {fd}"),
				std::io::Error::last_os_error(),
			));
		}
		// SAFETY: `dup_fd` is a freshly duplicated owned descriptor.
		Ok(unsafe { File::from_raw_fd(dup_fd) })
	}
	#[cfg(windows)]
	{
		use std::os::windows::io::FromRawHandle;
		use windows_sys::Win32::Foundation::{
			DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE, INVALID_HANDLE_VALUE,
		};
		use windows_sys::Win32::System::Threading::GetCurrentProcess;
		if fd == 0 || fd == INVALID_HANDLE_VALUE as isize as i64 {
			return Err(BlockdiffError::invalid_input(format!("invalid file handle {fd}")));
		}
		let src = fd as isize as HANDLE;
		let mut dup: HANDLE = std::ptr::null_mut();
		// SAFETY: duplicates an open handle inside the current process with `bInheritHandle = 0`.
		let ok = unsafe {
			let proc = GetCurrentProcess();
			DuplicateHandle(proc, src, proc, &mut dup, 0, 0, DUPLICATE_SAME_ACCESS)
		};
		if ok == 0 {
			return Err(BlockdiffError::io(
				format!("Failed to duplicate target file handle {fd}"),
				std::io::Error::last_os_error(),
			));
		}
		// SAFETY: `dup` is a freshly duplicated owned Windows file handle.
		Ok(unsafe { File::from_raw_handle(dup as _) })
	}
}

/// Source of a base file for diff creation or measurement: either a pathname to open or an
/// already-open handle (eliminating pathname reopen TOCTOU races).
pub enum DiffBase<'a> {
	Path(&'a Path),
	File(&'a mut File, &'a Path),
}

/// Creates a `.bdiff` file atomically from an already-open `target` handle without reopening it.
/// Used when diffing a read-only clone descriptor received from a privileged mount helper.
pub fn create_diff_from_file(
	target: &mut File,
	target_label: &Path,
	options: &CreateOptions<'_>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_for_target(
		DiffTarget::File(target, target_label),
		options.base_file.map(DiffBase::Path),
		options,
	)
}

/// Creates a `.bdiff` file atomically, optionally using already-open handles for `target` and/or
/// `base` without reopening those paths.
pub fn create_diff_with_handles(
	target: Option<(&mut File, &Path)>,
	base: Option<(&mut File, &Path)>,
	options: &CreateOptions<'_>,
) -> Result<CreateResult, BlockdiffError> {
	let diff_target = match target {
		Some((file, label)) => DiffTarget::File(file, label),
		None => DiffTarget::Path(options.target_file),
	};
	let diff_base = match base {
		Some((file, label)) => Some(DiffBase::File(file, label)),
		None => options.base_file.map(DiffBase::Path),
	};
	create_diff_for_target(diff_target, diff_base, options)
}

/// Creates a `.bdiff` file atomically using the requested (or auto-probed) capture engine.
///
/// When `options.verify` is true, the temporary output file is read back and SHA-256 hashed
/// BEFORE being published at `options.bdiff_output`, so read errors never leave an unreadable
/// file at the final path.
pub fn create_diff(options: &CreateOptions<'_>) -> Result<CreateResult, BlockdiffError> {
	create_diff_for_target(
		DiffTarget::Path(options.target_file),
		options.base_file.map(DiffBase::Path),
		options,
	)
}

enum DiffTarget<'a> {
	Path(&'a Path),
	File(&'a mut File, &'a Path),
}

impl DiffTarget<'_> {
	fn create_content(
		&mut self,
		base: Option<DiffBase<'_>>,
		options: &CreateOptions<'_>,
	) -> Result<CreateResult, BlockdiffError> {
		match self {
			Self::Path(path) => platform::content::create_diff_content_with_base(
				options.bdiff_output,
				path,
				base,
				options.base_block_hashes,
				options.base_size,
				CaptureEngine::Content,
				options.verify,
				options.max_target_bytes,
				options.range_budget,
			),
			Self::File(file, label) => platform::content::create_diff_content_from_file_with_base(
				options.bdiff_output,
				file,
				label,
				base,
				options.base_block_hashes,
				options.base_size,
				CaptureEngine::Content,
				options.verify,
				options.max_target_bytes,
				options.range_budget,
			),
		}
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	fn create_metadata(
		&mut self,
		base: Option<DiffBase<'_>>,
		options: &CreateOptions<'_>,
		require_shared_with_base: bool,
	) -> Result<CreateResult, BlockdiffError> {
		#[cfg(target_os = "linux")]
		use platform::linux as block_map;
		#[cfg(target_os = "macos")]
		use platform::macos as block_map;
		match self {
			Self::Path(path) => block_map::create_diff_metadata_with_base(
				options.bdiff_output,
				path,
				base,
				require_shared_with_base,
				options.verify,
				options.max_target_bytes,
				options.range_budget,
			),
			Self::File(file, label) => block_map::create_diff_metadata_from_file_with_base(
				options.bdiff_output,
				file,
				label,
				true,
				base,
				require_shared_with_base,
				options.verify,
				options.max_target_bytes,
				options.range_budget,
			),
		}
	}
}

fn create_diff_for_target(
	mut target: DiffTarget<'_>,
	mut base: Option<DiffBase<'_>>,
	options: &CreateOptions<'_>,
) -> Result<CreateResult, BlockdiffError> {
	match options.engine {
		EngineRequest::Content => target.create_content(base, options),
		EngineRequest::MetadataOnly => {
			if options.base_block_hashes.is_some() {
				return Err(BlockdiffError::invalid_input(
					"base_block_hashes cannot be combined with metadata-only engine",
				));
			}
			#[cfg(any(target_os = "linux", target_os = "macos"))]
			{
				target.create_metadata(base, options, false)
			}
			#[cfg(not(any(target_os = "linux", target_os = "macos")))]
			{
				let _ = &mut base;
				select_engine(TargetOs::current(), "unknown", &ProbeFacts::default(), options.engine)?;
				Err(BlockdiffError::unsupported(
					"metadata-only requires Linux XFS (reflink=1) or btrfs, or macOS APFS; use --engine auto",
				))
			}
		},
		EngineRequest::CloneBase => {
			let _ = &mut base;
			select_engine(TargetOs::current(), "unknown", &ProbeFacts::default(), options.engine)?;
			Err(BlockdiffError::unsupported(
				"clone-base is not available; use --engine auto or --engine content",
			))
		},
		EngineRequest::Auto => {
			#[cfg(any(target_os = "linux", target_os = "macos"))]
			if options.base_block_hashes.is_none() {
				let meta_base = match &mut base {
					Some(DiffBase::Path(p)) => Some(DiffBase::Path(p)),
					Some(DiffBase::File(f, l)) => Some(DiffBase::File(f, l)),
					None => None,
				};
				match target.create_metadata(meta_base, options, true) {
					Ok(result) => return Ok(result),
					Err(
						err @ (BlockdiffError::Unsupported { .. }
						| BlockdiffError::UnsafeFileState { .. }),
					) => {
						let mut result = target.create_content(base, options)?;
						result.fallback_reason = Some(err.to_string());
						return Ok(result);
					},
					Err(err) => return Err(err),
				}
			}
			target.create_content(base, options)
		},
	}
}

/// Applies a `.bdiff` file atomically to produce `options.target_file`.
///
/// When `options.verify` is true, the temporary output file is read back and SHA-256 hashed
/// BEFORE being published at `options.target_file`.
pub fn apply_diff(options: &ApplyOptions<'_>) -> Result<ApplyResult, BlockdiffError> {
	#[cfg(target_os = "linux")]
	{
		platform::linux::apply_diff_linux(options)
	}
	#[cfg(not(target_os = "linux"))]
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

	#[cfg(unix)]
	#[test]
	fn a_descriptor_that_isn_t_open_can_t_be_taken_as_the_target() {
		// Far above any descriptor this test process has open.
		let err = dup_target_fd(987_654).unwrap_err();
		assert_eq!(err.code(), "IO");
		assert!(
			err.to_string().starts_with("Failed to duplicate target file descriptor 987654"),
			"{err}"
		);
		assert_eq!(dup_target_fd(-1).unwrap_err().code(), "INVALID_INPUT");
	}

	fn temp_test_dir(name: &str) -> PathBuf {
		let dir = std::env::temp_dir().join(format!(
			"atomic-blockdiff-unit-{name}-{}-{:x}",
			std::process::id(),
			std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
		));
		fs::create_dir_all(&dir).unwrap();
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
		dir
	}

	#[test]
	fn a_target_larger_than_the_limit_is_refused_and_one_at_the_limit_is_diffed() {
		let dir = temp_test_dir("target-limit");
		let target = dir.join("target.bin");
		fs::write(&target, vec![b'T'; 8192]).unwrap();
		let mut engines = vec![EngineRequest::Content, EngineRequest::Auto];
		if cfg!(any(target_os = "linux", target_os = "macos")) {
			engines.push(EngineRequest::MetadataOnly);
		}
		fn options<'a>(
			bdiff: &'a Path,
			target: &'a Path,
			engine: EngineRequest,
			limit: u64,
		) -> CreateOptions<'a> {
			CreateOptions {
				bdiff_output: bdiff,
				target_file: target,
				base_file: None,
				engine,
				base_block_hashes: None,
				base_size: None,
				verify: false,
				max_target_bytes: Some(limit),
				range_budget: None,
			}
		}
		for engine in engines {
			let refused_bdiff = dir.join(format!("refused-{engine:?}.bdiff"));
			let refused = create_diff(&options(&refused_bdiff, &target, engine, 8191)).unwrap_err();
			assert_eq!(refused.code(), "TARGET_TOO_LARGE", "{engine:?}");
			assert_eq!(
				refused.to_string(),
				"Target file is 8192 bytes, more than the 8191 bytes this diff may read",
				"{engine:?}"
			);
			assert!(!refused_bdiff.exists(), "{engine:?} left a .bdiff behind");
			let mut file = fs::File::open(&target).unwrap();
			let from_file = create_diff_from_file(
				&mut file,
				&target,
				&options(&refused_bdiff, &target, engine, 8191),
			)
			.unwrap_err();
			assert_eq!(from_file.code(), "TARGET_TOO_LARGE", "{engine:?} through a descriptor");

			for through_descriptor in [false, true] {
				let at_limit = dir.join(format!("at-limit-{engine:?}-{through_descriptor}.bdiff"));
				let created = if through_descriptor {
					let mut file = fs::File::open(&target).unwrap();
					create_diff_from_file(&mut file, &target, &options(&at_limit, &target, engine, 8192))
				} else {
					create_diff(&options(&at_limit, &target, engine, 8192))
				};
				let created = match created {
					Ok(created) => created,
					// Only the metadata-only engine may refuse, and only because this file system has no reflinks.
					Err(err) if engine == EngineRequest::MetadataOnly && err.code() == "UNSUPPORTED" => {
						eprintln!("metadata-only engine skipped at the limit: {err}");
						continue;
					},
					Err(err) => {
						panic!("{engine:?} (descriptor: {through_descriptor}) at the limit: {err}")
					},
				};
				assert_eq!(created.target_size, 8192, "{engine:?}");
				let restored = dir.join(format!("at-limit-{engine:?}-{through_descriptor}.restored"));
				apply_diff(&ApplyOptions {
					bdiff_input: &at_limit,
					target_file: &restored,
					base_file: None,
					expected_base_sha256: None,
					allow_no_base: true,
					verify: false,
				})
				.unwrap();
				assert_eq!(fs::read(&restored).unwrap(), vec![b'T'; 8192], "{engine:?}");
			}
		}
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn a_diff_through_a_shared_descriptor_reads_the_target_while_another_holder_moves_its_cursor() {
		use std::io::{Seek, SeekFrom};
		use std::sync::atomic::{AtomicBool, Ordering};

		struct StopOnDrop<'a>(&'a AtomicBool);
		impl Drop for StopOnDrop<'_> {
			fn drop(&mut self) {
				self.0.store(true, Ordering::Relaxed);
			}
		}

		let dir = temp_test_dir("shared-cursor");
		let target = dir.join("target.bin");
		let base = dir.join("base.bin");
		// 16 MiB, every block holding its own nonzero byte; the base differs in every other block.
		let target_data: Vec<u8> = (0..4096usize).flat_map(|i| [(i % 251) as u8 + 1; 4096]).collect();
		let base_data: Vec<u8> = target_data
			.chunks(4096)
			.enumerate()
			.flat_map(|(i, block)| if i % 2 == 0 { block.to_vec() } else { vec![0; 4096] })
			.collect();
		fs::write(&target, &target_data).unwrap();
		fs::write(&base, &base_data).unwrap();
		let hashes = compute_block_hashes(&base).unwrap();
		let size = target_data.len() as u64;

		let bases = [
			("no-base", None, None),
			("base-file", Some(base.as_path()), None),
			("base-hashes", Some(base.as_path()), Some(hashes.block_hashes.as_slice())),
		];
		for engine in [EngineRequest::Content, EngineRequest::Auto] {
			for (label, base_file, base_block_hashes) in bases {
				let bdiff = dir.join(format!("{label}-{engine:?}.bdiff"));
				let mut file = fs::File::open(&target).unwrap();
				let mut other_holder = file.try_clone().unwrap();
				let done = AtomicBool::new(false);
				let created = std::thread::scope(|scope| {
					scope.spawn(|| {
						while !done.load(Ordering::Relaxed) {
							let _ = other_holder.seek(SeekFrom::Start(0));
							let _ = other_holder.seek(SeekFrom::Start(size));
						}
					});
					// Stops the other holder when the diff returns or panics, before the scope waits for it.
					let _stop = StopOnDrop(&done);
					create_diff_from_file(
						&mut file,
						&target,
						&CreateOptions {
							bdiff_output: &bdiff,
							target_file: &target,
							base_file,
							engine,
							base_block_hashes,
							base_size: base_block_hashes.map(|_| size),
							verify: false,
							max_target_bytes: Some(size),
							range_budget: None,
						},
					)
				});
				created.unwrap_or_else(|err| panic!("{label} {engine:?}: {err}"));
				let restored = dir.join(format!("{label}-{engine:?}.restored"));
				apply_diff(&ApplyOptions {
					bdiff_input: &bdiff,
					target_file: &restored,
					base_file,
					expected_base_sha256: None,
					allow_no_base: base_file.is_none(),
					verify: false,
				})
				.unwrap();
				assert!(
					fs::read(&restored).unwrap() == target_data,
					"{label} {engine:?}: the diff doesn't rebuild the target"
				);
			}
		}
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn select_engine_exhaustive_over_all_os_fs_probe_combinations() {
		let oses = [TargetOs::Linux, TargetOs::MacOs, TargetOs::Windows, TargetOs::Other];
		let filesystems =
			["xfs", "btrfs", "ext4", "tmpfs", "overlayfs", "apfs", "hfs", "refs", "ntfs", "other"];
		let requests = [
			EngineRequest::Auto,
			EngineRequest::MetadataOnly,
			EngineRequest::CloneBase,
			EngineRequest::Content,
		];

		for os in oses {
			for fs_type in filesystems {
				for mask in 0u8..16 {
					let facts = ProbeFacts {
						block_map: (mask & 1) != 0,
						clone_ok: (mask & 2) != 0,
						shared_verified: (mask & 4) != 0,
						rewrite_verified: (mask & 8) != 0,
					};
					let allow_metadata = ((os == TargetOs::Linux
						&& (fs_type == "xfs" || fs_type == "btrfs"))
						|| (os == TargetOs::MacOs && fs_type == "apfs"))
						&& facts.block_map
						&& facts.clone_ok
						&& facts.shared_verified
						&& facts.rewrite_verified;

					for req in requests {
						let res = select_engine(os, fs_type, &facts, req);
						match req {
							EngineRequest::Content => {
								assert_eq!(res.unwrap(), (CaptureEngine::Content, None));
							},
							EngineRequest::CloneBase => {
								assert_eq!(res.unwrap_err().code(), "UNSUPPORTED");
							},
							EngineRequest::MetadataOnly => {
								if allow_metadata {
									assert_eq!(res.unwrap(), (CaptureEngine::MetadataOnly, None));
								} else {
									assert_eq!(res.unwrap_err().code(), "UNSUPPORTED");
								}
							},
							EngineRequest::Auto => {
								let (engine, reason) = res.unwrap();
								if allow_metadata {
									assert_eq!(engine, CaptureEngine::MetadataOnly);
									assert!(reason.is_none());
								} else {
									assert_eq!(engine, CaptureEngine::Content);
									assert!(reason.is_some());
								}
								if os == TargetOs::Windows || (os == TargetOs::MacOs && fs_type != "apfs") {
									assert_eq!(engine, CaptureEngine::Content);
								}
							},
						}
					}
				}
			}
		}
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

		// 3. Range exceeding target_size
		let mut oob = vec![0u8; 8192];
		oob[0..8].copy_from_slice(MAGIC);
		oob[8..16].copy_from_slice(&4096u64.to_le_bytes());
		oob[16..24].copy_from_slice(&4096u64.to_le_bytes());
		oob[24..32].copy_from_slice(&1u64.to_le_bytes());
		oob[32..40].copy_from_slice(&(1024 * 1024u64).to_le_bytes());
		oob[40..48].copy_from_slice(&4096u64.to_le_bytes());
		assert_eq!(parse_header(&oob, 8192).unwrap_err().code(), "CORRUPT");

		// 4. Unsorted / overlapping ranges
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
	fn diff_ranges_covers_target_holes_over_base_data() {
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
	fn diff_ranges_clamps_unaligned_eof_and_rounds_1k_blocks_outward() {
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
		#[cfg(target_os = "linux")]
		const READ_ONLY_TARGET_DIR: &str = "readonly_target_dir";

		struct Cleanup<'a>(&'a Path);
		impl Drop for Cleanup<'_> {
			fn drop(&mut self) {
				#[cfg(target_os = "linux")]
				{
					use std::os::unix::fs::PermissionsExt;
					let _ = fs::set_permissions(
						self.0.join(READ_ONLY_TARGET_DIR),
						fs::Permissions::from_mode(0o755),
					);
				}
				let _ = fs::remove_dir_all(self.0);
			}
		}

		let dir = temp_test_dir("content");
		let _cleanup = Cleanup(&dir);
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
			max_target_bytes: None,
			range_budget: None,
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
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(res_h.range_count, res.range_count);
		assert!(res_h.bdiff_sha256.is_none());
		assert_eq!(fs::read(&bdiff).unwrap(), fs::read(&bdiff_hashed).unwrap());

		// Pre-populate restored with larger stale data to verify unconditional truncation and atomic replacement.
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
			verify: false,
		});
		assert_eq!(bad_hash.unwrap_err().code(), "BASE_HASH_MISMATCH");
		assert_eq!(fs::read(&restored).unwrap().len(), 32_768);

		// Correct apply reproduces target byte for byte and verifies target_sha256 when requested.
		let applied = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&base),
			expected_base_sha256: Some(&hashes.file_sha256),
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(applied.target_size, target_data.len() as u64);
		assert_eq!(applied.target_sha256, Some(sha256_file(&target).unwrap()));
		assert_eq!(fs::read(&restored).unwrap(), target_data);

		// Wrong base size must be refused.
		let wrong_base = dir.join("wrong_base.bin");
		fs::write(&wrong_base, vec![b'A'; 4096]).unwrap();
		let err = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&wrong_base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: false,
		})
		.unwrap_err();
		assert_eq!(err.code(), "BASE_SIZE_MISMATCH");

		// Omitting --base when header.base_size > 0 must be refused with BASE_SIZE_MISMATCH and
		// must NOT suggest `--no-base` in the error message (would silently produce zeros on a VM image).
		let no_base_err = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: None,
			expected_base_sha256: None,
			allow_no_base: false,
			verify: false,
		})
		.unwrap_err();
		assert_eq!(no_base_err.code(), "BASE_SIZE_MISMATCH");
		assert!(no_base_err.to_string().contains("--base"));
		assert!(!no_base_err.to_string().contains("--no-base"));

		// Even with allow_no_base: true, a diff whose base_size != target_size is refused so
		// mistaken --no-base on a real delta diff cannot silently produce wrong bytes.
		let bad_no_base = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: None,
			expected_base_sha256: None,
			allow_no_base: true,
			verify: false,
		})
		.unwrap_err();
		assert_eq!(bad_no_base.code(), "BASE_SIZE_MISMATCH");

		// Upstream-style compact .bdiff (writes base_size == target_size with all non-zero blocks)
		// is refused without --no-base and restored accurately with allow_no_base: true.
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
				verify: false,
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
			verify: false,
		})
		.unwrap();
		assert_eq!(fs::read(&compact_out).unwrap(), compact_data);

		// 8 MiB base with 3 blocks modified at offset 28672 under auto engine must reproduce target exactly.
		let large_base = dir.join("large_base.img");
		let large_target = dir.join("large_target.img");
		let large_bdiff = dir.join("large.bdiff");
		let large_out = dir.join("large_out.img");
		let mut large_base_bytes = vec![0x2Au8; 8 * 1024 * 1024];
		for (idx, byte) in large_base_bytes.iter_mut().enumerate().step_by(4096) {
			*byte = (idx / 4096) as u8;
		}
		fs::write(&large_base, &large_base_bytes).unwrap();
		let mut large_target_bytes = large_base_bytes;
		large_target_bytes[28672..28672 + 12288].fill(0xE7);
		fs::write(&large_target, &large_target_bytes).unwrap();
		create_diff(&CreateOptions {
			bdiff_output: &large_bdiff,
			target_file: &large_target,
			base_file: Some(&large_base),
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		apply_diff(&ApplyOptions {
			bdiff_input: &large_bdiff,
			target_file: &large_out,
			base_file: Some(&large_base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(fs::read(&large_out).unwrap(), large_target_bytes);

		// Large sparse base and target (10 GiB apparent, 8 KiB allocated) on Linux:
		// content create skips sparse holes in < 2s and apply preserves holes without materializing 10 GiB.
		#[cfg(target_os = "linux")]
		{
			use std::io::{Seek, SeekFrom};
			let sp_base = dir.join("sparse_base.img");
			let sp_target = dir.join("sparse_target.img");
			let sp_bdiff = dir.join("sparse.bdiff");
			let sp_out = dir.join("sparse_out.img");
			let sp_size = 10u64 * 1024 * 1024 * 1024;
			{
				let mut fb = fs::File::create(&sp_base).unwrap();
				fb.set_len(sp_size).unwrap();
				fb.seek(SeekFrom::Start(5u64 * 1024 * 1024 * 1024)).unwrap();
				fb.write_all(&[0xABu8; 4096]).unwrap();
				fb.sync_all().unwrap();
			}
			{
				let mut ft = fs::File::create(&sp_target).unwrap();
				ft.set_len(sp_size).unwrap();
				ft.seek(SeekFrom::Start(5u64 * 1024 * 1024 * 1024)).unwrap();
				ft.write_all(&[0xABu8; 4096]).unwrap();
				ft.seek(SeekFrom::Start(4096 * 100)).unwrap();
				ft.write_all(&[0xCDu8; 4096]).unwrap();
				ft.sync_all().unwrap();
			}
			let t0 = std::time::Instant::now();
			let sp_created = create_diff(&CreateOptions {
				bdiff_output: &sp_bdiff,
				target_file: &sp_target,
				base_file: Some(&sp_base),
				engine: EngineRequest::Content,
				base_block_hashes: None,
				base_size: None,
				verify: true,
				max_target_bytes: None,
				range_budget: None,
			})
			.unwrap();
			assert!(
				t0.elapsed() < std::time::Duration::from_secs(2),
				"10 GiB sparse content create should skip holes quickly, took {:?}",
				t0.elapsed()
			);
			assert_eq!(sp_created.range_count, 1);
			assert_eq!(sp_created.diff_data_bytes, 4096);

			apply_diff(&ApplyOptions {
				bdiff_input: &sp_bdiff,
				target_file: &sp_out,
				base_file: Some(&sp_base),
				expected_base_sha256: None,
				allow_no_base: false,
				verify: false,
			})
			.unwrap();
			use std::os::unix::fs::MetadataExt;
			let out_meta = fs::metadata(&sp_out).unwrap();
			assert_eq!(out_meta.len(), sp_size);
			assert!(
				out_meta.blocks() * 512 < 1024 * 1024,
				"sparse apply materialized holes: {} bytes",
				out_meta.blocks() * 512
			);
			let mut check = fs::File::open(&sp_out).unwrap();
			let mut b1 = [0u8; 4096];
			check.seek(SeekFrom::Start(4096 * 100)).unwrap();
			std::io::Read::read_exact(&mut check, &mut b1).unwrap();
			assert_eq!(b1, [0xCDu8; 4096]);
			let mut b2 = [0u8; 4096];
			check.seek(SeekFrom::Start(5u64 * 1024 * 1024 * 1024)).unwrap();
			std::io::Read::read_exact(&mut check, &mut b2).unwrap();
			assert_eq!(b2, [0xABu8; 4096]);
		}

		// Unix permission preservation: existing destination keeps its mode; new outputs inherit
		// base mode on apply and target mode on create.
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			let mode_base = dir.join("mode_base.bin");
			let mode_target = dir.join("mode_target.bin");
			let mode_bdiff = dir.join("mode.bdiff");
			let mode_new_out = dir.join("mode_new_out.bin");
			let mode_existing_out = dir.join("mode_existing_out.bin");

			fs::write(&mode_base, vec![b'A'; 4096]).unwrap();
			fs::set_permissions(&mode_base, fs::Permissions::from_mode(0o750)).unwrap();
			fs::write(&mode_target, vec![b'B'; 4096]).unwrap();
			fs::set_permissions(&mode_target, fs::Permissions::from_mode(0o640)).unwrap();

			create_diff(&CreateOptions {
				bdiff_output: &mode_bdiff,
				target_file: &mode_target,
				base_file: Some(&mode_base),
				engine: EngineRequest::Content,
				base_block_hashes: None,
				base_size: None,
				verify: false,
				max_target_bytes: None,
				range_budget: None,
			})
			.unwrap();
			assert_eq!(fs::metadata(&mode_bdiff).unwrap().permissions().mode() & 0o777, 0o640);

			apply_diff(&ApplyOptions {
				bdiff_input: &mode_bdiff,
				target_file: &mode_new_out,
				base_file: Some(&mode_base),
				expected_base_sha256: None,
				allow_no_base: false,
				verify: false,
			})
			.unwrap();
			assert_eq!(fs::metadata(&mode_new_out).unwrap().permissions().mode() & 0o777, 0o750);

			fs::write(&mode_existing_out, b"existing").unwrap();
			fs::set_permissions(&mode_existing_out, fs::Permissions::from_mode(0o600)).unwrap();
			apply_diff(&ApplyOptions {
				bdiff_input: &mode_bdiff,
				target_file: &mode_existing_out,
				base_file: Some(&mode_base),
				expected_base_sha256: None,
				allow_no_base: false,
				verify: false,
			})
			.unwrap();
			assert_eq!(fs::metadata(&mode_existing_out).unwrap().permissions().mode() & 0o777, 0o600);
		}

		// Dead-PID stale sibling temp files are reaped on next create/apply.
		let orphan = dir.join(".blockdiff-apply-99999999-0-deadbeef.tmp");
		fs::write(&orphan, b"stale-orphan").unwrap();
		assert!(orphan.exists());
		atomic_file::reap_stale_siblings(&dir);
		assert!(!orphan.exists());
		// A folder named like a dead process's temporary file is not one: it is left, with everything in it.
		let orphan_dir = dir.join(".blockdiff-apply-dir-99999999-0-deadbeef.tmp");
		fs::create_dir(&orphan_dir).unwrap();
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&orphan_dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
			.unwrap();
		fs::write(orphan_dir.join("kept"), b"kept").unwrap();
		atomic_file::reap_stale_siblings(&dir);
		assert_eq!(fs::read(orphan_dir.join("kept")).unwrap(), b"kept");
		fs::remove_dir_all(&orphan_dir).unwrap();

		// Read-only target directory (mode 0555) with output in a writable directory must probe
		// cleanly and succeed under EngineRequest::Auto via content fallback rather than failing with EACCES.
		#[cfg(target_os = "linux")]
		{
			use std::os::unix::fs::PermissionsExt;
			let ro_dir = dir.join(READ_ONLY_TARGET_DIR);
			let writable_out = dir.join("ro_out.bdiff");
			let writable_restored = dir.join("ro_restored.bin");
			fs::create_dir_all(&ro_dir).unwrap();
			// Private, whatever the umask: output folders other members of its group can write are refused.
			#[cfg(unix)]
			std::fs::set_permissions(&ro_dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
				.unwrap();
			let ro_target = ro_dir.join("target.bin");
			fs::write(&ro_target, vec![0x5Au8; 8192]).unwrap();
			fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).unwrap();

			let uncached_probe = platform::linux::probe_dir_uncached_for_test(&ro_dir);
			let probe_res = probe_capabilities(&ro_dir);
			let create_res = create_diff(&CreateOptions {
				bdiff_output: &writable_out,
				target_file: &ro_target,
				base_file: None,
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: true,
				max_target_bytes: None,
				range_budget: None,
			});

			// When running non-root, uncached probe on a 0555 directory cannot write probe files
			// and returns None (treated as unverified ProbeFacts::default()), never failing with EACCES.
			if unsafe { libc::geteuid() } != 0 {
				assert!(uncached_probe.is_none());
			}
			let cap = probe_res.unwrap();
			assert!(matches!(
				cap.recommended_engine,
				CaptureEngine::Content | CaptureEngine::MetadataOnly
			));
			let created = create_res.unwrap();
			assert_eq!(created.target_size, 8192);
			apply_diff(&ApplyOptions {
				bdiff_input: &writable_out,
				target_file: &writable_restored,
				base_file: None,
				expected_base_sha256: None,
				allow_no_base: false,
				verify: true,
			})
			.unwrap();
			assert_eq!(fs::read(&writable_restored).unwrap(), vec![0x5Au8; 8192]);
		}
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
			max_target_bytes: None,
			range_budget: None,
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
	fn sparse_vs_dense_byte_equality_and_immediate_write_create() {
		use std::io::{Seek, SeekFrom};

		// 1. Policy checks: macOS and non-allowlisted Linux FSes never use SEEK_DATA.
		assert!(!platform::content::sparse_query_allowed(TargetOs::MacOs, None));
		assert!(!platform::content::sparse_query_allowed(TargetOs::Other, None));
		assert!(platform::content::sparse_query_allowed(TargetOs::Windows, None));
		assert!(platform::content::sparse_query_allowed(
			TargetOs::Linux,
			Some(platform::content::LINUX_EXT4_SUPER_MAGIC)
		));
		assert!(platform::content::sparse_query_allowed(
			TargetOs::Linux,
			Some(platform::content::LINUX_XFS_SUPER_MAGIC)
		));
		assert!(platform::content::sparse_query_allowed(
			TargetOs::Linux,
			Some(platform::content::LINUX_BTRFS_SUPER_MAGIC)
		));
		assert!(platform::content::sparse_query_allowed(
			TargetOs::Linux,
			Some(platform::content::LINUX_TMPFS_MAGIC)
		));
		// ZFS (0x2FC12FC1), overlayfs (0x794C7630), FUSE (0x65735546), NFS (0x6969), unknown -> refused.
		for forbidden in [0x2FC1_2FC1_i64, 0x794C_7630_i64, 0x6573_5546_i64, 0x6969_i64, 0] {
			assert!(!platform::content::sparse_query_allowed(TargetOs::Linux, Some(forbidden)));
		}
		assert!(!platform::content::sparse_query_allowed(TargetOs::Linux, None));

		let dir = temp_test_dir("sparse-cross-platform");

		#[cfg(windows)]
		let mark_sparse = |file: &fs::File| {
			use std::os::windows::io::AsRawHandle;
			use windows_sys::Win32::Foundation::HANDLE;
			use windows_sys::Win32::System::IO::DeviceIoControl;
			use windows_sys::Win32::System::Ioctl::FSCTL_SET_SPARSE;
			let mut bytes = 0u32;
			let _ = unsafe {
				DeviceIoControl(
					file.as_raw_handle() as HANDLE,
					FSCTL_SET_SPARSE,
					std::ptr::null(),
					0,
					std::ptr::null_mut(),
					0,
					&mut bytes,
					std::ptr::null_mut(),
				)
			};
		};
		#[cfg(not(windows))]
		let mark_sparse = |_file: &fs::File| {};

		// 2. Sparse vs dense byte-identical `.bdiff` across base, zero-base, and block-hashes.
		let eq_size = 2u64 * 1024 * 1024 + 333;
		let sparse_base = dir.join("eq_sparse_base.img");
		let sparse_target = dir.join("eq_sparse_target.img");
		let dense_base = dir.join("eq_dense_base.img");
		let dense_target = dir.join("eq_dense_target.img");
		{
			let mut f = fs::File::create(&sparse_base).unwrap();
			mark_sparse(&f);
			f.set_len(eq_size).unwrap();
			f.seek(SeekFrom::Start(4096 * 10)).unwrap();
			f.write_all(&[0x11u8; 4096]).unwrap();
			f.seek(SeekFrom::Start(1024 * 1024)).unwrap();
			f.write_all(&[0x22u8; 8192]).unwrap();
		}
		{
			let mut f = fs::File::create(&sparse_target).unwrap();
			mark_sparse(&f);
			f.set_len(eq_size).unwrap();
			f.seek(SeekFrom::Start(4096 * 10)).unwrap();
			f.write_all(&[0x11u8; 4096]).unwrap();
			f.seek(SeekFrom::Start(4096 * 50)).unwrap();
			f.write_all(&[0x33u8; 4096]).unwrap();
			f.seek(SeekFrom::Start(eq_size - 100)).unwrap();
			f.write_all(&[0x44u8; 100]).unwrap();
		}
		let expected_target_bytes = fs::read(&sparse_target).unwrap();
		fs::write(&dense_base, fs::read(&sparse_base).unwrap()).unwrap();
		fs::write(&dense_target, &expected_target_bytes).unwrap();

		#[cfg(target_os = "linux")]
		{
			// On allowlisted Linux filesystems (ext4/xfs/btrfs/tmpfs), query_next_data_run skips
			// leading sparse holes after fdatasync/fsync and immediately sees fresh writes.
			let ro = fs::File::open(&sparse_target).unwrap();
			if let Some((start, end)) =
				platform::content::query_next_data_run_for_test(&ro, 0, eq_size)
			{
				assert!(
					start <= 4096 * 10 && end >= 4096 * 11,
					"Linux SEEK_DATA run ({start}..{end}) must cover written bytes at 40 KiB"
				);
			}
		}

		#[cfg(target_os = "macos")]
		{
			// macOS MUST disable SEEK_DATA completely (GNU coreutils bug #61386).
			let ro = fs::File::open(&sparse_target).unwrap();
			assert_eq!(platform::content::query_next_data_run_for_test(&ro, 0, eq_size), None);
		}

		#[cfg(windows)]
		{
			// On NTFS, FSCTL_QUERY_ALLOCATED_RANGES skips leading sparse holes and finds written data.
			let win_sparse = dir.join("win_alloc_range_probe.img");
			let win_size = 4u64 * 1024 * 1024;
			let mut wf = fs::File::create(&win_sparse).unwrap();
			mark_sparse(&wf);
			wf.set_len(win_size).unwrap();
			wf.seek(SeekFrom::Start(2 * 1024 * 1024)).unwrap();
			wf.write_all(&[0x77u8; 4096]).unwrap();
			drop(wf);

			let ro = fs::File::open(&win_sparse).unwrap();
			let run = platform::content::query_next_data_run_for_test(&ro, 0, win_size);
			assert!(run.is_some(), "FSCTL_QUERY_ALLOCATED_RANGES should report allocated range");
			let (start, end) = run.unwrap();
			assert!(
				start <= 2 * 1024 * 1024 && end >= 2 * 1024 * 1024 + 4096,
				"allocated range ({start}..{end}) must cover written bytes at 2 MiB"
			);
			drop(ro);

			// Immediately write into the earlier hole WITHOUT sync_all() and confirm it is never skipped.
			let mut rw = fs::OpenOptions::new().read(true).write(true).open(&win_sparse).unwrap();
			rw.seek(SeekFrom::Start(4096 * 3)).unwrap();
			rw.write_all(&[0x88u8; 4096]).unwrap();
			drop(rw);
			let ro2 = fs::File::open(&win_sparse).unwrap();
			let (s2, e2) = platform::content::query_next_data_run_for_test(&ro2, 0, win_size).unwrap();
			assert!(
				s2 <= 4096 * 3 && e2 >= 4096 * 4,
				"fresh write at 12 KiB must appear in allocated range, got {s2}..{e2}"
			);
		}

		let bdiff_sparse_base = dir.join("eq_sparse_with_base.bdiff");
		let bdiff_dense_base = dir.join("eq_dense_with_base.bdiff");
		create_diff(&CreateOptions {
			bdiff_output: &bdiff_sparse_base,
			target_file: &sparse_target,
			base_file: Some(&sparse_base),
			engine: EngineRequest::Content,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		create_diff(&CreateOptions {
			bdiff_output: &bdiff_dense_base,
			target_file: &dense_target,
			base_file: Some(&dense_base),
			engine: EngineRequest::Content,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(fs::read(&bdiff_sparse_base).unwrap(), fs::read(&bdiff_dense_base).unwrap());

		let bdiff_sparse_zero = dir.join("eq_sparse_zero.bdiff");
		let bdiff_dense_zero = dir.join("eq_dense_zero.bdiff");
		create_diff(&CreateOptions {
			bdiff_output: &bdiff_sparse_zero,
			target_file: &sparse_target,
			base_file: None,
			engine: EngineRequest::Content,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		create_diff(&CreateOptions {
			bdiff_output: &bdiff_dense_zero,
			target_file: &dense_target,
			base_file: None,
			engine: EngineRequest::Content,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(fs::read(&bdiff_sparse_zero).unwrap(), fs::read(&bdiff_dense_zero).unwrap());

		let dense_hashes = compute_block_hashes(&dense_base).unwrap();
		let bdiff_sparse_hash = dir.join("eq_sparse_hash.bdiff");
		create_diff(&CreateOptions {
			bdiff_output: &bdiff_sparse_hash,
			target_file: &sparse_target,
			base_file: None,
			engine: EngineRequest::Content,
			base_block_hashes: Some(&dense_hashes.block_hashes),
			base_size: Some(dense_hashes.file_size),
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(fs::read(&bdiff_sparse_hash).unwrap(), fs::read(&bdiff_dense_base).unwrap());

		let applied_eq = dir.join("eq_applied.img");
		apply_diff(&ApplyOptions {
			bdiff_input: &bdiff_sparse_base,
			target_file: &applied_eq,
			base_file: Some(&sparse_base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(fs::read(&applied_eq).unwrap(), expected_target_bytes);

		// 3. Write-then-immediately-create (NO sync_all() by writer):
		// freshly written data in a new sparse file AND freshly overwritten data inside a previous
		// hole must NEVER be skipped or zeroed on Linux, macOS, or Windows.
		let imm_size = 1024u64 * 1024;
		let imm_base = dir.join("imm_base.img");
		let imm_target = dir.join("imm_target.img");
		let imm_bdiff1 = dir.join("imm1.bdiff");
		let imm_bdiff2 = dir.join("imm2.bdiff");
		let imm_out1 = dir.join("imm_out1.img");
		let imm_out2 = dir.join("imm_out2.img");
		{
			let mut fb = fs::File::create(&imm_base).unwrap();
			mark_sparse(&fb);
			fb.set_len(imm_size).unwrap();
			fb.seek(SeekFrom::Start(4096 * 2)).unwrap();
			fb.write_all(&[0xA1u8; 4096]).unwrap();
		}
		{
			let mut ft = fs::File::create(&imm_target).unwrap();
			mark_sparse(&ft);
			ft.set_len(imm_size).unwrap();
			ft.seek(SeekFrom::Start(4096 * 2)).unwrap();
			ft.write_all(&[0xA1u8; 4096]).unwrap();
			ft.seek(SeekFrom::Start(512 * 1024)).unwrap();
			ft.write_all(&[0xB2u8; 8192]).unwrap();
			// Intentionally NO sync_all() before create_diff!
		}
		create_diff(&CreateOptions {
			bdiff_output: &imm_bdiff1,
			target_file: &imm_target,
			base_file: Some(&imm_base),
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		apply_diff(&ApplyOptions {
			bdiff_input: &imm_bdiff1,
			target_file: &imm_out1,
			base_file: Some(&imm_base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(fs::read(&imm_out1).unwrap(), fs::read(&imm_target).unwrap());

		// Now write freshly into the middle of the sparse hole WITHOUT sync_all(), and immediately create_diff!
		{
			let mut ft = fs::OpenOptions::new().read(true).write(true).open(&imm_target).unwrap();
			ft.seek(SeekFrom::Start(256 * 1024)).unwrap();
			ft.write_all(&[0xC3u8; 4096]).unwrap();
		}
		create_diff(&CreateOptions {
			bdiff_output: &imm_bdiff2,
			target_file: &imm_target,
			base_file: None,
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		apply_diff(&ApplyOptions {
			bdiff_input: &imm_bdiff2,
			target_file: &imm_out2,
			base_file: None,
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		let expected_imm2 = fs::read(&imm_target).unwrap();
		assert_eq!(fs::read(&imm_out2).unwrap(), expected_imm2);
		assert_eq!(&expected_imm2[256 * 1024..256 * 1024 + 4096], &[0xC3u8; 4096]);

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
			verify: false,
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
					verify: false,
				})
				.unwrap_err();
				assert_eq!(err40.code(), "CORRUPT");
				assert!(!target_out.exists());
			}
		}

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn coalescing_merges_ranges_within_a_bucket_only_as_far_as_the_record_needs() {
		let r = |logical_offset: u64, length: u64| DiffRange { logical_offset, length };
		// Buckets of 8 blocks: ranges at blocks 0, 2, 5 (bucket 0) and 9, 11, 12 (bucket 1). Gaps within bucket 0 are
		// 1 and 2 blocks, within bucket 1 are 1 and 0 blocks; the gap from block 5 to block 9 crosses buckets.
		let ranges = vec![
			r(0, 4096),
			r(2 * 4096, 4096),
			r(5 * 4096, 4096),
			r(9 * 4096, 4096),
			r(11 * 4096, 4096),
			r(12 * 4096, 4096),
		];
		let budget = |max_record_bytes: u64, max_diff_bytes: Option<u64>| RangeBudget {
			bucket_size: 8 * 4096,
			piece_bytes: 10,
			bucket_record_bytes: 100,
			max_record_bytes,
			max_diff_bytes,
		};
		// Six pieces and two buckets: 260 bytes fits 260, so nothing merges.
		assert_eq!(format::coalesce_ranges(ranges.clone(), &budget(260, None)), ranges);
		// 230 needs three pieces fewer: the 0-, 1- and 1-block gaps close (the smallest), the 2-block one stays.
		assert_eq!(
			format::coalesce_ranges(ranges.clone(), &budget(230, None)),
			vec![r(0, 3 * 4096), r(5 * 4096, 4096), r(9 * 4096, 4 * 4096)],
		);
		// However small the budget, no merge crosses a bucket: one piece per bucket is as small as a record gets.
		assert_eq!(
			format::coalesce_ranges(ranges.clone(), &budget(0, None)),
			vec![r(0, 6 * 4096), r(9 * 4096, 4 * 4096)],
		);
		// A size budget stops the merging before a gap would take the `.bdiff` past it: a block of header and 6 of data,
		// plus the 0- and 1-block gaps is 8, and the next 1-block gap would make it 9.
		assert_eq!(
			format::coalesce_ranges(ranges, &budget(0, Some(8 * 4096))),
			vec![r(0, 3 * 4096), r(5 * 4096, 4096), r(9 * 4096, 4096), r(11 * 4096, 2 * 4096)],
		);
		assert_eq!(format::coalesce_ranges(Vec::new(), &budget(0, None)), Vec::new());
	}

	/// A base with distinct blocks and holes, and a target that rewrites scattered blocks of it around those holes.
	#[cfg(target_os = "linux")]
	fn base_and_scattered_target(dir: &Path, reflink: bool) -> (PathBuf, PathBuf) {
		let base = dir.join("base.img");
		let target = dir.join("target.img");
		let mut bytes = Vec::with_capacity(64 * 4096);
		for block in 0..64u8 {
			bytes.extend(std::iter::repeat_n(block + 1, 4096));
		}
		fs::write(&base, &bytes).unwrap();
		let punch = |path: &Path, block: u64| {
			let status = std::process::Command::new("fallocate")
				.args(["-p", "-o", &(block * 4096).to_string(), "-l", "4096"])
				.arg(path)
				.status()
				.unwrap();
			assert!(status.success());
		};
		// Holes the target keeps: inside the gaps the merges below cover.
		punch(&base, 10);
		punch(&base, 30);
		if reflink {
			let status = std::process::Command::new("cp")
				.arg("--reflink=always")
				.arg(&base)
				.arg(&target)
				.status();
			assert!(status.unwrap().success());
		} else {
			fs::copy(&base, &target).unwrap();
			punch(&target, 10);
			punch(&target, 30);
		}
		let file = fs::OpenOptions::new().write(true).open(&target).unwrap();
		for block in [2u64, 5, 9, 11, 20, 29, 31, 40, 63] {
			std::os::unix::fs::FileExt::write_all_at(&file, &[0xEE; 4096], block * 4096).unwrap();
		}
		file.sync_all().unwrap();
		(base, target)
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_diff_with_its_ranges_merged_rebuilds_the_target_with_every_engine() {
		let xfs_root = std::env::var("ATOMIC_BLOCKDIFF_XFS_DIR").ok();
		let mut engines = vec![(EngineRequest::Content, false), (EngineRequest::Auto, false)];
		if xfs_root.is_some() {
			engines.push((EngineRequest::MetadataOnly, true));
			engines.push((EngineRequest::Auto, true));
		}
		for (engine, reflink) in engines {
			let parent = match (&xfs_root, reflink) {
				(Some(root), true) => PathBuf::from(root),
				_ => std::env::temp_dir(),
			};
			let dir =
				parent.join(format!("blockdiff-coalesce-{}-{engine:?}-{reflink}", std::process::id()));
			let _ = fs::remove_dir_all(&dir);
			fs::create_dir_all(&dir).unwrap();
			// Private, whatever the umask: output folders other members of its group can write are refused.
			std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
				.unwrap();
			let (base, target) = base_and_scattered_target(&dir, reflink);
			let create = |name: &str, range_budget: Option<RangeBudget>| {
				let bdiff = dir.join(name);
				let created = create_diff(&CreateOptions {
					bdiff_output: &bdiff,
					target_file: &target,
					base_file: Some(&base),
					engine,
					base_block_hashes: None,
					base_size: None,
					verify: true,
					max_target_bytes: None,
					range_budget,
				})
				.unwrap();
				(bdiff, created)
			};
			let (_, plain) = create("plain.bdiff", None);
			assert!(plain.range_count >= 7, "{engine:?} {reflink}: {plain:?}");
			// Buckets of 32 blocks and a budget of one piece per bucket: every gap within a bucket closes, holes included.
			let budget = RangeBudget {
				bucket_size: 32 * 4096,
				piece_bytes: 1,
				bucket_record_bytes: 0,
				max_record_bytes: 2,
				max_diff_bytes: None,
			};
			let (merged_bdiff, merged) = create("merged.bdiff", Some(budget));
			assert_eq!(merged.range_count, 2, "{engine:?} {reflink}: {merged:?}");
			// The same budget with room for two more blocks in the `.bdiff`: only the two 1-block gaps close.
			let max_diff_bytes = plain.bdiff_file_bytes + 2 * 4096;
			let (capped_bdiff, capped) = create(
				"capped.bdiff",
				Some(RangeBudget { max_diff_bytes: Some(max_diff_bytes), ..budget }),
			);
			assert!(capped.bdiff_file_bytes <= max_diff_bytes, "{engine:?} {reflink}: {capped:?}");
			assert_eq!(capped.range_count, plain.range_count - 2, "{engine:?} {reflink}: {capped:?}");
			for bdiff in [&merged_bdiff, &capped_bdiff] {
				let restored = dir.join("restored.img");
				let _ = fs::remove_file(&restored);
				apply_diff(&ApplyOptions {
					bdiff_input: bdiff,
					target_file: &restored,
					base_file: Some(&base),
					expected_base_sha256: None,
					allow_no_base: false,
					verify: false,
				})
				.unwrap();
				assert_eq!(
					fs::read(&restored).unwrap(),
					fs::read(&target).unwrap(),
					"{engine:?} {reflink} {}",
					bdiff.display()
				);
			}
			let _ = fs::remove_dir_all(&dir);
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn measuring_a_diff_reports_what_create_writes_and_reads_and_writes_nothing() {
		let Ok(xfs_root) = std::env::var("ATOMIC_BLOCKDIFF_XFS_DIR") else {
			return;
		};
		let dir = PathBuf::from(xfs_root).join(format!("blockdiff-measure-{}", std::process::id()));
		fs::create_dir_all(&dir).unwrap();
		// Private, whatever the umask: a folder other members of its group can write is no place to probe or write.
		std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
		let base = dir.join("base.img");
		let target = dir.join("target.img");
		fs::write(&base, vec![b'A'; 64 * 1024]).unwrap();
		let status = std::process::Command::new("cp")
			.args(["--reflink=always"])
			.arg(&base)
			.arg(&target)
			.status()
			.unwrap();
		assert!(status.success());
		use std::io::Seek;
		let measure =
			|| measure_diff(&mut File::open(&target).unwrap(), &target, false, &base).unwrap();
		// A clone of the base differs from it nowhere.
		let same = measure();
		assert_eq!((same.range_count, same.diff_data_bytes), (0, 0));
		assert!(same.shared_extents_found);

		// Two rewritten blocks, one punched hole and a size change each count as changed.
		let mut file = fs::OpenOptions::new().write(true).open(&target).unwrap();
		file.seek(std::io::SeekFrom::Start(8192)).unwrap();
		file.write_all(&[b'B'; 4096]).unwrap();
		file.seek(std::io::SeekFrom::Start(40960)).unwrap();
		file.write_all(&[b'C'; 4096]).unwrap();
		file.set_len(68 * 1024).unwrap();
		file.sync_all().unwrap();
		drop(file);
		let punch = std::process::Command::new("fallocate")
			.args(["-p", "-o", "20480", "-l", "4096"])
			.arg(&target)
			.status()
			.unwrap();
		assert!(punch.success());
		let before = (fs::read(&base).unwrap(), fs::read(&target).unwrap());
		let measured = measure();
		let created = create_diff(&CreateOptions {
			bdiff_output: &dir.join("d.bdiff"),
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::MetadataOnly,
			base_block_hashes: None,
			base_size: None,
			verify: false,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(measured.range_count, created.range_count);
		assert_eq!(measured.diff_data_bytes, created.diff_data_bytes);
		assert_eq!((measured.target_size, measured.base_size), (68 * 1024, 64 * 1024));
		assert!(measured.diff_data_bytes >= 3 * 4096, "{measured:?}");
		assert_eq!((fs::read(&base).unwrap(), fs::read(&target).unwrap()), before);
		let _ = fs::remove_dir_all(&dir);
	}

	// macOS measures on APFS: see `platform::macos::tests`.
	#[cfg(not(any(target_os = "linux", target_os = "macos")))]
	#[test]
	fn measuring_a_diff_is_unsupported_off_linux_and_macos() {
		let dir = std::env::temp_dir().join(format!("blockdiff-measure-{}", std::process::id()));
		fs::create_dir_all(&dir).unwrap();
		let file = dir.join("f.img");
		fs::write(&file, vec![0u8; 4096]).unwrap();
		let err = measure_diff(&mut File::open(&file).unwrap(), &file, false, &file).unwrap_err();
		assert_eq!(err.code(), "UNSUPPORTED");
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
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&xfs_dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
			.unwrap();

		let cap = probe_capabilities(&xfs_dir).unwrap();
		assert_eq!(cap.fs_type, "xfs");
		assert_eq!(cap.recommended_engine, CaptureEngine::MetadataOnly);
		assert!(cap.block_map);
		assert!(cap.whole_file_clone);
		assert!(cap.range_clone);

		// 1. Hole punched in target over base data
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
			max_target_bytes: None,
			range_budget: None,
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
			verify: true,
		})
		.unwrap();
		assert!(applied.used_reflink);
		assert!(applied.target_sha256.is_some());
		assert_eq!(fs::read(&out).unwrap(), fs::read(&target).unwrap());

		// 2. Non-4 KiB-aligned file size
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
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(sres.target_size, 5207);
		apply_diff(&ApplyOptions {
			bdiff_input: &small_bdiff,
			target_file: &small_out,
			base_file: Some(&small_base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: false,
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
			max_target_bytes: None,
			range_budget: None,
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
			verify: false,
		})
		.unwrap();
		assert_eq!(fs::read(&append_out).unwrap(), fs::read(&append_target).unwrap());

		// 4. Separate (non-reflinked) files on XFS fall back to compact content diff under auto.
		let sep_base = xfs_dir.join("sep_base.img");
		let sep_target = xfs_dir.join("sep_target.img");
		let sep_bdiff = xfs_dir.join("sep.bdiff");
		fs::write(&sep_base, vec![b'K'; 65_536]).unwrap();
		let mut sep_t = vec![b'K'; 65_536];
		sep_t[4096] = b'L';
		fs::write(&sep_target, &sep_t).unwrap();
		let sep_res = create_diff(&CreateOptions {
			bdiff_output: &sep_bdiff,
			target_file: &sep_target,
			base_file: Some(&sep_base),
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: false,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(sep_res.engine, CaptureEngine::Content);
		assert_eq!(sep_res.diff_data_bytes, 4096);
		assert!(sep_res.fallback_reason.is_some());

		// 5. Cross-device base refusal under metadata-only, and auto fallback reports fallback_reason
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
				max_target_bytes: None,
				range_budget: None,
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
				max_target_bytes: None,
				range_budget: None,
			})
			.unwrap();
			assert_eq!(auto_res.engine, CaptureEngine::Content);
			assert!(auto_res.fallback_reason.is_some());
		}
		let _ = fs::remove_dir_all(&other_dir);
		let _ = fs::remove_dir_all(&xfs_dir);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn auto_prefers_content_when_target_and_base_share_extents_only_with_other_files() {
		for var in ["ATOMIC_BLOCKDIFF_XFS_DIR", "ATOMIC_BLOCKDIFF_BTRFS_DIR"] {
			let Ok(root) = std::env::var(var) else { continue };
			let dir = Path::new(&root).join(format!("blockdiff-unrelated-{}", std::process::id()));
			fs::create_dir_all(&dir).unwrap();
			// Private, whatever the umask: output folders other members of its group can write are refused.
			#[cfg(unix)]
			std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
				.unwrap();
			let base = dir.join("base");
			let target = dir.join("target");
			let mut data = vec![0x31u8; 65_536];
			fs::write(&base, &data).unwrap();
			data[20_480..24_576].fill(0xee);
			fs::write(&target, &data).unwrap();
			for (src, sibling) in [(&base, "base-sibling"), (&target, "target-sibling")] {
				File::open(src).unwrap().sync_all().unwrap();
				assert!(
					std::process::Command::new("cp")
						.arg("--reflink=always")
						.arg(src)
						.arg(dir.join(sibling))
						.status()
						.unwrap()
						.success()
				);
			}
			let diff = dir.join("out.bdiff");
			let output = dir.join("out");
			let mut options = CreateOptions {
				bdiff_output: &diff,
				target_file: &target,
				base_file: Some(&base),
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: false,
				max_target_bytes: None,
				range_budget: None,
			};
			let auto = create_diff(&options).unwrap();
			apply_diff(&ApplyOptions {
				bdiff_input: &diff,
				target_file: &output,
				base_file: Some(&base),
				expected_base_sha256: None,
				allow_no_base: false,
				verify: false,
			})
			.unwrap();
			let restored = fs::read(&output).unwrap();
			options.engine = EngineRequest::MetadataOnly;
			let explicit = create_diff(&options).unwrap();
			fs::remove_dir_all(&dir).unwrap();

			assert_eq!(auto.engine, CaptureEngine::Content, "{var}: {auto:?}");
			assert_eq!(auto.diff_data_bytes, 4096);
			assert_eq!(restored, data);
			assert_eq!(explicit.engine, CaptureEngine::MetadataOnly);
			assert!(!explicit.shared_extents_found);
			assert_eq!(explicit.diff_data_bytes, 65_536);
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn xfs_readonly_probe_reports_not_writable_reason() {
		let Ok(xfs_root) = std::env::var("ATOMIC_BLOCKDIFF_XFS_DIR") else {
			return;
		};
		if unsafe { libc::geteuid() } == 0 {
			return;
		}
		use std::os::unix::fs::{MetadataExt, PermissionsExt};

		let base_dir =
			PathBuf::from(xfs_root).join(format!("blockdiff-xfs-ro-reason-{}", std::process::id()));
		let ro_dir = base_dir.join("ro_dir");
		fs::create_dir_all(&ro_dir).unwrap();
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&ro_dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
			.unwrap();
		let target = ro_dir.join("target.bin");
		fs::write(&target, vec![0x5Au8; 8192]).unwrap();
		fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).unwrap();

		let other_dev_base = if fs::metadata(std::env::temp_dir()).ok().map(|m| m.dev())
			== fs::metadata(&ro_dir).ok().map(|m| m.dev())
		{
			PathBuf::from("/tmp")
		} else {
			std::env::temp_dir()
		};
		let other_dev_dir =
			other_dev_base.join(format!("atomic-blockdiff-xfs-ro-other-{}", std::process::id()));
		fs::create_dir_all(&other_dev_dir).unwrap();
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&other_dev_dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
			.unwrap();
		let out_bdiff = other_dev_dir.join("out.bdiff");

		let cap = platform::linux::probe_cold_for_test(&ro_dir).unwrap();
		let meta_res = platform::linux::create_diff_metadata_cold_for_test(
			&out_bdiff, &target, None, false, false,
		);
		// Also verify public `create_diff(EngineRequest::Auto)` succeeds regardless of cache state.
		let auto_res = create_diff(&CreateOptions {
			bdiff_output: &out_bdiff,
			target_file: &target,
			base_file: None,
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: false,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();

		let _ = fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o755));
		let other_dev = fs::metadata(&other_dev_dir).unwrap().dev();
		let ro_dev = fs::metadata(&ro_dir).unwrap().dev();
		let _ = fs::remove_dir_all(&base_dir);
		let _ = fs::remove_dir_all(&other_dev_dir);

		assert_eq!(cap.recommended_engine, CaptureEngine::Content);
		let probe_reason = cap.reason.as_deref().unwrap_or("");
		assert!(
			probe_reason.contains("could not run the reflink probe in")
				&& probe_reason.contains("(not writable)"),
			"unexpected probe reason: {probe_reason:?}"
		);
		assert!(
			!probe_reason.contains("does not support safe FIEMAP"),
			"must not misreport FIEMAP failure: {probe_reason:?}"
		);

		assert_eq!(auto_res.target_size, 8192);
		if other_dev != ro_dev {
			let meta_err = meta_res.unwrap_err();
			assert!(
				meta_err.to_string().contains("could not run the reflink probe in")
					&& meta_err.to_string().contains("(not writable)"),
				"unexpected metadata-only error: {meta_err}"
			);
			assert!(
				!meta_err.to_string().contains("does not support safe FIEMAP"),
				"must not misreport FIEMAP failure: {meta_err}"
			);
		}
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

			// Build base extents: written extents, holes, and simulated UNWRITTEN extents (which read as
			// zeros and are omitted from `diff_ranges` input just like holes in `raw_to_extents`).
			let mut base_extents = Vec::new();
			let mut next_phys = 65536u64;
			if has_base && base_size > 0 {
				let mut off = 0u64;
				while off < base_size {
					let span_units = rng.range(3) + 1;
					let len = span_units * unit;
					let kind = rng.range(4);
					// kind == 0: hole; kind == 1: unwritten (zero bytes, filtered out like hole); kind >= 2: written
					if kind >= 2 {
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

			// Build target extents: shared with base, new physical data, holes, and simulated UNWRITTEN.
			let mut target_extents = Vec::new();
			if target_size > 0 {
				let mut off = 0u64;
				while off < target_size {
					let span_units = rng.range(3) + 1;
					let len = span_units * unit;
					let mode = rng.range(5);
					if mode == 0 || mode == 4 {
						// Hole (mode 0) or UNWRITTEN extent (mode 4): both read as zeros -> omitted from extents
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

	#[cfg(unix)]
	#[test]
	fn create_diff_from_fd_never_reopens_path_and_matches_path_diff() {
		use std::os::fd::AsRawFd;

		let dir = temp_test_dir("from-fd");
		let base = dir.join("base.bin");
		let target = dir.join("target.bin");
		let bdiff_path = dir.join("by-path.bdiff");
		let bdiff_fd = dir.join("by-fd.bdiff");

		let base_data = vec![0x11u8; 4096 * 4];
		let mut target_data = base_data.clone();
		target_data[4096..8192].fill(0x22);
		target_data[12288..16384].fill(0x33);
		fs::write(&base, &base_data).unwrap();
		fs::write(&target, &target_data).unwrap();

		let path_res = create_diff(&CreateOptions {
			bdiff_output: &bdiff_path,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();

		let opened = File::open(&target).unwrap();
		fs::remove_file(&target).unwrap();

		let mut duped = dup_target_fd(i64::from(opened.as_raw_fd())).unwrap();
		let fd_res = create_diff_from_file(
			&mut duped,
			&target,
			&CreateOptions {
				bdiff_output: &bdiff_fd,
				target_file: &target,
				base_file: Some(&base),
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: true,
				max_target_bytes: None,
				range_budget: None,
			},
		)
		.unwrap();

		assert_eq!(fd_res.target_size, path_res.target_size);
		assert_eq!(fd_res.base_size, path_res.base_size);
		assert_eq!(fd_res.range_count, path_res.range_count);
		assert_eq!(fd_res.diff_data_bytes, path_res.diff_data_bytes);
		assert_eq!(fs::read(&bdiff_fd).unwrap(), fs::read(&bdiff_path).unwrap());
		let _ = fs::remove_dir_all(&dir);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn unwritten_extents_on_base_and_target_round_trip_byte_identically() {
		use std::io::{Seek, SeekFrom, Write};
		use std::os::fd::AsRawFd;

		// Run on XFS (if ATOMIC_BLOCKDIFF_XFS_DIR is set) AND on temp dir (typically ext4/tmpfs)
		// plus optional ATOMIC_BLOCKDIFF_BTRFS_DIR.
		let mut dirs: Vec<(PathBuf, bool)> = Vec::new();
		if let Ok(xfs_root) = std::env::var("ATOMIC_BLOCKDIFF_XFS_DIR") {
			dirs.push((PathBuf::from(xfs_root), true));
		}
		if let Ok(btrfs_root) = std::env::var("ATOMIC_BLOCKDIFF_BTRFS_DIR") {
			dirs.push((PathBuf::from(btrfs_root), true));
		}
		dirs.push((std::env::temp_dir(), false));

		const FALLOC_FL_ZERO_RANGE: i32 = 0x10;
		const FICLONE_IOCTL: u64 = 0x4004_9409;

		for (idx, (root, expect_metadata_only)) in dirs.into_iter().enumerate() {
			let dir = root.join(format!("blockdiff-unwritten-{}-{idx}", std::process::id()));
			let _ = fs::remove_dir_all(&dir);
			fs::create_dir_all(&dir).unwrap();
			// Private, whatever the umask: output folders other members of its group can write are refused.
			#[cfg(unix)]
			std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
				.unwrap();

			// Case 1: Base has written non-zero data [0..64 KiB); target clones base and converts
			// [16 KiB..48 KiB) to an UNWRITTEN extent via FALLOC_FL_ZERO_RANGE, then writes 4 KiB
			// back at [24 KiB..28 KiB) (partly written unwritten extent!).
			let base1 = dir.join("base1.img");
			let target1 = dir.join("target1.img");
			let bdiff1 = dir.join("diff1.bdiff");
			let applied1 = dir.join("applied1.img");
			fs::write(&base1, vec![0xABu8; 64 * 1024]).unwrap();
			{
				let b_fd = File::open(&base1).unwrap();
				let mut t_fd = File::create(&target1).unwrap();
				let rc = unsafe { libc::ioctl(t_fd.as_raw_fd(), FICLONE_IOCTL as _, b_fd.as_raw_fd()) };
				if rc != 0 {
					t_fd.write_all(&vec![0xABu8; 64 * 1024]).unwrap();
				}
				t_fd.sync_all().unwrap();
				let zrc = unsafe {
					libc::fallocate(t_fd.as_raw_fd(), FALLOC_FL_ZERO_RANGE, 16 * 1024, 32 * 1024)
				};
				if zrc != 0 {
					// Fallback on filesystems without FALLOC_FL_ZERO_RANGE (e.g. older tmpfs)
					t_fd.seek(SeekFrom::Start(16 * 1024)).unwrap();
					t_fd.write_all(&vec![0u8; 32 * 1024]).unwrap();
				}
				t_fd.seek(SeekFrom::Start(24 * 1024)).unwrap();
				t_fd.write_all(&vec![0xCDu8; 4096]).unwrap();
				t_fd.sync_all().unwrap();
			}

			let res1 = create_diff(&CreateOptions {
				bdiff_output: &bdiff1,
				target_file: &target1,
				base_file: Some(&base1),
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: true,
				max_target_bytes: None,
				range_budget: None,
			})
			.unwrap();
			if expect_metadata_only {
				assert_eq!(res1.engine, CaptureEngine::MetadataOnly, "dir={}", dir.display());
				assert_eq!(res1.fallback_reason, None);
			} else if res1.engine != CaptureEngine::MetadataOnly {
				assert!(
					res1.fallback_reason.is_some(),
					"fallback to content engine must never be silent (dir={})",
					dir.display()
				);
			}
			apply_diff(&ApplyOptions {
				bdiff_input: &bdiff1,
				target_file: &applied1,
				base_file: Some(&base1),
				expected_base_sha256: None,
				allow_no_base: false,
				verify: true,
			})
			.unwrap();
			let expected1 = fs::read(&target1).unwrap();
			assert_eq!(&expected1[16 * 1024..24 * 1024], &vec![0u8; 8 * 1024][..]);
			assert_eq!(&expected1[24 * 1024..28 * 1024], &vec![0xCDu8; 4096][..]);
			assert_eq!(&expected1[28 * 1024..48 * 1024], &vec![0u8; 20 * 1024][..]);
			assert_eq!(fs::read(&applied1).unwrap(), expected1);

			// Case 2: Base has preallocated UNWRITTEN extent [0..64 KiB) + written block [64..68 KiB)
			// (mirroring mkfs.xfs log zeroing!); target clones base and writes data at [16..24 KiB).
			let base2 = dir.join("base2.img");
			let target2 = dir.join("target2.img");
			let bdiff2 = dir.join("diff2.bdiff");
			let applied2 = dir.join("applied2.img");
			{
				let mut b_fd = File::create(&base2).unwrap();
				let _ = unsafe { libc::fallocate(b_fd.as_raw_fd(), 0, 0, 64 * 1024) };
				b_fd.seek(SeekFrom::Start(64 * 1024)).unwrap();
				b_fd.write_all(&vec![0x55u8; 4096]).unwrap();
				b_fd.sync_all().unwrap();
			}
			{
				let b_fd = File::open(&base2).unwrap();
				let mut t_fd = File::create(&target2).unwrap();
				let rc = unsafe { libc::ioctl(t_fd.as_raw_fd(), FICLONE_IOCTL as _, b_fd.as_raw_fd()) };
				if rc != 0 {
					let bytes = fs::read(&base2).unwrap();
					t_fd.write_all(&bytes).unwrap();
				}
				t_fd.seek(SeekFrom::Start(16 * 1024)).unwrap();
				t_fd.write_all(&vec![0xEFu8; 8 * 1024]).unwrap();
				t_fd.sync_all().unwrap();
			}
			let res2 = create_diff(&CreateOptions {
				bdiff_output: &bdiff2,
				target_file: &target2,
				base_file: Some(&base2),
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: true,
				max_target_bytes: None,
				range_budget: None,
			})
			.unwrap();
			if expect_metadata_only {
				assert_eq!(res2.engine, CaptureEngine::MetadataOnly, "case2 dir={}", dir.display());
				// Only the 8 KiB written range [16..24 KiB) should be emitted, NOT the 64 KiB unwritten prefix!
				assert_eq!(res2.diff_data_bytes, 8 * 1024);
			}
			apply_diff(&ApplyOptions {
				bdiff_input: &bdiff2,
				target_file: &applied2,
				base_file: Some(&base2),
				expected_base_sha256: None,
				allow_no_base: false,
				verify: true,
			})
			.unwrap();
			assert_eq!(fs::read(&applied2).unwrap(), fs::read(&target2).unwrap());

			// Case 3: Both base and target have identical UNWRITTEN extents -> 0 diff bytes emitted!
			let base3 = dir.join("base3.img");
			let target3 = dir.join("target3.img");
			let bdiff3 = dir.join("diff3.bdiff");
			let applied3 = dir.join("applied3.img");
			{
				let b_fd = File::create(&base3).unwrap();
				let _ = unsafe { libc::fallocate(b_fd.as_raw_fd(), 0, 0, 32 * 1024) };
				b_fd.set_len(32 * 1024).unwrap();
				b_fd.sync_all().unwrap();
				let t_fd = File::create(&target3).unwrap();
				let _ = unsafe { libc::fallocate(t_fd.as_raw_fd(), 0, 0, 32 * 1024) };
				t_fd.set_len(32 * 1024).unwrap();
				t_fd.sync_all().unwrap();
			}
			let res3 = create_diff(&CreateOptions {
				bdiff_output: &bdiff3,
				target_file: &target3,
				base_file: Some(&base3),
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: true,
				max_target_bytes: None,
				range_budget: None,
			})
			.unwrap();
			assert_eq!(res3.diff_data_bytes, 0);
			if expect_metadata_only {
				assert_eq!(res3.engine, CaptureEngine::MetadataOnly);
			}
			apply_diff(&ApplyOptions {
				bdiff_input: &bdiff3,
				target_file: &applied3,
				base_file: Some(&base3),
				expected_base_sha256: None,
				allow_no_base: false,
				verify: true,
			})
			.unwrap();
			assert_eq!(fs::read(&applied3).unwrap(), vec![0u8; 32 * 1024]);

			let _ = fs::remove_dir_all(&dir);
		}
	}

	#[test]
	fn content_engine_multi_window_parallel_buffered_diff_round_trips_exact() {
		let dir = temp_test_dir("content-multi-win");
		let base = dir.join("base.img");
		let target = dir.join("target.img");
		let bdiff = dir.join("out.bdiff");
		let applied = dir.join("applied.img");
		let bdiff_hashes = dir.join("out-hashes.bdiff");
		let applied_hashes = dir.join("applied-hashes.img");

		// > 8 MiB (spans 3 x 4 MiB scan windows) with unaligned EOF, base shorter than target,
		// edits spanning window boundaries, and zero runs.
		let base_len = 8 * 1024 * 1024 + 5000;
		let target_len = 9 * 1024 * 1024 + 1234;
		let mut base_bytes = vec![0u8; base_len];
		for (i, b) in base_bytes.iter_mut().enumerate() {
			if (i / 4096) % 5 != 0 {
				*b = ((i.wrapping_mul(17) ^ (i >> 9)) % 251 + 1) as u8;
			}
		}
		let mut target_bytes = vec![0u8; target_len];
		target_bytes[..base_len].copy_from_slice(&base_bytes);
		// Edit across first 4 MiB window boundary (4 MiB - 4 KiB .. 4 MiB + 8 KiB)
		target_bytes[4 * 1024 * 1024 - 4096..4 * 1024 * 1024 + 8192].fill(0xA5);
		// Zero a block where base had non-zero data
		target_bytes[4096..8192].fill(0);
		// Write non-zero data past base EOF (including unaligned tail)
		target_bytes[8 * 1024 * 1024 + 8192..8 * 1024 * 1024 + 16384].fill(0x5A);
		target_bytes[target_len - 100..target_len].fill(0xCC);

		fs::write(&base, &base_bytes).unwrap();
		fs::write(&target, &target_bytes).unwrap();

		let created = create_diff(&CreateOptions {
			bdiff_output: &bdiff,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::Content,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		assert_eq!(created.engine, CaptureEngine::Content);
		apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &applied,
			base_file: Some(&base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(fs::read(&applied).unwrap(), target_bytes);

		// Also verify block-hashes path across multi-window files.
		let bh = compute_block_hashes(&base).unwrap();
		create_diff(&CreateOptions {
			bdiff_output: &bdiff_hashes,
			target_file: &target,
			base_file: None,
			engine: EngineRequest::Content,
			base_block_hashes: Some(&bh.block_hashes),
			base_size: Some(bh.file_size),
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		apply_diff(&ApplyOptions {
			bdiff_input: &bdiff_hashes,
			target_file: &applied_hashes,
			base_file: Some(&base),
			expected_base_sha256: Some(&bh.file_sha256),
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(fs::read(&applied_hashes).unwrap(), target_bytes);

		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn create_diff_with_base_fd_never_reopens_base_path_after_swap() {
		let dir = temp_test_dir("base-fd-no-reopen");
		let base = dir.join("base.img");
		let target = dir.join("target.img");
		let swapped = dir.join("swapped.img");
		let bdiff = dir.join("out.bdiff");
		let rebuilt = dir.join("rebuilt.img");

		let base_bytes = vec![0x11u8; 4 * 4096];
		let mut target_bytes = base_bytes.clone();
		target_bytes[4096..2 * 4096].fill(0x22);
		fs::write(&base, &base_bytes).unwrap();
		fs::write(&target, &target_bytes).unwrap();

		let mut base_handle = fs::File::open(&base).unwrap();
		// Replace the pathname with completely different bytes BEFORE calling create_diff_with_handles.
		fs::write(&swapped, vec![0x99u8; 4 * 4096]).unwrap();
		fs::rename(&swapped, &base).unwrap();

		let created = create_diff_with_handles(
			None,
			Some((&mut base_handle, &base)),
			&CreateOptions {
				bdiff_output: &bdiff,
				target_file: &target,
				base_file: None,
				engine: EngineRequest::Auto,
				base_block_hashes: None,
				base_size: None,
				verify: true,
				max_target_bytes: None,
				range_budget: None,
			},
		)
		.unwrap();
		assert_eq!(created.diff_data_bytes, 4096);

		// Applying the bdiff onto the original base bytes reproduces target_bytes exactly
		// (proving create_diff_with_handles read from base_handle, not the swapped pathname).
		let orig_base = dir.join("orig-base.img");
		fs::write(&orig_base, &base_bytes).unwrap();
		apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &rebuilt,
			base_file: Some(&orig_base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(fs::read(&rebuilt).unwrap(), target_bytes);
		let _ = fs::remove_dir_all(&dir);
	}
}
