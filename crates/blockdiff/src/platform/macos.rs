// macOS platform module.
//
// On APFS, a probe-verified metadata-only engine compares where two files store their bytes (`F_LOG2PHYS_EXT`): a
// clone and the file it was cloned from share every block neither has rewritten, so a diff of a worktree image's
// clone against its base reads only the blocks that differ. Other volumes use the portable `content` engine.
// Restores clone the base (`fclonefileat`), so a restored image keeps sharing the base's blocks.

use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::macos::fs::MetadataExt as _;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use crate::CreateResult;
use crate::atomic_file::{TempOutput, file_permission_mode, parent_dir_of, sync_file_all};
use crate::diff::{BlockMapRun, Extent, diff_ranges, extents_from_runs, unmapped_skipped_regions};
use crate::error::BlockdiffError;
use crate::format::{
	BDiffHeader, BLOCK_SIZE, DiffRange, RangeBudget, coalesce_ranges, serialize_header,
};
use crate::platform::{
	CapabilityReport, CaptureEngine, EngineRequest, FileExtent, ProbeFacts, TargetOs, select_engine,
};

/// `<sys/stat.h>` file flags whose block maps don't describe the file's bytes: transparently compressed files keep
/// their data elsewhere, and dataless files (iCloud placeholders) have none on this disk.
const UF_COMPRESSED: u32 = 0x0000_0020;
const SF_DATALESS: u32 = 0x4000_0000;

/// Bytes copied per read when writing a range into the `.bdiff`.
const COPY_CHUNK: usize = 1 << 20;

struct FsInfo {
	fs_type: String,
	block_size: u64,
}

fn fs_info_from_statfs(buf: &libc::statfs) -> FsInfo {
	// SAFETY: `f_fstypename` is a NUL-terminated C string filled by `statfs`/`fstatfs`.
	let fs_type =
		unsafe { CStr::from_ptr(buf.f_fstypename.as_ptr()) }.to_string_lossy().into_owned();
	FsInfo { fs_type, block_size: u64::from(buf.f_bsize).max(512) }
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
	// SAFETY: `fd` is an open descriptor and `buf` is a valid out-pointer.
	if unsafe { libc::fstatfs(fd, &mut buf) } != 0 {
		return Err(BlockdiffError::io(
			format!("Failed to statfs '{}'", path.display()),
			io::Error::last_os_error(),
		));
	}
	Ok(fs_info_from_statfs(&buf))
}

fn is_apfs(info: &FsInfo) -> bool {
	info.fs_type.eq_ignore_ascii_case("apfs")
}

/// Asks APFS where the `length` bytes of `file` starting at `offset` are stored (`F_LOG2PHYS_EXT`).
fn log2phys(
	file: &File,
	path: &Path,
	offset: u64,
	length: u64,
) -> Result<BlockMapRun, BlockdiffError> {
	let mut query = libc::log2phys {
		l2p_flags: 0,
		l2p_contigbytes: i64::try_from(length)
			.map_err(|_| BlockdiffError::invalid_input("block map query length exceeds i64::MAX"))?,
		l2p_devoffset: i64::try_from(offset)
			.map_err(|_| BlockdiffError::invalid_input("block map query offset exceeds i64::MAX"))?,
	};
	loop {
		// SAFETY: `file` is open and `query` is a valid, correctly packed `struct log2phys` the call reads and fills.
		let rc = unsafe {
			libc::fcntl(file.as_raw_fd(), libc::F_LOG2PHYS_EXT, &mut query as *mut libc::log2phys)
		};
		if rc != -1 {
			break;
		}
		let err = io::Error::last_os_error();
		if err.kind() == io::ErrorKind::Interrupted {
			continue;
		}
		return Err(BlockdiffError::unsupported(format!(
			"'{}' did not report where its bytes at offset {offset} are stored: {err}",
			path.display()
		)));
	}
	let (devoffset, contigbytes) = (query.l2p_devoffset, query.l2p_contigbytes);
	BlockMapRun::from_log2phys(offset, devoffset, contigbytes)
}

/// The extent map of an open file of `size` bytes, after `fsync` so no written byte is still waiting for its block.
/// A file that can't be flushed is diffed by content instead.
fn read_extents(file: &File, path: &Path, size: u64) -> Result<Vec<Extent>, BlockdiffError> {
	sync_file_all(file, path)
		.map_err(|err| BlockdiffError::unsupported(format!("{err}; using content diffing")))?;
	extents_from_runs(size, |offset, remaining| log2phys(file, path, offset, remaining))
}

/// Refuses files whose block map doesn't describe their bytes (compressed, or dataless placeholders).
fn check_block_map_describes_bytes(
	meta: &std::fs::Metadata,
	path: &Path,
) -> Result<(), BlockdiffError> {
	if meta.st_flags() & (UF_COMPRESSED | SF_DATALESS) != 0 {
		return Err(BlockdiffError::unsupported(format!(
			"'{}' is compressed or has no data on this disk; using content diffing",
			path.display()
		)));
	}
	Ok(())
}

/// Blocks in the probe file: enough that a rewrite of one block leaves others shared even where APFS moves the 16 KiB
/// around a rewritten 4 KiB block (macOS 26 on Apple silicon).
const PROBE_BLOCKS: u64 = 16;

/// Clones a probe file in the image folder's volume, then requires that its block map covers the whole file, that a
/// pristine clone maps exactly like its source, and that rewriting one block of the clone moves that block and leaves
/// the clone sharing others. A rewrite may move more than the block itself (some volumes copy 16 KiB at a time); the
/// diff then copies those blocks too, which costs bytes, never correctness. Holes are not probed: some APFS volumes
/// fill a gap a write leaves instead of keeping a hole, and every region a diff skips as a hole in both files is read
/// back and must be zero (`check_skipped_holes_read_zero`).
fn probe_dir_uncached(dir: &Path) -> Option<ProbeFacts> {
	let anchor = dir.join(".blockdiff-probe");
	let probe_len = BLOCK_SIZE * PROBE_BLOCKS;
	let src = TempOutput::create_next_to(&anchor, "probe-src").ok()?;
	let block = |fill: u8| vec![fill; BLOCK_SIZE as usize];
	for index in 0..PROBE_BLOCKS {
		src.file().write_all_at(&block(0x50 + index as u8), index * BLOCK_SIZE).ok()?;
	}
	let block_map = read_extents(src.file(), src.path(), probe_len)
		.is_ok_and(|extents| extents.iter().map(|e| e.length).sum::<u64>() == probe_len);
	let dst = match TempOutput::clone_next_to(src.file(), &anchor, "probe-dst") {
		Ok(dst) => dst,
		Err(BlockdiffError::Unsupported { .. }) => {
			return Some(ProbeFacts { block_map, ..ProbeFacts::default() });
		},
		Err(_) => return None,
	};
	let mut shared_verified = false;
	let mut rewrite_verified = false;
	if block_map {
		let _ = (|| -> Option<()> {
			let ranges = |dst: &TempOutput| -> Option<Vec<DiffRange>> {
				let s = read_extents(src.file(), src.path(), probe_len).ok()?;
				let d = read_extents(dst.file(), dst.path(), probe_len).ok()?;
				diff_ranges(&d, Some(&s), probe_len, probe_len).ok()
			};
			shared_verified = ranges(&dst)?.is_empty();
			if !shared_verified {
				return None;
			}
			dst.file().write_all_at(&block(0xA5), BLOCK_SIZE).ok()?;
			let moved = ranges(&dst)?;
			let covers = |offset: u64| {
				moved.iter().any(|r| r.logical_offset <= offset && offset < r.logical_offset + r.length)
			};
			let moved_bytes: u64 = moved.iter().map(|r| r.length).sum();
			rewrite_verified = covers(BLOCK_SIZE) && moved_bytes < probe_len;
			Some(())
		})();
	}
	Some(ProbeFacts { block_map, clone_ok: true, shared_verified, rewrite_verified })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CowProbeOutcome {
	Measured(ProbeFacts),
	NotWritable,
}

type ProbeCache = Mutex<HashMap<u64, ProbeFacts>>;

fn global_probe_cache() -> &'static ProbeCache {
	static CACHE: OnceLock<ProbeCache> = OnceLock::new();
	CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The clone probe of `dir`'s APFS volume, cached per device. A folder Atomic can't write is not cached, so a later
/// call from a writable folder on the same volume still runs it.
fn probe_device(dir: &Path, dev: u64, cache: &ProbeCache) -> CowProbeOutcome {
	if let Ok(guard) = cache.lock()
		&& let Some(&known) = guard.get(&dev)
	{
		return CowProbeOutcome::Measured(known);
	}
	let Some(facts) = probe_dir_uncached(dir) else {
		return CowProbeOutcome::NotWritable;
	};
	if let Ok(mut guard) = cache.lock() {
		guard.insert(dev, facts);
	}
	CowProbeOutcome::Measured(facts)
}

fn probe_with_cache(dir: &Path, cache: &ProbeCache) -> Result<CapabilityReport, BlockdiffError> {
	let info = statfs_path(dir)?;
	let (facts, not_writable) = if is_apfs(&info) {
		let dev = std::fs::metadata(dir)
			.map_err(|e| BlockdiffError::io(format!("Failed to stat '{}'", dir.display()), e))?
			.dev();
		match probe_device(dir, dev, cache) {
			CowProbeOutcome::Measured(facts) => (facts, false),
			CowProbeOutcome::NotWritable => (ProbeFacts::default(), true),
		}
	} else {
		(ProbeFacts::default(), false)
	};
	let (recommended_engine, mut reason) =
		select_engine(TargetOs::MacOs, &info.fs_type, &facts, EngineRequest::Auto)?;
	if not_writable {
		reason = Some(format!(
			"could not run the clone probe in '{}' (not writable); using content diffing",
			dir.display()
		));
	}
	Ok(CapabilityReport {
		platform: "macos".to_string(),
		fs_type: info.fs_type,
		block_map: facts.block_map,
		whole_file_clone: facts.clone_ok,
		range_clone: false,
		block_size: BLOCK_SIZE,
		cluster_size: info.block_size,
		recommended_engine,
		reason,
	})
}

/// Probes clones and block addresses on `dir`'s volume.
pub fn probe(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	probe_with_cache(dir, global_probe_cache())
}

pub fn view_file_extents(_path: &Path) -> Result<Vec<FileExtent>, BlockdiffError> {
	Err(BlockdiffError::unsupported(
		"extent inspection is not enabled on macOS; inspect .bdiff files directly",
	))
}

/// Creates a `.bdiff` by comparing where `target` and `base` store each block (metadata-only on APFS).
///
/// When `require_shared_with_base` is true (`--engine auto`), returns `Unsupported` when a non-empty base shares no
/// block with the target (a separate copy rather than a clone), so `auto` diffs content instead of copying the whole
/// target.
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
	create_diff_metadata_from_file_with_base(
		bdiff_output,
		&mut target,
		target_path,
		false,
		base,
		require_shared_with_base,
		verify,
		max_target_bytes,
		range_budget,
	)
}

/// Same as [`create_diff_metadata`], on an already-open `target` that is never reopened by path.
#[allow(clippy::too_many_arguments)]
pub fn create_diff_metadata_from_file(
	bdiff_output: &Path,
	target: &mut File,
	target_path: &Path,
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
		target_path,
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
	target_path: &Path,
	is_fd_only: bool,
	base: Option<crate::DiffBase<'_>>,
	require_shared_with_base: bool,
	verify: bool,
	max_target_bytes: Option<u64>,
	range_budget: Option<RangeBudget>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_metadata_with_cache(
		bdiff_output,
		target,
		target_path,
		is_fd_only,
		base,
		require_shared_with_base,
		verify,
		max_target_bytes,
		range_budget,
		global_probe_cache(),
	)
}

/// What the metadata-only engine finds for one target against one base, from their block maps alone: the ranges a
/// `.bdiff` must carry, before any of the target's bytes are read or anything is written.
struct MetadataDiffPlan {
	target_size: u64,
	base_size: u64,
	header: BDiffHeader,
	shared_extents_found: bool,
}

/// Where a plan learns how the target's volume clones: by running the clone probe (scratch files in the target's
/// folder, else the output's or the base's), or only from what an earlier probe in this process found.
enum VolumeProbe<'a> {
	Run { output_dir: &'a Path },
	CachedOnly,
}

/// Plans a metadata-only `.bdiff`: learns how the volume clones (`probe`), reads both files' block maps
/// (`F_LOG2PHYS_EXT`) and compares device offsets. With `check_skipped_holes`, it also reads every region the diff
/// leaves out that neither file maps and refuses one that isn't zeros in both (`check_skipped_holes_read_zero`).
#[allow(clippy::too_many_arguments)]
fn plan_diff_metadata(
	target: &mut File,
	target_path: &Path,
	is_fd_only: bool,
	base: Option<crate::DiffBase<'_>>,
	require_shared_with_base: bool,
	max_target_bytes: Option<u64>,
	probe: VolumeProbe<'_>,
	check_skipped_holes: bool,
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
		select_engine(TargetOs::MacOs, &target_fs.fs_type, facts, EngineRequest::MetadataOnly)
	};
	if !is_apfs(&target_fs) {
		check_metadata(&ProbeFacts::default())?;
	}
	check_block_map_describes_bytes(&target_meta, target_path)?;

	let facts = match probe {
		VolumeProbe::Run { output_dir } => {
			// The probe needs a writable folder on the target's volume: the target's own, else the output's or the base's.
			let mut candidates = Vec::new();
			if !is_fd_only {
				candidates.push(parent_dir_of(target_path));
			}
			candidates.push(output_dir);
			if let Some(crate::DiffBase::Path(bp)) = &base {
				candidates.push(parent_dir_of(bp));
			}
			let mut facts = None;
			for dir in candidates {
				if std::fs::metadata(dir).is_ok_and(|meta| meta.dev() == target_meta.dev())
					&& let CowProbeOutcome::Measured(measured) = probe_device(dir, target_meta.dev(), cache)
				{
					facts = Some(measured);
					break;
				}
			}
			facts.ok_or_else(|| {
				BlockdiffError::unsupported(format!(
					"could not run the clone probe on the volume of '{}' (no writable folder on it)",
					target_path.display()
				))
			})?
		},
		VolumeProbe::CachedOnly => cache
			.lock()
			.ok()
			.and_then(|guard| guard.get(&target_meta.dev()).copied())
			.ok_or_else(|| {
				BlockdiffError::unsupported(format!(
					"the volume of '{}' hasn't been probed in this process yet (a diff created on it, or a probe, does that)",
					target_path.display()
				))
			})?,
	};
	check_metadata(&facts)?;

	let target_extents = read_extents(target, target_path, target_size)?;

	let owned_base: File;
	let base_ref: Option<(&File, &Path)> = match base {
		Some(crate::DiffBase::Path(bp)) => {
			// Opened without waiting (a FIFO or device at the path would block a plain open); anything but a regular
			// file is refused below.
			owned_base = std::fs::OpenOptions::new()
				.read(true)
				.custom_flags(libc::O_NONBLOCK)
				.open(bp)
				.map_err(|err| {
					BlockdiffError::io(format!("Failed to open base file '{}'", bp.display()), err)
				})?;
			Some((&owned_base, bp))
		},
		Some(crate::DiffBase::File(f, label)) => Some((&*f, label)),
		None => None,
	};
	let (base_size, base_extents, shared_extents_found) = if let Some((base_file, bp)) = base_ref {
		let base_meta = base_file.metadata().map_err(|err| {
			BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
		})?;
		if !base_meta.is_file() {
			return Err(BlockdiffError::invalid_input(format!(
				"base '{}' is not a regular file",
				bp.display()
			)));
		}
		// Device offsets are comparable only within one volume.
		if base_meta.dev() != target_meta.dev() {
			return Err(BlockdiffError::unsupported(
				"target and base files are on different volumes; block addresses are not comparable",
			));
		}
		check_block_map_describes_bytes(&base_meta, bp)?;
		let b_size = base_meta.len();
		if b_size > i64::MAX as u64 {
			return Err(BlockdiffError::invalid_input("base file size exceeds i64::MAX"));
		}
		let b_exts = read_extents(base_file, bp, b_size)?;
		let any_shared = shares_a_block(&target_extents, &b_exts, target_size.min(b_size));
		let both_all_holes = target_extents.is_empty() && b_exts.is_empty();
		if require_shared_with_base && !any_shared && !both_all_holes && target_size > 0 && b_size > 0
		{
			return Err(BlockdiffError::unsupported(
				"target shares no blocks with the base (a copy, not a clone); using content diffing",
			));
		}
		(b_size, Some(b_exts), any_shared)
	} else {
		(0, None, false)
	};

	let ranges = diff_ranges(&target_extents, base_extents.as_deref(), target_size, base_size)?;
	let skipped = unmapped_skipped_regions(
		&target_extents,
		base_extents.as_deref(),
		base_size,
		target_size,
		&ranges,
	);
	if check_skipped_holes {
		check_skipped_holes_read_zero(target, target_path, base_ref, &skipped, base_size)?;
	}
	Ok(MetadataDiffPlan {
		target_size,
		base_size,
		header: BDiffHeader::new(target_size, base_size, ranges),
		shared_extents_found,
	})
}

/// Measures the `.bdiff` [`create_diff_metadata_from_file`] would write for `target` against `base`, from the two
/// files' block maps alone: no `.bdiff` is written and neither file's bytes are read. Each file is flushed (`fsync`)
/// before its map is read. It runs no clone probe, so it writes no scratch file: it takes how the volume clones from a
/// probe that ran on that volume earlier in this process (a create's, or [`probe`]), and is `Unsupported` before one
/// has. Needs APFS, as the metadata-only engine does; holes and a size change count as changed. Unlike a create, it
/// doesn't read the regions both files report as holes to check that they hold zeros.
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
		VolumeProbe::CachedOnly,
		false,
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

#[allow(clippy::too_many_arguments)]
fn create_diff_metadata_with_cache(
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
			VolumeProbe::Run { output_dir: parent_dir_of(bdiff_output) },
			true,
			cache,
		)?;

	// Merged gaps are copied from the target with positioned reads, within the size the plan checked.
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
	let mut buf = vec![0u8; COPY_CHUNK];
	for range in &header.ranges {
		let mut done = 0u64;
		while done < range.length {
			let want = (range.length - done).min(COPY_CHUNK as u64) as usize;
			target.read_exact_at(&mut buf[..want], range.logical_offset + done).map_err(|err| {
				BlockdiffError::io(format!("Failed to read target '{}'", target_path.display()), err)
			})?;
			temp.file().write_all_at(&buf[..want], out_offset + done).map_err(|err| {
				BlockdiffError::io(format!("Failed to write '{}'", temp.path().display()), err)
			})?;
			done += want as u64;
		}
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

/// Whether some byte below `limit` is stored at the same device offset in both files.
fn shares_a_block(target: &[Extent], base: &[Extent], limit: u64) -> bool {
	let (mut ti, mut bi) = (0, 0);
	while let (Some(t), Some(b)) = (target.get(ti), base.get(bi)) {
		let start = t.logical_offset.max(b.logical_offset);
		if start >= limit {
			break;
		}
		let (t_end, b_end) = (t.logical_offset + t.length, b.logical_offset + b.length);
		if start < t_end.min(b_end)
			&& t.physical_offset + (start - t.logical_offset)
				== b.physical_offset + (start - b.logical_offset)
		{
			return true;
		}
		if t_end <= b_end {
			ti += 1;
		} else {
			bi += 1;
		}
	}
	false
}

fn io_path_error(context: &str, path: &Path, err: io::Error) -> BlockdiffError {
	let mut message = String::with_capacity(context.len() + 3);
	message.push_str(context);
	message.push_str(" '");
	message.push_str(&path.to_string_lossy());
	message.push('\'');
	BlockdiffError::io(message, err)
}

/// Reads every region the diff leaves out without either file mapping it (see `unmapped_skipped_regions`) in both
/// files, and refuses the metadata path when any byte there isn't zero: a restore keeps the base's bytes there, so a
/// hole either file misreports would otherwise go unnoticed. APFS has reported freshly written data as a hole before
/// (`SEEK_DATA`, GNU coreutils bug 61386), and reading a real hole costs no disk read.
fn check_skipped_holes_read_zero(
	target: &File,
	target_path: &Path,
	base: Option<(&File, &Path)>,
	regions: &[(u64, u64)],
	base_size: u64,
) -> Result<(), BlockdiffError> {
	let mut buf = vec![0u8; COPY_CHUNK];
	let mut require_zeros =
		|file: &File, path: &Path, start: u64, end: u64| -> Result<(), BlockdiffError> {
			let mut offset = start;
			while offset < end {
				let want = (end - offset).min(COPY_CHUNK as u64) as usize;
				file
					.read_exact_at(&mut buf[..want], offset)
					.map_err(|err| io_path_error("Failed to read", path, err))?;
				if buf[..want].iter().any(|&byte| byte != 0) {
					return Err(BlockdiffError::UnsafeFileState {
						offset,
						flag: "HOLE_WITH_DATA",
						message: "a region reported as a hole holds data",
					});
				}
				offset += want as u64;
			}
			Ok(())
		};
	for &(start, end) in regions {
		require_zeros(target, target_path, start, end)?;
		if let Some((base_file, base_path)) = base
			&& start < base_size
		{
			require_zeros(base_file, base_path, start, end.min(base_size))?;
		}
	}
	Ok(())
}

/// Creates the temporary output of an apply as an APFS clone of `base`, so the restored file shares the base's blocks,
/// and checks its size and, when given, its SHA-256 by reading that clone. Returns `None` where the volume can't clone.
pub fn clone_base_for_apply(
	base: &File,
	base_path: &Path,
	target_file: &Path,
	expected_size: u64,
	expected_sha256: Option<&str>,
) -> Result<Option<TempOutput>, BlockdiffError> {
	let mut temp = match TempOutput::clone_next_to(base, target_file, "apply") {
		Ok(temp) => temp,
		Err(BlockdiffError::Unsupported { .. }) => return Ok(None),
		Err(err) => return Err(err),
	};
	let actual = temp
		.file()
		.metadata()
		.map_err(|err| io_path_error("Failed to stat clone of", base_path, err))?;
	if actual.len() != expected_size {
		return Err(BlockdiffError::BaseSizeMismatch {
			expected: expected_size,
			actual: actual.len(),
		});
	}
	if let Some(expected) = expected_sha256 {
		let temp_path = temp.path().to_path_buf();
		let actual_hash = crate::platform::content::sha256_open_file(temp.file_mut(), &temp_path)?;
		let normalized = expected.to_ascii_lowercase();
		if actual_hash != normalized {
			return Err(BlockdiffError::BaseHashMismatch {
				expected: normalized,
				actual: actual_hash,
			});
		}
	}
	Ok(Some(temp))
}

#[cfg(test)]
mod tests {
	use std::fs::{self, OpenOptions};
	use std::io::{Seek, SeekFrom};

	use super::*;
	use crate::{ApplyOptions, CreateOptions, apply_diff, create_diff};

	struct TempDir(std::path::PathBuf);

	impl TempDir {
		fn new(name: &str) -> Self {
			let dir = std::env::temp_dir().join(format!(
				"atomic-blockdiff-macos-{name}-{}-{}",
				std::process::id(),
				std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
			));
			fs::create_dir_all(&dir).unwrap();
			// Private, whatever the umask: output folders other members of its group can write are refused.
			#[cfg(unix)]
			std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))
				.unwrap();
			Self(dir)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = fs::remove_dir_all(&self.0);
		}
	}

	fn on_apfs(dir: &Path) -> bool {
		statfs_path(dir).is_ok_and(|info| is_apfs(&info))
	}

	fn clone_file(src: &Path, dst: &Path) {
		let (c_src, c_dst) = (
			CString::new(src.as_os_str().as_bytes()).unwrap(),
			CString::new(dst.as_os_str().as_bytes()).unwrap(),
		);
		// SAFETY: both paths are NUL-terminated.
		assert_eq!(
			unsafe { libc::clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) },
			0,
			"{}",
			io::Error::last_os_error()
		);
	}

	/// A small deterministic generator, so a failing case can be replayed from its seed.
	struct Rng(u64);

	impl Rng {
		fn next(&mut self) -> u64 {
			self.0 ^= self.0 << 13;
			self.0 ^= self.0 >> 7;
			self.0 ^= self.0 << 17;
			self.0
		}
		fn below(&mut self, n: u64) -> u64 {
			self.next() % n
		}
	}

	fn create(
		engine: EngineRequest,
		out: &Path,
		target: &Path,
		base: &Path,
	) -> Result<CreateResult, BlockdiffError> {
		create_diff(&CreateOptions {
			bdiff_output: out,
			target_file: target,
			base_file: Some(base),
			engine,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: None,
		})
	}

	fn names_in(dir: &Path) -> Vec<String> {
		let mut names: Vec<String> = fs::read_dir(dir)
			.unwrap()
			.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
			.collect();
		names.sort();
		names
	}

	fn apply(bdiff: &Path, base: &Path, out: &Path) {
		apply_diff(&ApplyOptions {
			bdiff_input: bdiff,
			target_file: out,
			base_file: Some(base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
	}

	fn ranges_of(bdiff: &Path) -> Vec<DiffRange> {
		let mut file = File::open(bdiff).unwrap();
		let (header, _, _) =
			crate::platform::content::read_and_validate_header(&mut file, bdiff).unwrap();
		header.ranges
	}

	fn blocks_in(ranges: &[DiffRange]) -> std::collections::BTreeSet<u64> {
		ranges
			.iter()
			.flat_map(|r| {
				(r.logical_offset / BLOCK_SIZE)..(r.logical_offset + r.length).div_ceil(BLOCK_SIZE)
			})
			.collect()
	}

	#[test]
	fn a_clone_on_apfs_merges_its_ranges_within_a_budget_and_rebuilds_the_target() {
		let dir = TempDir::new("merged");
		if !on_apfs(&dir.0) {
			eprintln!("skipped: {} is not on APFS", dir.0.display());
			return;
		}
		let base = dir.0.join("base.img");
		let bytes: Vec<u8> =
			(0..64u8).flat_map(|block| std::iter::repeat_n(block + 1, BLOCK_SIZE as usize)).collect();
		fs::write(&base, &bytes).unwrap();
		let target = dir.0.join("target.img");
		clone_file(&base, &target);
		{
			let file = OpenOptions::new().write(true).open(&target).unwrap();
			for block in [2u64, 5, 9, 11, 20, 29, 31, 40, 63] {
				file.write_all_at(&[0xee; BLOCK_SIZE as usize], block * BLOCK_SIZE).unwrap();
			}
			file.sync_all().unwrap();
		}
		let plain =
			create(EngineRequest::MetadataOnly, &dir.0.join("plain.bdiff"), &target, &base).unwrap();
		assert!(plain.range_count > 2, "{plain:?}");
		// Buckets of 32 blocks and a budget of one piece per bucket: every gap within a bucket closes.
		let merged_bdiff = dir.0.join("merged.bdiff");
		let merged = create_diff(&CreateOptions {
			bdiff_output: &merged_bdiff,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::MetadataOnly,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
			range_budget: Some(RangeBudget {
				bucket_size: 32 * BLOCK_SIZE,
				piece_bytes: 1,
				bucket_record_bytes: 0,
				max_record_bytes: 2,
				max_diff_bytes: None,
			}),
		})
		.unwrap();
		assert_eq!(merged.engine, CaptureEngine::MetadataOnly);
		assert_eq!(merged.range_count, 2, "{merged:?}");
		let restored = dir.0.join("restored.img");
		apply(&merged_bdiff, &base, &restored);
		assert_eq!(fs::read(&restored).unwrap(), fs::read(&target).unwrap());
	}

	#[test]
	fn a_clone_on_apfs_is_diffed_by_block_addresses_and_matches_a_content_diff() {
		let dir = TempDir::new("differential");
		if !on_apfs(&dir.0) {
			eprintln!("skipped: {} is not on APFS", dir.0.display());
			return;
		}
		let report = probe(&dir.0).unwrap();
		assert_eq!(report.recommended_engine, CaptureEngine::MetadataOnly, "{report:?}");
		assert!(report.block_map && report.whole_file_clone, "{report:?}");

		let base = dir.0.join("base.img");
		let mut rng = Rng(0x005e_ed0f_a9f5);
		let mut bytes = vec![0u8; (64 * BLOCK_SIZE) as usize];
		for (i, byte) in bytes.iter_mut().enumerate() {
			*byte = if (i / BLOCK_SIZE as usize) % 5 == 3 { 0 } else { (rng.next() & 0xff) as u8 };
		}
		fs::write(&base, &bytes).unwrap();

		for case in 0..40u64 {
			let target = dir.0.join(format!("target-{case}.img"));
			clone_file(&base, &target);
			{
				let mut file = OpenOptions::new().read(true).write(true).open(&target).unwrap();
				for _ in 0..rng.below(6) {
					let block = rng.below(70);
					let fill = vec![
						(rng.next() & 0xff) as u8 | 1;
						(BLOCK_SIZE as usize) * (1 + rng.below(3) as usize)
					];
					file.write_all_at(&fill, block * BLOCK_SIZE + rng.below(2) * 512).unwrap();
				}
				match rng.below(4) {
					0 => {
						let len = file.metadata().unwrap().len();
						file.set_len(len - rng.below(3 * BLOCK_SIZE)).unwrap();
					},
					1 => {
						let hole = libc::fpunchhole_t {
							fp_flags: 0,
							reserved: 0,
							fp_offset: (rng.below(60) * BLOCK_SIZE) as i64,
							fp_length: (BLOCK_SIZE * (1 + rng.below(4))) as i64,
						};
						// SAFETY: `file` is open for writing and `hole` is a valid request.
						unsafe { libc::fcntl(file.as_raw_fd(), libc::F_PUNCHHOLE, &hole) };
					},
					2 => {
						file.seek(SeekFrom::End(0)).unwrap();
						file.write_all(b"tail").unwrap();
					},
					_ => {},
				}
			}
			let by_address = dir.0.join(format!("address-{case}.bdiff"));
			let by_content = dir.0.join(format!("content-{case}.bdiff"));
			let created = create(EngineRequest::Auto, &by_address, &target, &base).unwrap();
			assert_eq!(created.engine, CaptureEngine::MetadataOnly, "case {case}: {created:?}");
			// Measuring from the block maps alone gives the diff that was just written.
			let measured =
				crate::measure_diff(&mut File::open(&target).unwrap(), &target, false, &base).unwrap();
			assert_eq!(
				(
					measured.target_size,
					measured.base_size,
					measured.range_count,
					measured.diff_data_bytes
				),
				(created.target_size, created.base_size, created.range_count, created.diff_data_bytes),
				"case {case}"
			);
			assert!(measured.shared_extents_found, "case {case}");
			create(EngineRequest::Content, &by_content, &target, &base).unwrap();

			let address_blocks = blocks_in(&ranges_of(&by_address));
			let content_blocks = blocks_in(&ranges_of(&by_content));
			assert!(
				content_blocks.is_subset(&address_blocks),
				"case {case}: blocks that differ in content but were skipped: {:?}",
				content_blocks.difference(&address_blocks).collect::<Vec<_>>()
			);
			for (name, bdiff) in [("address", &by_address), ("content", &by_content)] {
				let restored = dir.0.join(format!("restored-{name}-{case}.img"));
				apply(bdiff, &base, &restored);
				assert_eq!(
					fs::read(&restored).unwrap(),
					fs::read(&target).unwrap(),
					"case {case}, {name}"
				);
			}
		}
	}

	#[test]
	fn measuring_a_full_copy_finds_no_shared_block_and_counts_every_mapped_block_as_changed() {
		let dir = TempDir::new("measure-copy");
		if !on_apfs(&dir.0) {
			eprintln!("skipped: {} is not on APFS", dir.0.display());
			return;
		}
		let base = dir.0.join("base.img");
		fs::write(&base, vec![0x5au8; (8 * BLOCK_SIZE) as usize]).unwrap();
		let copy = dir.0.join("copy.img");
		fs::write(&copy, fs::read(&base).unwrap()).unwrap();
		// The create probes the volume; the measure after it uses what that probe found.
		let created =
			create(EngineRequest::MetadataOnly, &dir.0.join("copy.bdiff"), &copy, &base).unwrap();
		let measured =
			crate::measure_diff(&mut File::open(&copy).unwrap(), &copy, false, &base).unwrap();
		assert!(!measured.shared_extents_found, "{measured:?}");
		assert_eq!(measured.diff_data_bytes, 8 * BLOCK_SIZE, "{measured:?}");
		assert_eq!(
			(measured.range_count, measured.diff_data_bytes),
			(created.range_count, created.diff_data_bytes)
		);
	}

	#[test]
	fn a_measure_on_a_volume_not_probed_yet_runs_no_probe_and_writes_nothing() {
		let dir = TempDir::new("measure-cold");
		if !on_apfs(&dir.0) {
			eprintln!("skipped: {} is not on APFS", dir.0.display());
			return;
		}
		let base = dir.0.join("base.img");
		fs::write(&base, vec![0x5au8; (4 * BLOCK_SIZE) as usize]).unwrap();
		let target = dir.0.join("target.img");
		clone_file(&base, &target);
		let before = names_in(&dir.0);
		let cold = Mutex::new(HashMap::new());
		let res = plan_diff_metadata(
			&mut File::open(&target).unwrap(),
			&target,
			false,
			Some(crate::DiffBase::Path(&base)),
			false,
			None,
			VolumeProbe::CachedOnly,
			false,
			&cold,
		);
		assert!(
			matches!(res, Err(BlockdiffError::Unsupported { .. })),
			"{:?}",
			res.map(|plan| plan.header)
		);
		assert_eq!(names_in(&dir.0), before);
		assert!(cold.lock().unwrap().is_empty());
	}

	#[test]
	fn a_base_that_is_not_a_regular_file_is_refused_without_waiting_on_it() {
		let dir = TempDir::new("measure-fifo");
		if !on_apfs(&dir.0) {
			eprintln!("skipped: {} is not on APFS", dir.0.display());
			return;
		}
		let target = dir.0.join("target.img");
		fs::write(&target, vec![0x5au8; (4 * BLOCK_SIZE) as usize]).unwrap();
		create(EngineRequest::MetadataOnly, &dir.0.join("warm.bdiff"), &target, &target).unwrap();
		let fifo = dir.0.join("base.fifo");
		let path = CString::new(fifo.as_os_str().as_bytes()).unwrap();
		// SAFETY: `path` is a valid NUL-terminated path.
		assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
		let res = crate::measure_diff(&mut File::open(&target).unwrap(), &target, false, &fifo);
		assert!(matches!(res, Err(BlockdiffError::InvalidInput { .. })), "{res:?}");
	}

	#[test]
	fn a_region_both_maps_call_a_hole_must_read_as_zeros_in_both_files() {
		let dir = TempDir::new("holes");
		let target = dir.0.join("target.img");
		let base = dir.0.join("base.img");
		fs::write(&target, vec![0u8; 4 * BLOCK_SIZE as usize]).unwrap();
		let mut base_bytes = vec![0u8; 4 * BLOCK_SIZE as usize];
		base_bytes[2 * BLOCK_SIZE as usize + 7] = 1;
		fs::write(&base, &base_bytes).unwrap();
		let (target_file, base_file) = (File::open(&target).unwrap(), File::open(&base).unwrap());
		// Synthetic maps: both files claim blocks 2-3 are holes; the base's block 2 really holds a 1.
		let mapped =
			[Extent { logical_offset: 0, physical_offset: 0, length: 2 * BLOCK_SIZE, shared: true }];
		let skipped =
			unmapped_skipped_regions(&mapped, Some(&mapped), 4 * BLOCK_SIZE, 4 * BLOCK_SIZE, &[]);
		assert_eq!(skipped, vec![(2 * BLOCK_SIZE, 4 * BLOCK_SIZE)]);
		let err = check_skipped_holes_read_zero(
			&target_file,
			&target,
			Some((&base_file, &base)),
			&skipped,
			4 * BLOCK_SIZE,
		)
		.unwrap_err();
		assert!(
			matches!(err, BlockdiffError::UnsafeFileState { flag: "HOLE_WITH_DATA", offset, .. } if offset == 2 * BLOCK_SIZE),
			"{err:?}"
		);
		// Past the base's end only the target is read.
		check_skipped_holes_read_zero(
			&target_file,
			&target,
			Some((&base_file, &base)),
			&skipped,
			2 * BLOCK_SIZE,
		)
		.unwrap();
		check_skipped_holes_read_zero(&target_file, &target, None, &skipped, 0).unwrap();
	}

	#[test]
	fn a_copy_that_shares_no_blocks_with_its_base_is_diffed_by_content() {
		let dir = TempDir::new("copy");
		if !on_apfs(&dir.0) {
			return;
		}
		let base = dir.0.join("base.img");
		let target = dir.0.join("target.img");
		fs::write(&base, vec![0x33u8; 16 * BLOCK_SIZE as usize]).unwrap();
		fs::write(&target, vec![0x33u8; 16 * BLOCK_SIZE as usize]).unwrap();
		let created = create(EngineRequest::Auto, &dir.0.join("out.bdiff"), &target, &base).unwrap();
		assert_eq!(created.engine, CaptureEngine::Content);
		assert!(created.fallback_reason.unwrap().contains("shares no blocks"));
		assert_eq!(created.range_count, 0);
	}

	#[test]
	fn a_restore_clones_the_base_so_the_next_diff_reads_only_changed_blocks() {
		let dir = TempDir::new("restore");
		if !on_apfs(&dir.0) {
			return;
		}
		let base = dir.0.join("base.img");
		let edited = dir.0.join("edited.img");
		let bytes: Vec<u8> = (0..32 * BLOCK_SIZE).map(|i| (i % 251) as u8).collect();
		fs::write(&base, &bytes).unwrap();
		clone_file(&base, &edited);
		OpenOptions::new()
			.write(true)
			.open(&edited)
			.unwrap()
			.write_all_at(&[9u8; 4096], 5 * BLOCK_SIZE)
			.unwrap();
		let bdiff = dir.0.join("edit.bdiff");
		create(EngineRequest::Content, &bdiff, &edited, &base).unwrap();

		let restored = dir.0.join("restored.img");
		let applied = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&base),
			expected_base_sha256: Some(&crate::sha256_file(&base).unwrap()),
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert!(applied.used_reflink);
		assert_eq!(fs::read(&restored).unwrap(), fs::read(&edited).unwrap());

		let again =
			create(EngineRequest::Auto, &dir.0.join("again.bdiff"), &restored, &base).unwrap();
		assert_eq!(again.engine, CaptureEngine::MetadataOnly);
		// The rewritten block, and at most the 16 KiB some volumes move with it.
		let ranges = ranges_of(&dir.0.join("again.bdiff"));
		assert!(blocks_in(&ranges).contains(&5), "{ranges:?}");
		assert!(again.diff_data_bytes <= 4 * BLOCK_SIZE, "{ranges:?}");
	}

	#[test]
	fn a_clone_for_a_restore_stays_in_a_private_folder_beside_the_target_until_it_is_published() {
		use std::os::unix::fs::{MetadataExt, PermissionsExt};

		let dir = TempDir::new("clone-beside");
		if !on_apfs(&dir.0) {
			return;
		}
		let real = fs::canonicalize(&dir.0).unwrap();
		// A base other accounts could write: its clone must still be openable by nobody else until it is made 0600.
		let base = dir.0.join("base.img");
		fs::write(&base, vec![3u8; 8 * BLOCK_SIZE as usize]).unwrap();
		fs::set_permissions(&base, fs::Permissions::from_mode(0o666)).unwrap();
		let base_file = File::open(&base).unwrap();
		let listing = || {
			let mut names: Vec<String> = fs::read_dir(&dir.0)
				.unwrap()
				.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
				.collect();
			names.sort();
			names
		};

		let kept = TempOutput::clone_next_to(&base_file, &dir.0.join("kept.img"), "apply").unwrap();
		let staging = kept.path().parent().unwrap().to_path_buf();
		assert_eq!(staging.parent().unwrap(), real);
		let name = staging.file_name().unwrap().to_string_lossy().into_owned();
		assert!(name.starts_with(".blockdiff-apply-") && name.ends_with(".dir"), "{name}");
		let folder = fs::symlink_metadata(&staging).unwrap();
		assert!(folder.file_type().is_dir());
		assert_eq!(folder.mode() & 0o7777, 0o700);
		let st = fs::symlink_metadata(kept.path()).unwrap();
		assert!(st.file_type().is_file());
		assert_eq!(st.mode() & 0o777, 0o600);
		// SAFETY: `geteuid` has no preconditions.
		assert_eq!(st.uid(), unsafe { libc::geteuid() });
		let opened = kept.file().metadata().unwrap();
		assert_eq!((opened.dev(), opened.ino()), (st.dev(), st.ino()));
		kept.persist_with_mode(&dir.0.join("kept.img"), None, false).unwrap();
		assert_eq!(listing(), vec!["base.img".to_string(), "kept.img".to_string()]);

		let dropped =
			TempOutput::clone_next_to(&base_file, &dir.0.join("dropped.img"), "apply").unwrap();
		drop(dropped);
		assert_eq!(listing(), vec!["base.img".to_string(), "kept.img".to_string()]);
	}

	#[test]
	fn a_restore_refuses_a_base_whose_digest_differs_and_leaves_no_output() {
		let dir = TempDir::new("restore-digest");
		if !on_apfs(&dir.0) {
			return;
		}
		let base = dir.0.join("base.img");
		fs::write(&base, vec![7u8; 8 * BLOCK_SIZE as usize]).unwrap();
		let bdiff = dir.0.join("same.bdiff");
		create(EngineRequest::Content, &bdiff, &base, &base).unwrap();
		let restored = dir.0.join("restored.img");
		let err = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&base),
			expected_base_sha256: Some(&"0".repeat(64)),
			allow_no_base: false,
			verify: false,
		})
		.unwrap_err();
		assert_eq!(err.code(), "BASE_HASH_MISMATCH");
		assert!(!restored.exists());
		assert!(
			fs::read_dir(&dir.0).unwrap().all(|e| !e
				.unwrap()
				.file_name()
				.to_string_lossy()
				.ends_with(".tmp"))
		);
	}

	#[test]
	fn io_path_error_formats_path_identically_to_display() {
		let path = Path::new("/tmp/base image.img");
		let err = io_path_error("Failed to stat clone of", path, io::Error::other("boom"));
		assert_eq!(err.to_string(), "Failed to stat clone of '/tmp/base image.img': boom");
	}
}
