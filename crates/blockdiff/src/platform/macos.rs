// macOS platform module.
//
// macOS (including APFS) uses the portable `content` engine in 0.11.0; `clone-base` stays
// disabled in shipped builds until APFS clone-divergence verification is completed across
// differential and chaos matrices.

use std::ffi::{CStr, CString};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use crate::error::BlockdiffError;
use crate::format::BLOCK_SIZE;
use crate::platform::{
	CapabilityReport, EngineRequest, FileExtent, ProbeFacts, TargetOs, select_engine,
};

/// macOS `struct log2phys` from `<sys/fcntl.h>`, which is `#pragma pack(4)` (20 bytes).
/// Kept with compile-time layout assertions for future APFS clone-base testing.
#[cfg(test)]
#[repr(C, packed(4))]
#[derive(Clone, Copy)]
pub(crate) struct Log2Phys {
	pub l2p_flags: u32,
	pub l2p_contigbytes: libc::off_t,
	pub l2p_devoffset: libc::off_t,
}

#[cfg(test)]
const _: () = {
	assert!(std::mem::size_of::<Log2Phys>() == 20);
	assert!(std::mem::offset_of!(Log2Phys, l2p_flags) == 0);
	assert!(std::mem::offset_of!(Log2Phys, l2p_contigbytes) == 4);
	assert!(std::mem::offset_of!(Log2Phys, l2p_devoffset) == 12);
};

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

pub fn probe(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	let (fs_type, bsize) = statfs_name(dir)?;
	let (recommended_engine, reason) =
		select_engine(TargetOs::MacOs, &fs_type, &ProbeFacts::default(), EngineRequest::Auto)?;
	Ok(CapabilityReport {
		platform: "macos".to_string(),
		fs_type,
		block_map: false,
		whole_file_clone: false,
		range_clone: false,
		block_size: BLOCK_SIZE,
		cluster_size: bsize,
		recommended_engine,
		reason,
	})
}

pub fn view_file_extents(_path: &Path) -> Result<Vec<FileExtent>, BlockdiffError> {
	Err(BlockdiffError::unsupported(
		"extent inspection is not enabled on macOS; inspect .bdiff files directly",
	))
}

#[cfg(test)]
mod tests {
	use std::fs::{self, File, OpenOptions};
	use std::io::{Seek, SeekFrom, Write};
	use std::os::fd::AsRawFd;
	use std::os::macos::fs::MetadataExt;

	use super::*;
	use crate::{
		ApplyOptions, CaptureEngine, CreateOptions, EngineRequest, apply_diff, create_diff,
	};

	const F_LOG2PHYS_EXT: libc::c_int = 65;

	unsafe extern "C" {
		fn clonefile(src: *const libc::c_char, dst: *const libc::c_char, flags: u32) -> libc::c_int;
	}

	fn query_log2phys(file: &File, offset: u64, len: u64) -> io::Result<(i64, i64)> {
		let mut l2p: Log2Phys = unsafe { std::mem::zeroed() };
		l2p.l2p_contigbytes = len as libc::off_t;
		l2p.l2p_devoffset = offset as libc::off_t;
		if unsafe { libc::fcntl(file.as_raw_fd(), F_LOG2PHYS_EXT, &mut l2p as *mut Log2Phys) } != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok((l2p.l2p_devoffset, l2p.l2p_contigbytes))
	}

	#[test]
	fn darwin_log2phys_packed_layout_and_apfs_round_trip() {
		let dir =
			std::env::temp_dir().join(format!("atomic-blockdiff-darwin-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();

		let cap = probe(&dir).unwrap();
		assert_eq!(cap.recommended_engine, CaptureEngine::Content);

		let base = dir.join("base.img");
		let target = dir.join("target.img");
		let bdiff = dir.join("diff.bdiff");
		let restored = dir.join("restored.img");

		// 64 KiB base cloned via APFS clonefile (when on APFS), middle and tail blocks modified.
		let base_bytes = vec![0x33u8; 64 * 1024];
		fs::write(&base, &base_bytes).unwrap();
		let c_src = CString::new(base.as_os_str().as_bytes()).unwrap();
		let c_dst = CString::new(target.as_os_str().as_bytes()).unwrap();
		let cloned = unsafe { clonefile(c_src.as_ptr(), c_dst.as_ptr(), 0) } == 0;
		if !cloned {
			fs::copy(&base, &target).unwrap();
		}

		// Modify block 7 (offset 28672, 3 blocks) and append unaligned tail bytes.
		{
			let mut f = OpenOptions::new().read(true).write(true).open(&target).unwrap();
			f.seek(SeekFrom::Start(28672)).unwrap();
			f.write_all(&vec![0xE1u8; 12288]).unwrap();
			f.seek(SeekFrom::End(0)).unwrap();
			f.write_all(b"apfs-tail").unwrap();
			f.sync_all().unwrap();
		}

		// When on APFS with non-compressed files, packed 20-byte Log2Phys reports diverging physical
		// offsets for the rewritten block after sync.
		if cloned {
			let fb = File::open(&base).unwrap();
			let ft = File::open(&target).unwrap();
			let compressed = (fb.metadata().unwrap().st_flags() & 0x20) != 0
				|| (ft.metadata().unwrap().st_flags() & 0x20) != 0;
			if !compressed
				&& let (Ok((b_off, _)), Ok((t_off, _))) =
					(query_log2phys(&fb, 28672, 4096), query_log2phys(&ft, 28672, 4096))
				&& b_off >= 0
				&& t_off >= 0
			{
				assert_ne!(b_off, t_off, "rewritten APFS block must diverge from base physical offset");
			}
		}

		// Shipped `auto` engine uses content diffing and round-trips byte-identically.
		let created = create_diff(&CreateOptions {
			bdiff_output: &bdiff,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: true,
			max_target_bytes: None,
		})
		.unwrap();
		assert_eq!(created.engine, CaptureEngine::Content);

		apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&base),
			expected_base_sha256: None,
			allow_no_base: false,
			verify: true,
		})
		.unwrap();
		assert_eq!(fs::read(&restored).unwrap(), fs::read(&target).unwrap());

		// Explicitly requesting clone-base on macOS is refused cleanly in 0.11.0.
		let err = create_diff(&CreateOptions {
			bdiff_output: &dir.join("refused.bdiff"),
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::CloneBase,
			base_block_hashes: None,
			base_size: None,
			verify: false,
			max_target_bytes: None,
		})
		.unwrap_err();
		assert_eq!(err.code(), "UNSUPPORTED");

		let _ = fs::remove_dir_all(&dir);
	}
}
