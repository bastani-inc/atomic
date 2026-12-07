// Platform capability probing, pure engine selection, and blockdiff engines.
// Every engine emits and consumes the exact same Cognition `BDIFFv1\0` wire format.

pub mod content;
#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(windows)]
pub mod windows;

use std::fmt;
use std::path::Path;

use crate::error::BlockdiffError;
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
use crate::format::BLOCK_SIZE;

/// Operating system classification used by the pure [`select_engine`] policy function.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TargetOs {
	Linux,
	MacOs,
	Windows,
	Other,
}

impl TargetOs {
	pub fn current() -> Self {
		#[cfg(target_os = "linux")]
		{
			Self::Linux
		}
		#[cfg(target_os = "macos")]
		{
			Self::MacOs
		}
		#[cfg(windows)]
		{
			Self::Windows
		}
		#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
		{
			Self::Other
		}
	}

	pub fn as_str(self) -> &'static str {
		match self {
			Self::Linux => "linux",
			Self::MacOs => "macos",
			Self::Windows => "windows",
			Self::Other => "other",
		}
	}
}

/// Measured filesystem probe facts fed into [`select_engine`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ProbeFacts {
	/// Filesystem returned valid, safe extent maps (Linux FIEMAP, macOS `F_LOG2PHYS_EXT`).
	pub block_map: bool,
	/// Filesystem succeeded in cloning a probe file (Linux FICLONE, macOS `clonefile`).
	pub clone_ok: bool,
	/// Pristine clone reported zero differing ranges against its source.
	pub shared_verified: bool,
	/// After overwriting one cloned block and syncing, the extent map reported exactly that block as diverged.
	pub rewrite_verified: bool,
}

/// The active capture engine tier that actually ran or is recommended for a directory.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CaptureEngine {
	/// Filesystem block map (probe-confirmed Linux XFS `reflink=1` or btrfs, or macOS APFS): only blocks
	/// that the target and base don't share are read.
	MetadataOnly,
	/// Reserved for whole-file clone tiers (disabled in 0.11.0).
	CloneBase,
	/// Portable 4 KiB block-content / block-hash comparison (works on every filesystem and OS).
	Content,
}

impl CaptureEngine {
	pub fn as_str(self) -> &'static str {
		match self {
			Self::MetadataOnly => "metadata-only",
			Self::CloneBase => "clone-base",
			Self::Content => "content",
		}
	}
}

impl fmt::Display for CaptureEngine {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(self.as_str())
	}
}

/// Caller-requested engine selection mode.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum EngineRequest {
	#[default]
	Auto,
	MetadataOnly,
	CloneBase,
	Content,
}

impl EngineRequest {
	pub fn parse(value: &str) -> Result<Self, BlockdiffError> {
		match value {
			"auto" => Ok(Self::Auto),
			"metadata-only" => Ok(Self::MetadataOnly),
			"clone-base" => Ok(Self::CloneBase),
			"content" => Ok(Self::Content),
			_ => Err(BlockdiffError::invalid_input(format!(
				"unknown engine '{value}': expected auto, metadata-only, clone-base, or content"
			))),
		}
	}
}

/// Pure, no-I/O engine selection policy used by both `probe_capabilities` and `create_diff`.
///
/// Only probe-confirmed Linux XFS (`reflink=1`), Linux btrfs, and macOS APFS may select `MetadataOnly`.
/// Windows and all other filesystems select `Content` under `Auto` and refuse explicit
/// `MetadataOnly` / `CloneBase` requests with `BlockdiffError::Unsupported`.
pub fn select_engine(
	os: TargetOs,
	fs_type: &str,
	probe: &ProbeFacts,
	requested: EngineRequest,
) -> Result<(CaptureEngine, Option<String>), BlockdiffError> {
	let is_linux_cow_fs = os == TargetOs::Linux
		&& (fs_type.eq_ignore_ascii_case("xfs") || fs_type.eq_ignore_ascii_case("btrfs"));
	let is_macos_apfs = os == TargetOs::MacOs && fs_type.eq_ignore_ascii_case("apfs");
	let metadata_only_ready = (is_linux_cow_fs || is_macos_apfs)
		&& probe.block_map
		&& probe.clone_ok
		&& probe.shared_verified
		&& probe.rewrite_verified;

	let refusal_reason = || -> String {
		match os {
			TargetOs::MacOs => {
				if !is_macos_apfs {
					format!("filesystem '{fs_type}' is not APFS; using content diffing")
				} else if !probe.block_map {
					"APFS did not report block addresses on this volume; using content diffing".to_string()
				} else {
					"APFS did not verify clone block sharing and divergence on this volume; using content diffing"
						.to_string()
				}
			},
			TargetOs::Windows => {
				"Windows uses the content engine; metadata-only and clone-base are not available on this filesystem yet"
					.to_string()
			},
			TargetOs::Other => {
				"platform has no probe-verified metadata-only block map or clone support".to_string()
			},
			TargetOs::Linux => {
				if fs_type.eq_ignore_ascii_case("overlayfs") {
					"overlayfs layers can span separate backing block devices under one st_dev; using content diffing for soundness"
						.to_string()
				} else if !is_linux_cow_fs {
					format!(
						"filesystem '{fs_type}' is not an allowlisted CoW filesystem (XFS/btrfs); using content diffing"
					)
				} else if !probe.block_map {
					format!(
						"filesystem '{fs_type}' does not support safe FIEMAP extent maps; using content diffing"
					)
				} else if !probe.clone_ok || !probe.shared_verified || !probe.rewrite_verified {
					format!(
						"filesystem '{fs_type}' did not verify CoW reflink block sharing and divergence; using content diffing"
					)
				} else {
					format!("filesystem '{fs_type}' does not support metadata-only diffing")
				}
			},
		}
	};

	match requested {
		EngineRequest::Content => Ok((CaptureEngine::Content, None)),
		EngineRequest::CloneBase => Err(BlockdiffError::unsupported(format!(
			"clone-base is not available on {} in this release; use --engine auto or --engine content",
			os.as_str()
		))),
		EngineRequest::MetadataOnly => {
			if metadata_only_ready {
				Ok((CaptureEngine::MetadataOnly, None))
			} else {
				Err(BlockdiffError::unsupported(refusal_reason()))
			}
		},
		EngineRequest::Auto => {
			if metadata_only_ready {
				Ok((CaptureEngine::MetadataOnly, None))
			} else {
				Ok((CaptureEngine::Content, Some(refusal_reason())))
			}
		},
	}
}

/// Filesystem capabilities probed on a concrete directory.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapabilityReport {
	pub platform: String,
	pub fs_type: String,
	pub block_map: bool,
	pub whole_file_clone: bool,
	pub range_clone: bool,
	pub block_size: u64,
	pub cluster_size: u64,
	pub recommended_engine: CaptureEngine,
	pub reason: Option<String>,
}

/// Raw extent entry returned when inspecting a non-`.bdiff` file with `view`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileExtent {
	pub logical_offset: u64,
	pub physical_offset: u64,
	pub length: u64,
	pub shared: bool,
	pub flags: String,
}

/// Probes the filesystem containing `dir` to determine available blockdiff primitives and engine tier.
pub fn probe_capabilities(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	let meta = std::fs::metadata(dir).map_err(|err| {
		BlockdiffError::io(format!("Failed to inspect directory '{}'", dir.display()), err)
	})?;
	if !meta.is_dir() {
		return Err(BlockdiffError::invalid_input(format!("'{}' is not a directory", dir.display())));
	}

	#[cfg(target_os = "linux")]
	{
		linux::probe(dir)
	}
	#[cfg(target_os = "macos")]
	{
		macos::probe(dir)
	}
	#[cfg(windows)]
	{
		windows::probe(dir)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
	{
		let (recommended_engine, reason) =
			select_engine(TargetOs::Other, "unknown", &ProbeFacts::default(), EngineRequest::Auto)?;
		Ok(CapabilityReport {
			platform: std::env::consts::OS.to_string(),
			fs_type: "unknown".to_string(),
			block_map: false,
			whole_file_clone: false,
			range_clone: false,
			block_size: BLOCK_SIZE,
			cluster_size: BLOCK_SIZE,
			recommended_engine,
			reason,
		})
	}
}

/// Clones `source` into the new file `destination` on the same volume by sharing its whole clusters and copying only
/// the bytes of a last partial cluster: ReFS and Dev Drive block cloning on Windows (see `windows::clone_file`).
/// `Ok(false)` means the volume can't share blocks and nothing was created. Other operating systems return
/// `Unsupported`.
pub fn clone_file(source: &Path, destination: &Path) -> Result<bool, BlockdiffError> {
	#[cfg(windows)]
	{
		windows::clone_file(source, destination)
	}
	#[cfg(not(windows))]
	{
		let _ = (source, destination);
		Err(BlockdiffError::unsupported("block-cloning a file is only implemented on Windows"))
	}
}

/// Reads the filesystem extent map of a regular file for `view`.
pub fn file_extents(path: &Path) -> Result<Vec<FileExtent>, BlockdiffError> {
	#[cfg(target_os = "linux")]
	{
		linux::view_file_extents(path)
	}
	#[cfg(target_os = "macos")]
	{
		macos::view_file_extents(path)
	}
	#[cfg(windows)]
	{
		windows::view_file_extents(path)
	}
	#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
	{
		let _ = path;
		Err(BlockdiffError::unsupported(
			"extent inspection is not supported on this operating system",
		))
	}
}
