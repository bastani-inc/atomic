// macOS APFS `clonefile(2)` + `fcntl(F_LOG2PHYS_EXT)` support for `clone-base` tier.
// Produces and consumes the exact same `BDIFFv1\0` wire format as upstream CognitionAI/blockdiff.

use std::ffi::{CStr, CString};
use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::macos::fs::MetadataExt;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use crate::atomic_file::{TempOutput, sync_file_all};
use crate::diff::{Extent, diff_ranges};
use crate::error::BlockdiffError;
use crate::format::BLOCK_SIZE;
use crate::platform::content::{
	copy_and_verify_base, copy_exact_buffered, create_diff_content, read_and_validate_header,
	verify_temp_base, write_bdiff_from_ranges,
};
use crate::platform::{CapabilityReport, CaptureEngine, FileExtent};
use crate::{ApplyOptions, ApplyResult, CreateResult};

const UF_COMPRESSED: u32 = 0x0000_0020;
const SF_DATALESS: u32 = 0x4000_0000;
const F_LOG2PHYS_EXT: libc::c_int = 65;

#[repr(C)]
struct Log2Phys {
	l2p_flags: u32,
	l2p_contigbytes: libc::off_t,
	l2p_devoffset: libc::off_t,
}

unsafe extern "C" {
	fn clonefile(src: *const libc::c_char, dst: *const libc::c_char, flags: u32) -> libc::c_int;
}

fn statfs_name(path: &Path) -> Result<(String, u64), BlockdiffError> {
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
	// SAFETY: `f_fstypename` is a NUL-terminated C string filled by `statfs`.
	let name = unsafe { CStr::from_ptr(buf.f_fstypename.as_ptr()) }.to_string_lossy().into_owned();
	let bsize = u64::from(buf.f_bsize).max(512);
	Ok((name, bsize))
}

fn clone_file(src: &Path, dst: &Path) -> io::Result<()> {
	let c_src = CString::new(src.as_os_str().as_bytes())
		.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "src path contains NUL"))?;
	let c_dst = CString::new(dst.as_os_str().as_bytes())
		.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "dst path contains NUL"))?;
	// SAFETY: Both paths are valid NUL-terminated strings; `clonefile` fails with EEXIST if `dst` exists.
	if unsafe { clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) } == 0 {
		Ok(())
	} else {
		Err(io::Error::last_os_error())
	}
}

fn read_log2phys_extents(file: &File, path: &Path) -> Result<Vec<Extent>, BlockdiffError> {
	sync_file_all(file, path)?;
	let meta = file
		.metadata()
		.map_err(|err| BlockdiffError::io(format!("Failed to stat '{}'", path.display()), err))?;
	let flags = meta.st_flags();
	if (flags & UF_COMPRESSED) != 0 {
		return Err(BlockdiffError::UnsafeFileState {
			offset: 0,
			flag: "UF_COMPRESSED",
			message: "File uses transparent APFS compression",
		});
	}
	if (flags & SF_DATALESS) != 0 {
		return Err(BlockdiffError::UnsafeFileState {
			offset: 0,
			flag: "SF_DATALESS",
			message: "File is cloud-evicted (dataless)",
		});
	}

	let size = meta.len();
	if size == 0 {
		return Ok(Vec::new());
	}

	let fd = file.as_raw_fd();
	let mut extents = Vec::new();
	let mut offset = 0u64;

	while offset < size {
		let remaining = size - offset;
		let query_len = libc::off_t::try_from(remaining.min(i64::MAX as u64))
			.map_err(|_| BlockdiffError::invalid_input("extent length exceeds off_t"))?;
		let query_off = libc::off_t::try_from(offset)
			.map_err(|_| BlockdiffError::invalid_input("extent offset exceeds off_t"))?;
		let mut l2p = Log2Phys { l2p_flags: 0, l2p_contigbytes: query_len, l2p_devoffset: query_off };
		// SAFETY: `fd` is open and `l2p` matches macOS `struct log2phys`.
		if unsafe { libc::fcntl(fd, F_LOG2PHYS_EXT, &mut l2p as *mut Log2Phys) } != 0 {
			let err = io::Error::last_os_error();
			return Err(BlockdiffError::unsupported(format!(
				"F_LOG2PHYS_EXT failed on '{}' at offset {offset:#x}: {err}",
				path.display()
			)));
		}

		let step = if l2p.l2p_contigbytes > 0 {
			u64::try_from(l2p.l2p_contigbytes).expect("positive off_t fits in u64")
		} else {
			BLOCK_SIZE.min(remaining)
		};

		if l2p.l2p_devoffset >= 0 {
			let phys = u64::try_from(l2p.l2p_devoffset).expect("non-negative off_t fits in u64");
			extents.push(Extent {
				logical_offset: offset,
				physical_offset: phys,
				length: step.min(remaining),
				shared: true,
			});
		}

		let next = offset
			.checked_add(step)
			.ok_or_else(|| BlockdiffError::corrupt("F_LOG2PHYS_EXT offset advance overflows u64"))?;
		if next <= offset {
			return Err(BlockdiffError::unsupported("F_LOG2PHYS_EXT made no forward progress"));
		}
		offset = next;
	}

	Ok(extents)
}

pub fn probe(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	let (fs_type, bsize) = statfs_name(dir)?;
	let probe_anchor = dir.join(".blockdiff-probe");

	let mut src = TempOutput::create_next_to(&probe_anchor, "probe-src")?;
	src.file_mut()
		.write_all(&[0x5Au8; BLOCK_SIZE as usize])
		.map_err(|e| BlockdiffError::io("Failed to write capability probe file", e))?;
	sync_file_all(src.file(), src.path())?;

	let dst_path = TempOutput::reserve_path_next_to(&probe_anchor, "probe-dst");
	let clone_ok = clone_file(src.path(), &dst_path).is_ok();

	let block_map_ok = if clone_ok {
		let ok = match File::open(&dst_path) {
			Ok(dst_file) => match (
				read_log2phys_extents(src.file(), src.path()),
				read_log2phys_extents(&dst_file, &dst_path),
			) {
				(Ok(s_exts), Ok(d_exts)) => {
					!s_exts.is_empty()
						&& s_exts.len() == d_exts.len()
						&& s_exts[0].physical_offset == d_exts[0].physical_offset
				},
				_ => false,
			},
			Err(_) => false,
		};
		let _ = std::fs::remove_file(&dst_path);
		ok
	} else {
		read_log2phys_extents(src.file(), src.path()).is_ok()
	};

	let is_apfs = fs_type.eq_ignore_ascii_case("apfs");
	let (recommended_engine, reason) = if is_apfs && clone_ok {
		(
			CaptureEngine::CloneBase,
			Some(
				"APFS supports whole-file clonefile() but has no public range-clone syscall; changed ranges are copied"
					.to_string(),
			),
		)
	} else {
		(
			CaptureEngine::Content,
			Some(format!(
				"filesystem '{fs_type}' does not support APFS clonefile(); using content diffing"
			)),
		)
	};

	Ok(CapabilityReport {
		platform: "macos".to_string(),
		fs_type,
		block_map: block_map_ok,
		whole_file_clone: clone_ok,
		range_clone: false,
		block_size: BLOCK_SIZE,
		cluster_size: bsize,
		recommended_engine,
		reason,
	})
}

/// Creates a `.bdiff` on macOS using `F_LOG2PHYS_EXT` extent comparison when both files are
/// unencrypted/uncompressed on the same APFS device, falling back to content diffing when an
/// extent cannot be mapped.
pub fn create_diff_clone_base(
	bdiff_output: &Path,
	target_path: &Path,
	base_path: Option<&Path>,
	base_block_hashes: Option<&[u8]>,
	explicit_base_size: Option<u64>,
) -> Result<CreateResult, BlockdiffError> {
	if base_block_hashes.is_some() {
		return create_diff_content(
			bdiff_output,
			target_path,
			base_path,
			base_block_hashes,
			explicit_base_size,
			CaptureEngine::CloneBase,
		);
	}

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

	let Ok(target_extents) = read_log2phys_extents(&target, target_path) else {
		return create_diff_content(
			bdiff_output,
			target_path,
			base_path,
			None,
			None,
			CaptureEngine::CloneBase,
		);
	};

	let (base_size, base_extents, shared_found) = if let Some(bp) = base_path {
		let base = File::open(bp).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", bp.display()), err)
		})?;
		let base_meta = base.metadata().map_err(|err| {
			BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
		})?;
		if base_meta.st_dev() != target_meta.st_dev() {
			return create_diff_content(
				bdiff_output,
				target_path,
				base_path,
				None,
				None,
				CaptureEngine::CloneBase,
			);
		}
		let b_size = base_meta.len();
		let Ok(b_exts) = read_log2phys_extents(&base, bp) else {
			return create_diff_content(
				bdiff_output,
				target_path,
				base_path,
				None,
				None,
				CaptureEngine::CloneBase,
			);
		};
		let any_shared = target_extents.iter().any(|t| {
			b_exts.iter().any(|b| {
				t.logical_offset < b.logical_offset + b.length
					&& b.logical_offset < t.logical_offset + t.length
					&& t.physical_offset.wrapping_sub(t.logical_offset)
						== b.physical_offset.wrapping_sub(b.logical_offset)
			})
		});
		(b_size, Some(b_exts), any_shared)
	} else {
		(0, None, false)
	};

	let ranges = diff_ranges(&target_extents, base_extents.as_deref(), target_size, base_size)?;
	write_bdiff_from_ranges(
		bdiff_output,
		&mut target,
		target_path,
		target_size,
		base_size,
		ranges,
		CaptureEngine::CloneBase,
		shared_found,
	)
}

/// Applies a `.bdiff` on macOS, using `clonefile(2)` for an instant CoW clone of the base when
/// on the same APFS volume, then writing changed ranges and atomically renaming.
pub fn apply_diff_macos(options: &ApplyOptions<'_>) -> Result<ApplyResult, BlockdiffError> {
	let mut diff_in = File::open(options.bdiff_input).map_err(|err| {
		BlockdiffError::io(
			format!("Failed to open bdiff file '{}'", options.bdiff_input.display()),
			err,
		)
	})?;
	let (header, data_start, _file_len) =
		read_and_validate_header(&mut diff_in, options.bdiff_input)?;
	let diff_data_bytes = header.total_diff_bytes()?;

	if options.base_file.is_none() && options.expected_base_sha256.is_some() {
		return Err(BlockdiffError::invalid_input(
			"expected_base_sha256 cannot be verified without a base file",
		));
	}

	let mut buf = vec![0u8; 256 * 1024];
	let mut used_reflink = false;

	let mut temp = if let Some(base_path) = options.base_file {
		let mut cloned: Option<TempOutput> = None;
		for _ in 0..32 {
			let candidate = TempOutput::reserve_path_next_to(options.target_file, "apply");
			match clone_file(base_path, &candidate) {
				Ok(()) => {
					// Ensure cloned temp file is owner-writable in case base was read-only.
					if let Ok(meta) = std::fs::metadata(&candidate) {
						let mut perms = meta.permissions();
						let mode = perms.mode();
						if (mode & 0o200) == 0 {
							perms.set_mode(mode | 0o200);
							let _ = std::fs::set_permissions(&candidate, perms);
						}
					}
					let file =
						OpenOptions::new().read(true).write(true).open(&candidate).map_err(|e| {
							let _ = std::fs::remove_file(&candidate);
							BlockdiffError::io(
								format!("Failed to open cloned temporary file '{}'", candidate.display()),
								e,
							)
						})?;
					used_reflink = true;
					cloned = Some(TempOutput::from_existing(candidate, file));
					break;
				},
				Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
				Err(_) => break,
			}
		}

		if let Some(mut t) = cloned {
			// Verify size + SHA-256 directly on the cloned private temp (fixes A1 TOCTOU).
			let t_path = t.path().to_path_buf();
			verify_temp_base(t.file_mut(), &t_path, header.base_size, options.expected_base_sha256)?;
			t
		} else {
			let mut t = TempOutput::create_next_to(options.target_file, "apply")?;
			let t_path = t.path().to_path_buf();
			let mut base = File::open(base_path).map_err(|err| {
				BlockdiffError::io(format!("Failed to open base file '{}'", base_path.display()), err)
			})?;
			copy_and_verify_base(
				&mut base,
				base_path,
				t.file_mut(),
				&t_path,
				header.base_size,
				options.expected_base_sha256,
				&mut buf,
			)?;
			t
		}
	} else {
		TempOutput::create_next_to(options.target_file, "apply")?
	};

	let temp_path = temp.path().to_path_buf();
	temp.file().set_len(header.target_size).map_err(|err| {
		BlockdiffError::io(format!("Failed to size temporary target '{}'", temp_path.display()), err)
	})?;

	diff_in.seek(SeekFrom::Start(data_start)).map_err(|err| {
		BlockdiffError::io(format!("Failed to seek '{}'", options.bdiff_input.display()), err)
	})?;

	for range in &header.ranges {
		temp.file_mut().seek(SeekFrom::Start(range.logical_offset)).map_err(|err| {
			BlockdiffError::io(format!("Failed to seek '{}'", temp_path.display()), err)
		})?;
		copy_exact_buffered(
			&mut diff_in,
			options.bdiff_input,
			temp.file_mut(),
			&temp_path,
			range.length,
			&mut buf,
		)?;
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
	let exts = read_log2phys_extents(&file, path)?;
	Ok(exts
		.into_iter()
		.map(|e| FileExtent {
			logical_offset: e.logical_offset,
			physical_offset: e.physical_offset,
			length: e.length,
			shared: false,
			flags: "LOG2PHYS".to_string(),
		})
		.collect())
}
