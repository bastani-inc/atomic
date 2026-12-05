// Platform capability probing and three-tier blockdiff engines.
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
use crate::format::BLOCK_SIZE;

/// The active capture engine tier that actually ran or is recommended for a directory.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CaptureEngine {
	/// Filesystem block map plus range clone (for example Linux XFS `reflink=1`/btrfs or Windows ReFS 4 KiB).
	MetadataOnly,
	/// Whole-file clone plus block map or content diff, with changed bytes copied (for example macOS APFS or Windows ReFS 64 KiB).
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
		Ok(CapabilityReport {
			platform: std::env::consts::OS.to_string(),
			fs_type: "unknown".to_string(),
			block_map: false,
			whole_file_clone: false,
			range_clone: false,
			block_size: BLOCK_SIZE,
			cluster_size: BLOCK_SIZE,
			recommended_engine: CaptureEngine::Content,
			reason: Some("platform has no metadata-only block map or clone support".to_string()),
		})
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

#[allow(dead_code)]
pub fn default_block_size() -> u64 {
	BLOCK_SIZE
}
