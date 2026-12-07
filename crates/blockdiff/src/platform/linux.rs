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

use std::collections::HashMap;
use std::ffi::CString;
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use crate::atomic_file::{TempOutput, file_permission_mode, sync_file_all};
use crate::diff::{Extent, diff_ranges};
use crate::error::BlockdiffError;
use crate::format::{BDiffHeader, BLOCK_SIZE, RangeBudget, coalesce_ranges, serialize_header};
use crate::platform::content::{
	check_no_base_allowed, copy_and_verify_base, copy_exact_at, read_and_validate_header,
	verify_temp_base,
};
use crate::platform::{
	CapabilityReport, CaptureEngine, EngineRequest, FileExtent, ProbeFacts, TargetOs, select_engine,
};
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
const SMB2_MAGIC_NUMBER: i64 = 0xFE53_4D42;
const CIFS_MAGIC_NUMBER: i64 = 0xFF53_4D42;
const NFS_SUPER_MAGIC: i64 = 0x6969;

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
		SMB2_MAGIC_NUMBER => "smb2",
		CIFS_MAGIC_NUMBER => "cifs",
		NFS_SUPER_MAGIC => "nfs",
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
	// After `sync_file_all` + `FIEMAP_FLAG_SYNC`, `FIEMAP_EXTENT_UNWRITTEN` reads strictly as zeros
	// on Linux XFS/btrfs/ext4 and is handled as zero bytes in `raw_to_extents` (not refused here),
	// while every other unsafe flag (including combined `UNWRITTEN | DELALLOC`) remains refused.
	const UNSAFE_FLAGS: [(u32, &str, &str); 8] = [
		(FIEMAP_EXTENT_DELALLOC, "DELALLOC", "File has pending delayed allocations after fsync"),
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

/// Converts validated FIEMAP extents to logical `Extent`s for `diff_ranges`.
///
/// Extents marked `FIEMAP_EXTENT_UNWRITTEN` (already fsynced and checked against all other unsafe
/// flags) read as zeros and are omitted just like sparse holes, so:
/// - target unwritten over base data -> range emitted (zeros copied into `.bdiff`, zeroing base);
/// - target data over base unwritten -> range emitted (target bytes copied into `.bdiff`);
/// - both unwritten or hole -> equal zeros, nothing emitted.
fn raw_to_extents(raw: &[RawFiemapExtent]) -> Vec<Extent> {
	raw.iter()
		.filter(|e| (e.fe_flags & FIEMAP_EXTENT_UNWRITTEN) == 0)
		.map(|e| Extent {
			logical_offset: e.fe_logical,
			physical_offset: e.fe_physical,
			length: e.fe_length,
			shared: (e.fe_flags & FIEMAP_EXTENT_SHARED) != 0,
		})
		.collect()
}

fn share_extent_at_same_offset(target: &[Extent], base: &[Extent], limit: u64) -> bool {
	let mut ti = 0;
	let mut bi = 0;
	while let (Some(t), Some(b)) = (target.get(ti), base.get(bi)) {
		let start = t.logical_offset.max(b.logical_offset);
		if start >= limit {
			break;
		}
		let target_end = t.logical_offset.saturating_add(t.length);
		let base_end = b.logical_offset.saturating_add(b.length);
		if t.shared
			&& b.shared
			&& start < target_end.min(base_end)
			&& t.physical_offset.checked_add(start - t.logical_offset).is_some_and(|phys| {
				Some(phys) == b.physical_offset.checked_add(start - b.logical_offset)
			}) {
			return true;
		}
		if target_end <= base_end {
			ti += 1;
		} else {
			bi += 1;
		}
	}
	false
}

fn ficlone(src: &File, dst: &File) -> io::Result<()> {
	// SAFETY: Both descriptors are valid open files; FICLONE takes src_fd by value.
	let rc = unsafe { libc::ioctl(dst.as_raw_fd(), FICLONE as _, src.as_raw_fd() as libc::c_int) };
	if rc == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// Copies `length` bytes using `copy_file_range(2)` (which performs CoW reflink on XFS/btrfs
/// when offsets and lengths are block-aligned on the same filesystem), retrying `EINTR` and
/// falling back to buffered copy on cross-device (`EXDEV`) or `ENOSYS`/`EOPNOTSUPP`. Both read
/// `src` at `src_offset` without its cursor, which another holder of the descriptor may move.
fn copy_range(
	src: &File,
	src_path: &Path,
	mut src_offset: u64,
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

		let mut off_in_val = i64::try_from(src_offset)
			.map_err(|_| BlockdiffError::corrupt("source offset exceeds i64::MAX"))?;
		let mut off_out_val = match dst_offset {
			Some(off) => i64::try_from(off)
				.map_err(|_| BlockdiffError::corrupt("destination offset exceeds i64::MAX"))?,
			None => 0,
		};
		let off_in_ptr = &mut off_in_val as *mut libc::off64_t;
		let off_out_ptr = if dst_offset.is_some() {
			&mut off_out_val as *mut libc::off64_t
		} else {
			std::ptr::null_mut()
		};

		// SAFETY: Both fds are valid open files; `off_in_ptr` is valid, `off_out_ptr` valid or null.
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
				if let Some(off) = dst_offset {
					dst.seek(SeekFrom::Start(off)).map_err(|e| {
						BlockdiffError::io(format!("Failed to seek '{}'", dst_path.display()), e)
					})?;
				}
				let mut buf = vec![0u8; 256 * 1024];
				return copy_exact_at(src, src_path, src_offset, dst, dst_path, remaining, &mut buf);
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
		src_offset = u64::try_from(off_in_val).expect("updated offset is non-negative");
		if dst_offset.is_some() {
			dst_offset = Some(u64::try_from(off_out_val).expect("updated offset is non-negative"));
		}
	}

	Ok(())
}

fn probe_dir_uncached(dir: &Path, fs_magic: i64) -> Option<ProbeFacts> {
	if !is_safe_cow_fs(fs_magic) {
		return Some(ProbeFacts::default());
	}
	let probe_anchor = dir.join(".blockdiff-probe");
	let probe_len = BLOCK_SIZE * 2;
	let mut src = TempOutput::create_next_to(&probe_anchor, "probe-src").ok()?;
	src.file_mut().write_all(&[0x5Au8; (BLOCK_SIZE * 2) as usize]).ok()?;
	sync_file_all(src.file(), src.path()).ok()?;

	let src_raw = read_raw_fiemap(src.file(), src.path());
	let block_map = matches!(&src_raw, Ok(exts) if !exts.is_empty() && check_unsafe_fiemap_flags(exts, probe_len).is_ok());

	let mut dst = TempOutput::create_next_to(&probe_anchor, "probe-dst").ok()?;
	let clone_ok = ficlone(src.file(), dst.file()).is_ok();
	let mut shared_verified = false;
	let mut rewrite_verified = false;

	if block_map && clone_ok {
		let _ = (|| -> Option<()> {
			sync_file_all(dst.file(), dst.path()).ok()?;
			// Step 1: pristine clone must have zero differing ranges against src.
			let s1 = read_raw_fiemap(src.file(), src.path()).ok()?;
			check_unsafe_fiemap_flags(&s1, probe_len).ok()?;
			let d1 = read_raw_fiemap(dst.file(), dst.path()).ok()?;
			check_unsafe_fiemap_flags(&d1, probe_len).ok()?;
			let r1 =
				diff_ranges(&raw_to_extents(&d1), Some(&raw_to_extents(&s1)), probe_len, probe_len)
					.ok()?;
			if !r1.is_empty() {
				return None;
			}
			shared_verified = true;

			// Step 2: overwrite block 1 [4096, 8192) of dst, sync, and verify exact divergence.
			dst.file_mut().seek(SeekFrom::Start(BLOCK_SIZE)).ok()?;
			dst.file_mut().write_all(&[0xA5u8; BLOCK_SIZE as usize]).ok()?;
			sync_file_all(dst.file(), dst.path()).ok()?;

			let s2 = read_raw_fiemap(src.file(), src.path()).ok()?;
			check_unsafe_fiemap_flags(&s2, probe_len).ok()?;
			let d2 = read_raw_fiemap(dst.file(), dst.path()).ok()?;
			check_unsafe_fiemap_flags(&d2, probe_len).ok()?;
			let r2 =
				diff_ranges(&raw_to_extents(&d2), Some(&raw_to_extents(&s2)), probe_len, probe_len)
					.ok()?;
			rewrite_verified =
				r2 == vec![crate::format::DiffRange { logical_offset: BLOCK_SIZE, length: BLOCK_SIZE }];
			Some(())
		})();
	}

	Some(ProbeFacts { block_map, clone_ok, shared_verified, rewrite_verified })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CowProbeOutcome {
	Measured(ProbeFacts),
	NotWritable,
}

type ProbeCache = Mutex<HashMap<(u64, i64), ProbeFacts>>;

fn global_probe_cache() -> &'static ProbeCache {
	static CACHE: OnceLock<ProbeCache> = OnceLock::new();
	CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Self-proving CoW divergence probe cached per `(st_dev, fs_magic)`: clones a 2-block (8 KiB)
/// file, verifies 0 diff ranges, overwrites block 1, syncs, re-reads both FIEMAPs, and requires
/// `diff_ranges` to return exactly `[4096, 8192)`.
///
/// Only runs on allowlisted CoW filesystems (`xfs`, `btrfs`). If `dir` is not writable (for
/// example mode `0555`), returns `CowProbeOutcome::NotWritable` without poisoning the device
/// cache so callers fall back cleanly to the content engine with an accurate reason.
fn probe_device_cow_divergence(
	dir: &Path,
	dev: u64,
	fs_magic: i64,
	cache: &ProbeCache,
) -> CowProbeOutcome {
	if !is_safe_cow_fs(fs_magic) {
		return CowProbeOutcome::Measured(ProbeFacts::default());
	}
	if let Ok(guard) = cache.lock()
		&& let Some(&known) = guard.get(&(dev, fs_magic))
	{
		return CowProbeOutcome::Measured(known);
	}

	let Some(facts) = probe_dir_uncached(dir, fs_magic) else {
		return CowProbeOutcome::NotWritable;
	};
	if let Ok(mut guard) = cache.lock() {
		guard.insert((dev, fs_magic), facts);
	}
	CowProbeOutcome::Measured(facts)
}

#[cfg(test)]
pub(crate) fn probe_dir_uncached_for_test(dir: &Path) -> Option<ProbeFacts> {
	probe_dir_uncached(dir, XFS_SUPER_MAGIC)
}

fn probe_with_cache(dir: &Path, cache: &ProbeCache) -> Result<CapabilityReport, BlockdiffError> {
	let info = statfs_path(dir)?;
	let dir_dev = std::fs::metadata(dir)
		.map_err(|e| BlockdiffError::io(format!("Failed to stat '{}'", dir.display()), e))?
		.dev();
	let outcome = probe_device_cow_divergence(dir, dir_dev, info.magic, cache);
	let (facts, probe_not_writable) = match outcome {
		CowProbeOutcome::Measured(f) => (f, false),
		CowProbeOutcome::NotWritable => (ProbeFacts::default(), true),
	};
	let (recommended_engine, mut reason) =
		select_engine(TargetOs::Linux, info.fs_type, &facts, EngineRequest::Auto)?;
	if probe_not_writable {
		reason = Some(format!(
			"could not run the reflink probe in '{}' (not writable); using content diffing",
			dir.display()
		));
	}

	Ok(CapabilityReport {
		platform: "linux".to_string(),
		fs_type: info.fs_type.to_string(),
		block_map: facts.block_map,
		whole_file_clone: facts.clone_ok,
		range_clone: recommended_engine == CaptureEngine::MetadataOnly,
		block_size: BLOCK_SIZE,
		cluster_size: info.block_size,
		recommended_engine,
		reason,
	})
}

/// Probes FIEMAP, FICLONE, and CoW block-divergence semantics on `dir`.
pub fn probe(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	probe_with_cache(dir, global_probe_cache())
}

#[cfg(test)]
pub(crate) fn probe_cold_for_test(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	probe_with_cache(dir, &Mutex::new(HashMap::new()))
}

/// Hole-aware sparse copy on Linux using `lseek(SEEK_DATA / SEEK_HOLE)` so a large sparse base
/// copies only its allocated data extents on non-reflink filesystems (ext4, tmpfs, XFS reflink=0)
/// instead of materializing gigabytes of zeros.
fn copy_base_sparse_linux(
	src: &mut File,
	src_path: &Path,
	dst: &mut File,
	dst_path: &Path,
	copy_len: u64,
) -> Result<(), BlockdiffError> {
	if copy_len == 0 {
		return Ok(());
	}
	if !crate::platform::content::prepare_linux_seek_data(src) {
		return copy_range(src, src_path, 0, dst, dst_path, Some(0), copy_len);
	}
	let src_fd = src.as_raw_fd();
	let limit = i64::try_from(copy_len)
		.map_err(|_| BlockdiffError::corrupt("copy length exceeds i64::MAX"))?;
	let mut pos: i64 = 0;

	while pos < limit {
		// SAFETY: `src_fd` is open and `SEEK_DATA` is a valid Linux lseek whence value.
		let data_start = unsafe { libc::lseek64(src_fd, pos, libc::SEEK_DATA) };
		if data_start < 0 {
			let err = io::Error::last_os_error();
			if err.raw_os_error() == Some(libc::ENXIO) {
				// No more data extents before EOF; remaining bytes stay sparse zeros.
				break;
			}
			// Filesystem does not support SEEK_DATA: fall back to contiguous copy from `pos`.
			let rem = u64::try_from(limit - pos).expect("positive remaining");
			let u_pos = u64::try_from(pos).expect("non-negative pos");
			return copy_range(src, src_path, u_pos, dst, dst_path, Some(u_pos), rem);
		}
		if data_start >= limit {
			break;
		}
		// SAFETY: `src_fd` is open and `SEEK_HOLE` finds the end of this contiguous data run.
		let hole_start = unsafe { libc::lseek64(src_fd, data_start, libc::SEEK_HOLE) };
		let run_end = if hole_start < 0 || hole_start > limit { limit } else { hole_start };
		if run_end > data_start {
			let run_off = u64::try_from(data_start).expect("non-negative data_start");
			let run_len = u64::try_from(run_end - data_start).expect("positive run_len");
			copy_range(src, src_path, run_off, dst, dst_path, Some(run_off), run_len)?;
		}
		pos = run_end;
	}
	Ok(())
}

/// Creates a `.bdiff` using Linux FIEMAP extent comparison and `copy_file_range` (metadata-only on XFS/btrfs).
///
/// When `require_shared_with_base` is true (used by `--engine auto`), returns `Unsupported` when a
/// non-empty base file shares zero CoW extents with the target (such as XFS `reflink=0` or a
/// separate copy), so `auto` falls back to compact 4 KiB content diffing instead of emitting the
/// whole target file.
#[allow(clippy::too_many_arguments)]
pub fn create_diff_metadata(
	bdiff_output: &Path,
	target_path: &Path,
	base_path: Option<&Path>,
	require_shared_with_base: bool,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_metadata_with_base(
		bdiff_output,
		target_path,
		base_path.map(crate::DiffBase::Path),
		require_shared_with_base,
		verify,
		max_target_bytes,
		range_budget,
	)
}

#[allow(clippy::too_many_arguments)]
pub fn create_diff_metadata_with_base(
	bdiff_output: &Path,
	target_path: &Path,
	base: Option<crate::DiffBase<'_>>,
	require_shared_with_base: bool,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	let mut target = File::open(target_path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open target file '{}'", target_path.display()), err)
	})?;
	create_diff_metadata_from_file_with_cache(
		bdiff_output,
		&mut target,
		target_path,
		false,
		base,
		require_shared_with_base,
		verify,
		max_target_bytes,
		range_budget,
		global_probe_cache(),
	)
}

/// Same as [`create_diff_metadata`], operating on an already-open `target` descriptor without
/// reopening any path (safe for read-only root-owned clones received over `SCM_RIGHTS`).
#[allow(clippy::too_many_arguments)]
pub fn create_diff_metadata_from_file(
	bdiff_output: &Path,
	target: &mut File,
	target_label: &Path,
	is_fd_only: bool,
	base_path: Option<&Path>,
	require_shared_with_base: bool,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_metadata_from_file_with_base(
		bdiff_output,
		target,
		target_label,
		is_fd_only,
		base_path.map(crate::DiffBase::Path),
		require_shared_with_base,
		verify,
		max_target_bytes,
		range_budget,
	)
}

#[allow(clippy::too_many_arguments)]
pub fn create_diff_metadata_from_file_with_base(
	bdiff_output: &Path,
	target: &mut File,
	target_label: &Path,
	is_fd_only: bool,
	base: Option<crate::DiffBase<'_>>,
	require_shared_with_base: bool,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_metadata_from_file_with_cache(
		bdiff_output,
		target,
		target_label,
		is_fd_only,
		base,
		require_shared_with_base,
		verify,
		max_target_bytes,
		range_budget,
		global_probe_cache(),
	)
}

/// Measures the `.bdiff` [`create_diff_metadata_from_file`] would write for `target` against `base`, from the two
/// files' extent maps alone: nothing is read from either file and nothing is written. Needs Linux XFS (`reflink=1`) or
/// btrfs, as the metadata-only engine does; holes and a size change count as changed.
pub fn measure_diff_metadata_with_base(
	target: &mut File,
	target_label: &Path,
	is_fd_only: bool,
	base: crate::DiffBase<'_>,
) -> Result<crate::MeasureResult, BlockdiffError> {
	let plan = plan_diff_metadata(
		target,
		target_label,
		is_fd_only,
		Some(base),
		false,
		None,
		None,
		global_probe_cache(),
	)?;
	Ok(crate::MeasureResult {
		target_size: plan.target_size,
		base_size: plan.base_size,
		range_count: plan.header.ranges.len(),
		diff_data_bytes: plan.header.total_diff_bytes()?,
		shared_extents_found: plan.shared_extents_found,
	})
}

#[cfg(test)]
pub(crate) fn create_diff_metadata_cold_for_test(
	bdiff_output: &Path,
	target_path: &Path,
	base_path: Option<&Path>,
	require_shared_with_base: bool,
	verify: bool,
) -> Result<CreateResult, BlockdiffError> {
	let mut target = File::open(target_path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open target file '{}'", target_path.display()), err)
	})?;
	create_diff_metadata_from_file_with_cache(
		bdiff_output,
		&mut target,
		target_path,
		false,
		base_path.map(crate::DiffBase::Path),
		require_shared_with_base,
		verify,
		None,
		None,
		&Mutex::new(HashMap::new()),
	)
}

/// What the metadata-only engine finds for one target against one base, from their extent maps alone: the ranges a
/// `.bdiff` must carry, before anything is written.
struct MetadataDiffPlan {
	target_size: u64,
	base_size: u64,
	header: BDiffHeader,
	shared_extents_found: bool,
}

/// Plans a metadata-only `.bdiff`: probes the file system, reads both files' FIEMAP maps (with `FIEMAP_FLAG_SYNC`)
/// and compares physical extents. `output_dir`, when given, is one more place on the same device to run the reflink
/// probe in.
#[allow(clippy::too_many_arguments)]
fn plan_diff_metadata(
	target: &mut File,
	target_path: &Path,
	is_fd_only: bool,
	base: Option<crate::DiffBase<'_>>,
	require_shared_with_base: bool,
	max_target_bytes: Option<u64>,
	output_dir: Option<&Path>,
	cache: &ProbeCache,
) -> Result<MetadataDiffPlan, BlockdiffError> {
	let target_meta = target.metadata().map_err(|err| {
		BlockdiffError::io(format!("Failed to stat '{}'", target_path.display()), err)
	})?;
	if !target_meta.is_file() {
		return Err(BlockdiffError::invalid_input(format!(
			"target '{}' is not a regular file",
			target_path.display()
		)));
	}
	let target_size = target_meta.len();
	if target_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("target file size exceeds i64::MAX"));
	}
	// The diff reads the target only up to this size, and only with positioned reads, so a limit
	// checked here bounds every read even while another holder of the descriptor moves its cursor.
	BlockdiffError::check_target_size(target_size, max_target_bytes)?;

	let target_fs = statfs_fd(target.as_raw_fd(), target_path)?;
	let check_metadata = |facts: &ProbeFacts| {
		select_engine(TargetOs::Linux, target_fs.fs_type, facts, EngineRequest::MetadataOnly).map_err(
			|err| {
				if require_shared_with_base {
					err
				} else {
					BlockdiffError::unsupported(format!(
						"filesystem '{}': metadata-only requires Linux XFS (reflink=1) or btrfs; use --engine auto",
						target_fs.fs_type
					))
				}
			},
		)
	};
	if !is_safe_cow_fs(target_fs.magic) {
		check_metadata(&ProbeFacts::default())?;
	}
	let dir = crate::atomic_file::parent_dir_of(target_path);
	let mut outcome = if is_fd_only {
		CowProbeOutcome::NotWritable
	} else {
		probe_device_cow_divergence(dir, target_meta.dev(), target_fs.magic, cache)
	};
	// If the target lives on a read-only mount/directory (or was supplied as an fd only) while the
	// output or base directory is writable on the same filesystem device, probe there instead.
	if !matches!(outcome, CowProbeOutcome::Measured(f) if f.rewrite_verified)
		&& let Some(out_dir) = output_dir
		&& let Ok(out_meta) = std::fs::metadata(out_dir)
		&& out_meta.dev() == target_meta.dev()
	{
		outcome = probe_device_cow_divergence(out_dir, target_meta.dev(), target_fs.magic, cache);
	}
	let base_probe_path = match &base {
		Some(crate::DiffBase::Path(bp)) => Some(*bp),
		Some(crate::DiffBase::File(_, label)) => Some(*label),
		None => None,
	};
	if !matches!(outcome, CowProbeOutcome::Measured(f) if f.rewrite_verified)
		&& let Some(bp) = base_probe_path
	{
		let base_dir = crate::atomic_file::parent_dir_of(bp);
		if let Ok(base_dir_meta) = std::fs::metadata(base_dir)
			&& base_dir_meta.dev() == target_meta.dev()
		{
			outcome = probe_device_cow_divergence(base_dir, target_meta.dev(), target_fs.magic, cache);
		}
	}
	let facts = match outcome {
		CowProbeOutcome::Measured(f) => f,
		CowProbeOutcome::NotWritable => {
			return Err(BlockdiffError::unsupported(format!(
				"could not run the reflink probe in '{}' (not writable)",
				dir.display()
			)));
		},
	};
	check_metadata(&facts)?;
	check_not_xfs_realtime(target, target_path, target_fs.magic)?;

	let target_raw = read_raw_fiemap(target, target_path)?;
	check_unsafe_fiemap_flags(&target_raw, target_size)?;
	let target_extents = raw_to_extents(&target_raw);

	let (base_size, base_extents, shared_extents_found) = if let Some(base_src) = base {
		let owned_base: File;
		let (base_ref, bp): (&File, &Path) = match base_src {
			crate::DiffBase::Path(p) => {
				owned_base = File::open(p).map_err(|err| {
					BlockdiffError::io(format!("Failed to open base file '{}'", p.display()), err)
				})?;
				(&owned_base, p)
			},
			crate::DiffBase::File(f, label) => (f, label),
		};
		let base_meta = base_ref.metadata().map_err(|err| {
			BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
		})?;
		if !base_meta.is_file() {
			return Err(BlockdiffError::invalid_input(format!(
				"base '{}' is not a regular file",
				bp.display()
			)));
		}
		// Physical addresses are comparable only on the same device.
		if base_meta.dev() != target_meta.dev() {
			return Err(BlockdiffError::unsupported(
				"target and base files are on different devices; physical extent offsets are not comparable",
			));
		}
		let base_fs = statfs_fd(base_ref.as_raw_fd(), bp)?;
		if !is_safe_cow_fs(base_fs.magic) {
			return Err(BlockdiffError::unsupported(format!(
				"base file is on '{}', not native XFS or btrfs",
				base_fs.fs_type
			)));
		}
		check_not_xfs_realtime(base_ref, bp, base_fs.magic)?;
		let b_size = base_meta.len();
		if b_size > i64::MAX as u64 {
			return Err(BlockdiffError::invalid_input("base file size exceeds i64::MAX"));
		}
		let base_raw = read_raw_fiemap(base_ref, bp)?;
		check_unsafe_fiemap_flags(&base_raw, b_size)?;
		let b_exts = raw_to_extents(&base_raw);
		let any_shared =
			share_extent_at_same_offset(&target_extents, &b_exts, target_size.min(b_size));
		let both_all_zero = target_extents.is_empty() && b_exts.is_empty();
		if require_shared_with_base && !any_shared && !both_all_zero && target_size > 0 && b_size > 0
		{
			return Err(BlockdiffError::unsupported(
				"no shared CoW extents between target and base (for example reflink=0 or separate copy); using content diffing",
			));
		}
		(b_size, Some(b_exts), any_shared)
	} else {
		(0, None, false)
	};

	let diff_ranges = diff_ranges(&target_extents, base_extents.as_deref(), target_size, base_size)?;
	let header = BDiffHeader::new(target_size, base_size, diff_ranges);
	Ok(MetadataDiffPlan { target_size, base_size, header, shared_extents_found })
}

#[allow(clippy::too_many_arguments)]
fn create_diff_metadata_from_file_with_cache(
	bdiff_output: &Path,
	target: &mut File,
	target_path: &Path,
	is_fd_only: bool,
	base: Option<crate::DiffBase<'_>>,
	require_shared_with_base: bool,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
	cache: &ProbeCache,
) -> Result<CreateResult, BlockdiffError> {
	let MetadataDiffPlan { target_size, base_size, header, shared_extents_found } =
		plan_diff_metadata(
			target,
			target_path,
			is_fd_only,
			base,
			require_shared_with_base,
			max_target_bytes,
			Some(crate::atomic_file::parent_dir_of(bdiff_output)),
			cache,
		)?;
	// Merged gaps are copied from the target with positioned reads, within the size checked above.
	let header = match &range_budget {
		Some(budget) => {
			BDiffHeader::new(target_size, base_size, coalesce_ranges(header.ranges, budget))
		},
		None => header,
	};
	let header_bytes = serialize_header(&header)?;
	let diff_data_bytes = header.total_diff_bytes()?;
	let bdiff_file_bytes = (header_bytes.len() as u64)
		.checked_add(diff_data_bytes)
		.ok_or_else(|| BlockdiffError::corrupt("bdiff file size overflows u64"))?;

	let target_mode = if is_fd_only { None } else { file_permission_mode(target) };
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
			target,
			target_path,
			range.logical_offset,
			temp.file_mut(),
			&temp_path,
			Some(out_offset),
			range.length,
		)?;
		out_offset += range.length;
	}

	let bdiff_sha256 = temp.persist_with_mode(bdiff_output, target_mode, verify)?;

	Ok(CreateResult {
		engine: CaptureEngine::MetadataOnly,
		target_size,
		base_size,
		range_count: header.ranges.len(),
		diff_data_bytes,
		bdiff_file_bytes,
		shared_extents_found,
		fallback_reason: None,
		bdiff_sha256,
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
		header.target_size,
		options.allow_no_base,
	)?;

	let mut temp = TempOutput::create_next_to(options.target_file, "apply")?;
	let temp_path = temp.path().to_path_buf();
	let mut used_reflink = false;

	let mut base_mode = None;
	if let Some(base_path) = options.base_file {
		let mut base = File::open(base_path).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", base_path.display()), err)
		})?;
		base_mode = file_permission_mode(&base);
		// Clone or copy into our private temp file first, then verify size and SHA-256 on that
		// private copy so a concurrent swap at `base_path` cannot bypass verification.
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
				copy_base_sparse_linux(&mut base, base_path, temp.file_mut(), &temp_path, copy_len)?;
			}
		}
	}

	// Unconditionally set exact target length to handle shrink, grow, and sparse initialization.
	temp.file().set_len(header.target_size).map_err(|err| {
		BlockdiffError::io(format!("Failed to size temporary target '{}'", temp_path.display()), err)
	})?;

	let mut in_offset = data_start;
	for range in &header.ranges {
		copy_range(
			&diff_in,
			options.bdiff_input,
			in_offset,
			temp.file_mut(),
			&temp_path,
			Some(range.logical_offset),
			range.length,
		)?;
		in_offset += range.length;
	}

	let target_sha256 = temp.persist_with_mode(options.target_file, base_mode, options.verify)?;

	Ok(ApplyResult {
		target_size: header.target_size,
		base_size: header.base_size,
		range_count: header.ranges.len(),
		diff_data_bytes,
		used_reflink,
		target_sha256,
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

#[cfg(test)]
mod tests {
	use super::{
		BLOCK_SIZE, FIEMAP_EXTENT_DATA_INLINE, FIEMAP_EXTENT_DELALLOC, FIEMAP_EXTENT_LAST,
		FIEMAP_EXTENT_SHARED, FIEMAP_EXTENT_UNWRITTEN, RawFiemapExtent, check_unsafe_fiemap_flags,
		fs_info_from_statfs, raw_to_extents, share_extent_at_same_offset,
	};
	use crate::diff::Extent;
	use crate::error::BlockdiffError;

	fn shared(logical_offset: u64, physical_offset: u64, length: u64) -> Extent {
		Extent { logical_offset, physical_offset, length, shared: true }
	}

	fn raw(fe_logical: u64, fe_physical: u64, fe_length: u64, fe_flags: u32) -> RawFiemapExtent {
		RawFiemapExtent { fe_logical, fe_physical, fe_length, fe_flags, ..RawFiemapExtent::ZERO }
	}

	#[test]
	fn two_files_share_an_extent_when_one_offset_maps_to_one_physical_block_in_both() {
		// The same physical block, at the same file offset.
		assert!(share_extent_at_same_offset(
			&[shared(0, 4096, 8192)],
			&[shared(0, 4096, 8192)],
			u64::MAX
		));
		// Extents that start at different offsets but map offset 4096 to the same block, either way round.
		assert!(share_extent_at_same_offset(
			&[shared(4096, 8192, 8192)],
			&[shared(0, 4096, 16384)],
			u64::MAX
		));
		assert!(share_extent_at_same_offset(
			&[shared(0, 4096, 16384)],
			&[shared(4096, 8192, 8192)],
			u64::MAX
		));
		// Found past a first pair of extents that don't share, whichever file's extent ends first.
		assert!(share_extent_at_same_offset(
			&[shared(0, 100 * 4096, 2 * 4096), shared(2 * 4096, 50 * 4096, 4096)],
			&[shared(0, 900 * 4096, 4096), shared(4096, 101 * 4096, 4096)],
			u64::MAX,
		));
		assert!(share_extent_at_same_offset(
			&[shared(0, 900 * 4096, 4096), shared(4096, 101 * 4096, 4096)],
			&[shared(0, 100 * 4096, 2 * 4096), shared(2 * 4096, 50 * 4096, 4096)],
			u64::MAX,
		));
	}

	#[test]
	fn two_files_share_no_extent_when_the_blocks_differ_or_aren_t_marked_shared() {
		assert!(!share_extent_at_same_offset(
			&[shared(0, 4096, 8192)],
			&[shared(0, 8192, 8192)],
			u64::MAX
		));
		assert!(!share_extent_at_same_offset(
			&[shared(0, 4096, 8192)],
			&[Extent { shared: false, ..shared(0, 4096, 8192) }],
			u64::MAX,
		));
		assert!(!share_extent_at_same_offset(
			&[Extent { shared: false, ..shared(0, 4096, 8192) }],
			&[shared(0, 4096, 8192)],
			u64::MAX,
		));
		// Extents that only touch: the target ends where the base begins, and the block after the target's last
		// would be the base's first.
		assert!(!share_extent_at_same_offset(
			&[shared(0, 4096, 4096)],
			&[shared(4096, 8192, 4096)],
			u64::MAX
		));
		// A physical offset so large that the block at the shared offset can't be named.
		assert!(!share_extent_at_same_offset(
			&[shared(0, u64::MAX - 10, 8192)],
			&[shared(4096, 0, 8192)],
			u64::MAX
		));
	}

	#[test]
	fn only_the_part_of_two_files_below_the_limit_counts() {
		let target = [shared(0, 100 * 4096, 4096), shared(8192, 7 * 4096, 4096)];
		let base = [shared(0, 900 * 4096, 4096), shared(8192, 7 * 4096, 4096)];
		assert!(share_extent_at_same_offset(&target, &base, 8192 + 1));
		assert!(!share_extent_at_same_offset(&target, &base, 8192));
	}

	#[test]
	fn unwritten_extents_read_as_holes_and_the_shared_flag_carries_over() {
		let extents = raw_to_extents(&[
			raw(0, 4096, 4096, FIEMAP_EXTENT_SHARED),
			raw(4096, 8192, 4096, FIEMAP_EXTENT_UNWRITTEN),
			raw(8192, 12288, 4096, FIEMAP_EXTENT_UNWRITTEN | FIEMAP_EXTENT_SHARED),
			raw(12288, 20480, 4096, FIEMAP_EXTENT_LAST),
		]);
		assert_eq!(
			extents,
			vec![
				Extent { logical_offset: 0, physical_offset: 4096, length: 4096, shared: true },
				Extent { logical_offset: 12288, physical_offset: 20480, length: 4096, shared: false },
			]
		);
	}

	#[test]
	fn an_unsafe_extent_inside_the_file_is_refused_and_one_past_its_end_is_ignored() {
		let delalloc = [raw(0, 0, 4096, 0), raw(4096, 0, 4096, FIEMAP_EXTENT_DELALLOC)];
		match check_unsafe_fiemap_flags(&delalloc, 8192) {
			Err(BlockdiffError::UnsafeFileState { offset, flag, .. }) => {
				assert_eq!((offset, flag), (4096, "DELALLOC"));
			},
			other => panic!("expected a refusal, got {other:?}"),
		}
		assert!(
			check_unsafe_fiemap_flags(&delalloc, 4096).is_ok(),
			"the extent starts at the end of the file"
		);
		assert!(check_unsafe_fiemap_flags(&[raw(0, 0, 4096, FIEMAP_EXTENT_UNWRITTEN)], 4096).is_ok());
		assert!(matches!(
			check_unsafe_fiemap_flags(&[raw(0, 0, 4096, FIEMAP_EXTENT_DATA_INLINE)], 4096),
			Err(BlockdiffError::UnsafeFileState { flag: "DATA_INLINE", .. })
		));
	}

	#[test]
	fn a_file_system_is_named_by_its_magic_number_and_keeps_a_block_size_of_at_least_512() {
		fn info(magic: i64, block_size: i64) -> (&'static str, u64) {
			let mut buf: libc::statfs = unsafe { std::mem::zeroed() };
			#[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
			{
				buf.f_type = magic as _;
				buf.f_bsize = block_size as _;
			}
			let fs = fs_info_from_statfs(&buf);
			(fs.fs_type, fs.block_size)
		}
		// The magic numbers of linux/magic.h.
		assert_eq!(info(0x5846_5342, 4096), ("xfs", 4096));
		assert_eq!(info(0x9123_683E, 4096).0, "btrfs");
		assert_eq!(info(0xEF53, 4096).0, "ext4");
		assert_eq!(info(0x0102_1994, 4096).0, "tmpfs");
		assert_eq!(info(0x794C_7630, 4096).0, "overlayfs");
		assert_eq!(info(0xFE53_4D42, 4096).0, "smb2");
		assert_eq!(info(0xFF53_4D42, 4096).0, "cifs");
		assert_eq!(info(0x6969, 4096).0, "nfs");
		assert_eq!(info(0x1234, 4096).0, "other");
		assert_eq!(info(0x5846_5342, 256).1, 512);
		assert_eq!(info(0x5846_5342, -1).1, BLOCK_SIZE);
	}
}
