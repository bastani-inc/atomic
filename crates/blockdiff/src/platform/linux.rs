// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Changes from upstream:
// - Replaced the `fiemap` crate with direct `FS_IOC_FIEMAP` ioctl on the already-open,
//   fsynced file descriptor with `FIEMAP_FLAG_SYNC` (fixes missing sync flag, reopen race,
//   and Linux musl ioctl request type).
// - Syncs BOTH target and base files before querying FIEMAP and checks unsafe flags on BOTH,
//   adding `DATA_INLINE`, `DATA_TAIL`, and `MERGED` to upstream's unsafe flag list.
// - Verifies same `st_dev` and native XFS/btrfs filesystem type (refusing `overlayfs`,
//   where lower/upper layers can span different backing devices under one `st_dev`).
// - Calls pure `diff_ranges` (fixing target holes over base data, non-4 KiB EOF clamping,
//   and outward 4 KiB alignment).
// - Uses crash-atomic temp file creation + unconditional `set_len` + fsync + rename + dir sync.
// - Uses `libc::copy_file_range` with `EINTR` retry and buffered cross-device fallback on apply.

use std::ffi::CString;
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use crate::atomic_file::{TempOutput, sync_file_all};
use crate::diff::{Extent, diff_ranges};
use crate::error::BlockdiffError;
use crate::format::{BDiffHeader, BLOCK_SIZE, serialize_header};
use crate::platform::content::{
	check_no_base_allowed, copy_and_verify_base, copy_exact_buffered, read_and_validate_header,
	verify_temp_base,
};
use crate::platform::{CapabilityReport, CaptureEngine, FileExtent};
use crate::{ApplyOptions, ApplyResult, CreateResult};

const FS_IOC_FIEMAP: u64 = 0xC020_660B;
const FICLONE: u64 = 0x4004_9409;
const FS_IOC_FSGETXATTR: u64 = 0x801C_581F;
const FS_XFLAG_REALTIME: u32 = 0x0000_0001;
const FIEMAP_FLAG_SYNC: u32 = 0x0000_0001;
const FIEMAP_BATCH_EXTENTS: usize = 256;

const FIEMAP_EXTENT_LAST: u32 = 0x0000_0001;
const FIEMAP_EXTENT_UNKNOWN: u32 = 0x0000_0002;
const FIEMAP_EXTENT_DELALLOC: u32 = 0x0000_0004;
const FIEMAP_EXTENT_ENCODED: u32 = 0x0000_0008;
const FIEMAP_EXTENT_DATA_ENCRYPTED: u32 = 0x0000_0080;
const FIEMAP_EXTENT_NOT_ALIGNED: u32 = 0x0000_0100;
const FIEMAP_EXTENT_DATA_INLINE: u32 = 0x0000_0200;
const FIEMAP_EXTENT_DATA_TAIL: u32 = 0x0000_0400;
const FIEMAP_EXTENT_UNWRITTEN: u32 = 0x0000_0800;
const FIEMAP_EXTENT_MERGED: u32 = 0x0000_1000;
const FIEMAP_EXTENT_SHARED: u32 = 0x0000_2000;

const XFS_SUPER_MAGIC: i64 = 0x5846_5342;
const BTRFS_SUPER_MAGIC: i64 = 0x9123_683E;
const EXT4_SUPER_MAGIC: i64 = 0xEF53;
const TMPFS_MAGIC: i64 = 0x0102_1994;
const OVERLAYFS_SUPER_MAGIC: i64 = 0x794C_7630;

#[repr(C)]
#[derive(Clone, Copy)]
struct RawFiemapExtent {
	fe_logical: u64,
	fe_physical: u64,
	fe_length: u64,
	fe_reserved64: [u64; 2],
	fe_flags: u32,
	fe_reserved: [u32; 3],
}

impl RawFiemapExtent {
	const ZERO: Self = Self {
		fe_logical: 0,
		fe_physical: 0,
		fe_length: 0,
		fe_reserved64: [0; 2],
		fe_flags: 0,
		fe_reserved: [0; 3],
	};
}

#[repr(C)]
struct FiemapRequest {
	fm_start: u64,
	fm_length: u64,
	fm_flags: u32,
	fm_mapped_extents: u32,
	fm_extent_count: u32,
	fm_reserved: u32,
	fm_extents: [RawFiemapExtent; FIEMAP_BATCH_EXTENTS],
}

impl FiemapRequest {
	fn new(start: u64) -> Self {
		Self {
			fm_start: start,
			fm_length: u64::MAX,
			fm_flags: FIEMAP_FLAG_SYNC,
			fm_mapped_extents: 0,
			fm_extent_count: FIEMAP_BATCH_EXTENTS as u32,
			fm_reserved: 0,
			fm_extents: [RawFiemapExtent::ZERO; FIEMAP_BATCH_EXTENTS],
		}
	}
}

struct FsInfo {
	fs_type: &'static str,
	magic: i64,
	block_size: u64,
}

fn statfs_path(path: &Path) -> Result<FsInfo, BlockdiffError> {
	let cpath = CString::new(path.as_os_str().as_bytes())
		.map_err(|_| BlockdiffError::invalid_input("path contains a NUL byte"))?;
	let mut buf: libc::statfs = unsafe { std::mem::zeroed() };
	// SAFETY: `cpath` is NUL-terminated and `buf` is a valid out-pointer.
	if unsafe { libc::statfs(cpath.as_ptr(), &mut buf) } != 0 {
		return Err(BlockdiffError::io(
			format!("Failed to statfs '{}'", path.display()),
			io::Error::last_os_error(),
		));
	}
	Ok(fs_info_from_statfs(&buf))
}

fn statfs_fd(fd: RawFd, path: &Path) -> Result<FsInfo, BlockdiffError> {
	let mut buf: libc::statfs = unsafe { std::mem::zeroed() };
	// SAFETY: `fd` is a valid open descriptor and `buf` is a valid out-pointer.
	if unsafe { libc::fstatfs(fd, &mut buf) } != 0 {
		return Err(BlockdiffError::io(
			format!("Failed to fstatfs '{}'", path.display()),
			io::Error::last_os_error(),
		));
	}
	Ok(fs_info_from_statfs(&buf))
}

fn fs_info_from_statfs(buf: &libc::statfs) -> FsInfo {
	// `statfs.f_type` is `i64` on glibc x86_64/aarch64 and `u64` on musl.
	#[allow(clippy::unnecessary_cast)]
	let magic = buf.f_type as i64;
	let fs_type = match magic {
		XFS_SUPER_MAGIC => "xfs",
		BTRFS_SUPER_MAGIC => "btrfs",
		EXT4_SUPER_MAGIC => "ext4",
		TMPFS_MAGIC => "tmpfs",
		OVERLAYFS_SUPER_MAGIC => "overlayfs",
		_ => "other",
	};
	// `statfs.f_bsize` is `i64` on glibc and `u64` on musl.
	#[allow(clippy::useless_conversion)]
	let block_size = u64::try_from(buf.f_bsize).unwrap_or(BLOCK_SIZE).max(512);
	FsInfo { fs_type, magic, block_size }
}

#[repr(C)]
struct FsxAttr {
	fsx_xflags: u32,
	fsx_extsize: u32,
	fsx_nextents: u32,
	fsx_projid: u32,
	fsx_cowextsize: u32,
	fsx_pad: [u8; 8],
}

fn check_not_xfs_realtime(file: &File, path: &Path, fs_magic: i64) -> Result<(), BlockdiffError> {
	if fs_magic != XFS_SUPER_MAGIC {
		return Ok(());
	}
	let mut attr = FsxAttr {
		fsx_xflags: 0,
		fsx_extsize: 0,
		fsx_nextents: 0,
		fsx_projid: 0,
		fsx_cowextsize: 0,
		fsx_pad: [0; 8],
	};
	// SAFETY: `file` is open and `attr` matches Linux `struct fsxattr` for `FS_IOC_FSGETXATTR`.
	let rc =
		unsafe { libc::ioctl(file.as_raw_fd(), FS_IOC_FSGETXATTR as _, &mut attr as *mut FsxAttr) };
	if rc == 0 && (attr.fsx_xflags & FS_XFLAG_REALTIME) != 0 {
		return Err(BlockdiffError::unsupported(format!(
			"XFS realtime subvolume file '{}' cannot use metadata-only blockdiff",
			path.display()
		)));
	}
	Ok(())
}

fn is_safe_cow_fs(magic: i64) -> bool {
	magic == XFS_SUPER_MAGIC || magic == BTRFS_SUPER_MAGIC
}

fn read_raw_fiemap(file: &File, path: &Path) -> Result<Vec<RawFiemapExtent>, BlockdiffError> {
	sync_file_all(file, path)?;
	let fd = file.as_raw_fd();
	let mut out = Vec::new();
	let mut next_start = 0u64;

	loop {
		let mut req = FiemapRequest::new(next_start);
		// SAFETY: `fd` is an open file descriptor and `req` matches Linux `struct fiemap`.
		let rc = unsafe { libc::ioctl(fd, FS_IOC_FIEMAP as _, &mut req as *mut FiemapRequest) };
		if rc != 0 {
			let err = io::Error::last_os_error();
			let raw = err.raw_os_error();
			if raw == Some(libc::EOPNOTSUPP) || raw == Some(libc::ENOTTY) || raw == Some(libc::ENOSYS)
			{
				return Err(BlockdiffError::unsupported(format!(
					"FIEMAP is not supported on '{}': {err}",
					path.display()
				)));
			}
			return Err(BlockdiffError::io(
				format!("FIEMAP ioctl failed on '{}'", path.display()),
				err,
			));
		}

		let mapped = usize::try_from(req.fm_mapped_extents).unwrap_or(0);
		if mapped == 0 {
			break;
		}
		if mapped > FIEMAP_BATCH_EXTENTS {
			return Err(BlockdiffError::corrupt(
				"kernel returned more FIEMAP extents than requested buffer capacity",
			));
		}

		out.extend_from_slice(&req.fm_extents[..mapped]);
		let last = req.fm_extents[mapped - 1];
		if (last.fe_flags & FIEMAP_EXTENT_LAST) != 0 {
			break;
		}
		match last.fe_logical.checked_add(last.fe_length) {
			Some(next) if next > next_start => next_start = next,
			_ => break,
		}
	}

	out.sort_by_key(|e| e.fe_logical);
	Ok(out)
}

fn check_unsafe_fiemap_flags(
	extents: &[RawFiemapExtent],
	file_size: u64,
) -> Result<(), BlockdiffError> {
	const UNSAFE_FLAGS: [(u32, &str, &str); 9] = [
		(FIEMAP_EXTENT_DELALLOC, "DELALLOC", "File has pending delayed allocations after fsync"),
		(FIEMAP_EXTENT_UNWRITTEN, "UNWRITTEN", "File has unwritten preallocated extents within EOF"),
		(
			FIEMAP_EXTENT_NOT_ALIGNED,
			"NOT_ALIGNED",
			"File has unaligned extents (for example inline small-file data)",
		),
		(FIEMAP_EXTENT_UNKNOWN, "UNKNOWN", "Data location is unknown which is not supported"),
		(FIEMAP_EXTENT_ENCODED, "ENCODED", "File contains encoded data which is not supported"),
		(
			FIEMAP_EXTENT_DATA_ENCRYPTED,
			"DATA_ENCRYPTED",
			"File contains encrypted data which is not supported",
		),
		(
			FIEMAP_EXTENT_DATA_INLINE,
			"DATA_INLINE",
			"File contains inline metadata-packed data which is not supported",
		),
		(
			FIEMAP_EXTENT_DATA_TAIL,
			"DATA_TAIL",
			"File contains tail-packed data shared across files in one block which is not supported",
		),
		(FIEMAP_EXTENT_MERGED, "MERGED", "Filesystem does not natively support extents"),
	];

	for extent in extents {
		// Ignore extents wholly at or beyond EOF (e.g. XFS speculative preallocation after append):
		// they contain no logical file bytes and are never read by diff_ranges or copy_file_range.
		if extent.fe_logical >= file_size {
			continue;
		}
		for (flag, name, message) in UNSAFE_FLAGS {
			if (extent.fe_flags & flag) != 0 {
				return Err(BlockdiffError::UnsafeFileState {
					offset: extent.fe_logical,
					flag: name,
					message,
				});
			}
		}
	}
	Ok(())
}

fn format_fiemap_flags(flags: u32) -> String {
	const NAMES: [(u32, &str); 11] = [
		(FIEMAP_EXTENT_LAST, "LAST"),
		(FIEMAP_EXTENT_UNKNOWN, "UNKNOWN"),
		(FIEMAP_EXTENT_DELALLOC, "DELALLOC"),
		(FIEMAP_EXTENT_ENCODED, "ENCODED"),
		(FIEMAP_EXTENT_DATA_ENCRYPTED, "DATA_ENCRYPTED"),
		(FIEMAP_EXTENT_NOT_ALIGNED, "NOT_ALIGNED"),
		(FIEMAP_EXTENT_DATA_INLINE, "DATA_INLINE"),
		(FIEMAP_EXTENT_DATA_TAIL, "DATA_TAIL"),
		(FIEMAP_EXTENT_UNWRITTEN, "UNWRITTEN"),
		(FIEMAP_EXTENT_MERGED, "MERGED"),
		(FIEMAP_EXTENT_SHARED, "SHARED"),
	];
	let parts: Vec<&str> =
		NAMES.iter().filter(|(bit, _)| (flags & bit) != 0).map(|(_, n)| *n).collect();
	if parts.is_empty() { "NONE".to_string() } else { parts.join("|") }
}

fn raw_to_extents(raw: &[RawFiemapExtent]) -> Vec<Extent> {
	raw.iter()
		.map(|e| Extent {
			logical_offset: e.fe_logical,
			physical_offset: e.fe_physical,
			length: e.fe_length,
			shared: (e.fe_flags & FIEMAP_EXTENT_SHARED) != 0,
		})
		.collect()
}

fn ficlone(src: &File, dst: &File) -> io::Result<()> {
	// SAFETY: Both descriptors are valid open files; FICLONE takes src_fd by value.
	let rc = unsafe { libc::ioctl(dst.as_raw_fd(), FICLONE as _, src.as_raw_fd() as libc::c_int) };
	if rc == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// Copies `length` bytes using `copy_file_range(2)` (which performs CoW reflink on XFS/btrfs
/// when offsets and lengths are block-aligned on the same filesystem), retrying `EINTR` and
/// falling back to buffered copy on cross-device (`EXDEV`) or `ENOSYS`/`EOPNOTSUPP`.
fn copy_range(
	src: &mut File,
	src_path: &Path,
	mut src_offset: Option<u64>,
	dst: &mut File,
	dst_path: &Path,
	mut dst_offset: Option<u64>,
	length: u64,
) -> Result<(), BlockdiffError> {
	if length == 0 {
		return Ok(());
	}

	let src_fd = src.as_raw_fd();
	let dst_fd = dst.as_raw_fd();
	let mut copied_total = 0u64;

	while copied_total < length {
		let remaining = length - copied_total;
		let chunk = usize::try_from(remaining.min(isize::MAX as u64)).unwrap_or(isize::MAX as usize);

		let mut off_in_val = match src_offset {
			Some(off) => i64::try_from(off)
				.map_err(|_| BlockdiffError::corrupt("source offset exceeds i64::MAX"))?,
			None => 0,
		};
		let mut off_out_val = match dst_offset {
			Some(off) => i64::try_from(off)
				.map_err(|_| BlockdiffError::corrupt("destination offset exceeds i64::MAX"))?,
			None => 0,
		};
		let off_in_ptr = if src_offset.is_some() {
			&mut off_in_val as *mut libc::off64_t
		} else {
			std::ptr::null_mut()
		};
		let off_out_ptr = if dst_offset.is_some() {
			&mut off_out_val as *mut libc::off64_t
		} else {
			std::ptr::null_mut()
		};

		// SAFETY: Both fds are valid open files; offset pointers are either valid or null.
		let rc = unsafe { libc::copy_file_range(src_fd, off_in_ptr, dst_fd, off_out_ptr, chunk, 0) };
		if rc < 0 {
			let err = io::Error::last_os_error();
			if err.kind() == io::ErrorKind::Interrupted {
				continue;
			}
			let raw = err.raw_os_error();
			if raw == Some(libc::EXDEV)
				|| raw == Some(libc::ENOSYS)
				|| raw == Some(libc::EOPNOTSUPP)
				|| raw == Some(libc::EINVAL)
			{
				if let Some(off) = src_offset {
					src.seek(SeekFrom::Start(off)).map_err(|e| {
						BlockdiffError::io(format!("Failed to seek '{}'", src_path.display()), e)
					})?;
				}
				if let Some(off) = dst_offset {
					dst.seek(SeekFrom::Start(off)).map_err(|e| {
						BlockdiffError::io(format!("Failed to seek '{}'", dst_path.display()), e)
					})?;
				}
				let mut buf = vec![0u8; 256 * 1024];
				return copy_exact_buffered(src, src_path, dst, dst_path, remaining, &mut buf);
			}
			return Err(BlockdiffError::io(
				format!(
					"copy_file_range failed from '{}' to '{}'",
					src_path.display(),
					dst_path.display()
				),
				err,
			));
		}

		if rc == 0 {
			return Err(BlockdiffError::io(
				format!("Unexpected EOF copying '{}'", src_path.display()),
				io::Error::new(
					io::ErrorKind::UnexpectedEof,
					format!("copied {copied_total} bytes, expected {length}"),
				),
			));
		}

		let n = u64::try_from(rc).expect("positive ssize_t fits in u64");
		copied_total += n;
		if src_offset.is_some() {
			src_offset = Some(u64::try_from(off_in_val).expect("updated offset is non-negative"));
		}
		if dst_offset.is_some() {
			dst_offset = Some(u64::try_from(off_out_val).expect("updated offset is non-negative"));
		}
	}

	Ok(())
}

/// Probes FIEMAP and FICLONE capabilities on `dir`.
pub fn probe(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	let info = statfs_path(dir)?;
	let probe_anchor = dir.join(".blockdiff-probe");

	let mut src = TempOutput::create_next_to(&probe_anchor, "probe-src")?;
	src.file_mut()
		.write_all(&[0x5Au8; BLOCK_SIZE as usize])
		.map_err(|e| BlockdiffError::io("Failed to write capability probe file", e))?;
	sync_file_all(src.file(), src.path())?;

	let src_extents = read_raw_fiemap(src.file(), src.path());
	let fiemap_ok = matches!(&src_extents, Ok(exts) if !exts.is_empty() && check_unsafe_fiemap_flags(exts, BLOCK_SIZE).is_ok());

	let dst = TempOutput::create_next_to(&probe_anchor, "probe-dst")?;
	let clone_ok = ficlone(src.file(), dst.file()).is_ok();
	let shared_verified = if fiemap_ok && clone_ok {
		if let (Ok(s_exts), Ok(d_exts)) = (&src_extents, read_raw_fiemap(dst.file(), dst.path())) {
			s_exts.len() == 1
				&& d_exts.len() == 1
				&& s_exts[0].fe_physical == d_exts[0].fe_physical
				&& (d_exts[0].fe_flags & FIEMAP_EXTENT_SHARED) != 0
		} else {
			false
		}
	} else {
		false
	};

	let safe_fs = is_safe_cow_fs(info.magic);
	let (recommended_engine, reason) = if safe_fs && fiemap_ok && clone_ok && shared_verified {
		(CaptureEngine::MetadataOnly, None)
	} else if info.magic == OVERLAYFS_SUPER_MAGIC {
		(
			CaptureEngine::Content,
			Some(
				"overlayfs layers can span separate backing block devices under one st_dev; using content diffing for soundness"
					.to_string(),
			),
		)
	} else if !fiemap_ok {
		(
			CaptureEngine::Content,
			Some(format!(
				"filesystem '{}' does not support safe FIEMAP extent maps; using content diffing",
				info.fs_type
			)),
		)
	} else if !clone_ok || !shared_verified {
		(
			CaptureEngine::Content,
			Some(format!(
				"filesystem '{}' does not support reflink block sharing; using content diffing",
				info.fs_type
			)),
		)
	} else {
		(
			CaptureEngine::Content,
			Some(format!(
				"filesystem '{}' is not an allowlisted CoW filesystem (XFS/btrfs); using content diffing",
				info.fs_type
			)),
		)
	};

	Ok(CapabilityReport {
		platform: "linux".to_string(),
		fs_type: info.fs_type.to_string(),
		block_map: fiemap_ok,
		whole_file_clone: clone_ok,
		range_clone: safe_fs && clone_ok && shared_verified,
		block_size: BLOCK_SIZE,
		cluster_size: info.block_size,
		recommended_engine,
		reason,
	})
}

/// Creates a `.bdiff` using Linux FIEMAP extent comparison and `copy_file_range` (metadata-only on XFS/btrfs).
pub fn create_diff_metadata(
	bdiff_output: &Path,
	target_path: &Path,
	base_path: Option<&Path>,
) -> Result<CreateResult, BlockdiffError> {
	let mut target = File::open(target_path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open target file '{}'", target_path.display()), err)
	})?;
	let target_meta = target.metadata().map_err(|err| {
		BlockdiffError::io(format!("Failed to stat '{}'", target_path.display()), err)
	})?;
	let target_size = target_meta.len();
	if target_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("target file size exceeds i64::MAX"));
	}

	let target_fs = statfs_fd(target.as_raw_fd(), target_path)?;
	if !is_safe_cow_fs(target_fs.magic) {
		return Err(BlockdiffError::unsupported(format!(
			"metadata-only blockdiff requires native XFS (reflink=1) or btrfs, found '{}'",
			target_fs.fs_type
		)));
	}
	check_not_xfs_realtime(&target, target_path, target_fs.magic)?;

	let target_raw = read_raw_fiemap(&target, target_path)?;
	check_unsafe_fiemap_flags(&target_raw, target_size)?;
	let target_extents = raw_to_extents(&target_raw);

	let (base_size, base_extents, shared_extents_found) = if let Some(bp) = base_path {
		let base = File::open(bp).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", bp.display()), err)
		})?;
		let base_meta = base.metadata().map_err(|err| {
			BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
		})?;
		// Bug U5 fix: physical addresses are only comparable on the same device.
		if base_meta.dev() != target_meta.dev() {
			return Err(BlockdiffError::unsupported(
				"target and base files are on different devices; physical extent offsets are not comparable",
			));
		}
		let base_fs = statfs_fd(base.as_raw_fd(), bp)?;
		if !is_safe_cow_fs(base_fs.magic) {
			return Err(BlockdiffError::unsupported(format!(
				"base file is on '{}', not native XFS or btrfs",
				base_fs.fs_type
			)));
		}
		check_not_xfs_realtime(&base, bp, base_fs.magic)?;
		let b_size = base_meta.len();
		if b_size > i64::MAX as u64 {
			return Err(BlockdiffError::invalid_input("base file size exceeds i64::MAX"));
		}
		let base_raw = read_raw_fiemap(&base, bp)?;
		check_unsafe_fiemap_flags(&base_raw, b_size)?;
		let b_exts = raw_to_extents(&base_raw);
		let any_shared = target_extents.iter().any(|e| e.shared) && b_exts.iter().any(|e| e.shared);
		(b_size, Some(b_exts), any_shared)
	} else {
		(0, None, false)
	};

	let diff_ranges = diff_ranges(&target_extents, base_extents.as_deref(), target_size, base_size)?;
	let header = BDiffHeader::new(target_size, base_size, diff_ranges);
	let header_bytes = serialize_header(&header)?;
	let diff_data_bytes = header.total_diff_bytes()?;
	let bdiff_file_bytes = (header_bytes.len() as u64)
		.checked_add(diff_data_bytes)
		.ok_or_else(|| BlockdiffError::corrupt("bdiff file size overflows u64"))?;

	let mut temp = TempOutput::create_next_to(bdiff_output, "create")?;
	temp.file_mut().write_all(&header_bytes).map_err(|err| {
		BlockdiffError::io(
			format!("Failed to write bdiff header to '{}'", temp.path().display()),
			err,
		)
	})?;

	let mut out_offset = header_bytes.len() as u64;
	let temp_path = temp.path().to_path_buf();
	for range in &header.ranges {
		copy_range(
			&mut target,
			target_path,
			Some(range.logical_offset),
			temp.file_mut(),
			&temp_path,
			Some(out_offset),
			range.length,
		)?;
		out_offset += range.length;
	}

	temp.persist(bdiff_output)?;

	Ok(CreateResult {
		engine: CaptureEngine::MetadataOnly,
		target_size,
		base_size,
		range_count: header.ranges.len(),
		diff_data_bytes,
		bdiff_file_bytes,
		shared_extents_found,
		fallback_reason: None,
		bdiff_sha256: None,
	})
}

/// Applies a `.bdiff` on Linux using `FICLONE`/`copy_file_range` (zero-copy reflink on XFS/btrfs)
/// into a fresh crash-atomic temporary file, then renames into place.
pub fn apply_diff_linux(options: &ApplyOptions<'_>) -> Result<ApplyResult, BlockdiffError> {
	let mut diff_in = File::open(options.bdiff_input).map_err(|err| {
		BlockdiffError::io(
			format!("Failed to open bdiff file '{}'", options.bdiff_input.display()),
			err,
		)
	})?;
	let (header, data_start, _file_len) =
		read_and_validate_header(&mut diff_in, options.bdiff_input)?;
	let diff_data_bytes = header.total_diff_bytes()?;

	check_no_base_allowed(
		options.base_file,
		options.expected_base_sha256,
		header.base_size,
		options.allow_no_base,
	)?;

	let mut temp = TempOutput::create_next_to(options.target_file, "apply")?;
	let temp_path = temp.path().to_path_buf();
	let mut used_reflink = false;

	if let Some(base_path) = options.base_file {
		let mut base = File::open(base_path).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", base_path.display()), err)
		})?;
		// Clone or copy into our private O_EXCL temp FIRST, then verify size + SHA-256 on the
		// private copy itself (eliminates verify-then-clone TOCTOU, finding A1).
		if ficlone(&base, temp.file()).is_ok() {
			used_reflink = true;
			verify_temp_base(
				temp.file_mut(),
				&temp_path,
				header.base_size,
				options.expected_base_sha256,
			)?;
		} else if options.expected_base_sha256.is_some() {
			let mut buf = vec![0u8; 256 * 1024];
			copy_and_verify_base(
				&mut base,
				base_path,
				temp.file_mut(),
				&temp_path,
				header.base_size,
				options.expected_base_sha256,
				&mut buf,
			)?;
		} else {
			let actual_size = base
				.metadata()
				.map_err(|err| {
					BlockdiffError::io(
						format!("Failed to stat base file '{}'", base_path.display()),
						err,
					)
				})?
				.len();
			if actual_size != header.base_size {
				return Err(BlockdiffError::BaseSizeMismatch {
					expected: header.base_size,
					actual: actual_size,
				});
			}
			let copy_len = header.base_size.min(header.target_size);
			if copy_len > 0 {
				copy_range(
					&mut base,
					base_path,
					Some(0),
					temp.file_mut(),
					&temp_path,
					Some(0),
					copy_len,
				)?;
			}
		}
	}

	// Unconditionally set exact target length (bug B3 fix).
	temp.file().set_len(header.target_size).map_err(|err| {
		BlockdiffError::io(format!("Failed to size temporary target '{}'", temp_path.display()), err)
	})?;

	let mut in_offset = data_start;
	for range in &header.ranges {
		copy_range(
			&mut diff_in,
			options.bdiff_input,
			Some(in_offset),
			temp.file_mut(),
			&temp_path,
			Some(range.logical_offset),
			range.length,
		)?;
		in_offset += range.length;
	}

	temp.persist(options.target_file)?;

	Ok(ApplyResult {
		target_size: header.target_size,
		base_size: header.base_size,
		range_count: header.ranges.len(),
		diff_data_bytes,
		used_reflink,
	})
}

pub fn view_file_extents(path: &Path) -> Result<Vec<FileExtent>, BlockdiffError> {
	let file = File::open(path)
		.map_err(|err| BlockdiffError::io(format!("Failed to open '{}'", path.display()), err))?;
	let raw = read_raw_fiemap(&file, path)?;
	Ok(raw
		.into_iter()
		.map(|e| FileExtent {
			logical_offset: e.fe_logical,
			physical_offset: e.fe_physical,
			length: e.fe_length,
			shared: (e.fe_flags & FIEMAP_EXTENT_SHARED) != 0,
			flags: format_fiemap_flags(e.fe_flags),
		})
		.collect())
}
