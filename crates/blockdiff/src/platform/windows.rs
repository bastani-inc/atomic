// Windows platform module.
//
// In 0.11.0 Windows (NTFS, ReFS, and Dev Drive) uses the portable `content` engine for both
// `create` and `apply`. ReFS retrieval-pointer block mapping stays disabled in shipped builds
// until full write-flush + divergence verification passes across the Windows chaos matrix.

use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
	GetDiskFreeSpaceW, GetVolumeInformationByHandleW, GetVolumePathNameW,
};

use crate::atomic_file::TempOutput;
use crate::error::BlockdiffError;
use crate::format::BLOCK_SIZE;
use crate::platform::{
	CapabilityReport, EngineRequest, FileExtent, ProbeFacts, TargetOs, select_engine,
};

fn wide_null(path: &Path) -> Vec<u16> {
	path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn query_cluster_size(path: &Path) -> Option<u64> {
	let wide = wide_null(path);
	let mut vol_root = vec![0u16; wide.len().max(260) + 16];
	let ok =
		unsafe { GetVolumePathNameW(wide.as_ptr(), vol_root.as_mut_ptr(), vol_root.len() as u32) };
	if ok == 0 {
		return None;
	}
	let mut sectors_per_cluster = 0u32;
	let mut bytes_per_sector = 0u32;
	let mut free_clusters = 0u32;
	let mut total_clusters = 0u32;
	let ok2 = unsafe {
		GetDiskFreeSpaceW(
			vol_root.as_ptr(),
			&mut sectors_per_cluster,
			&mut bytes_per_sector,
			&mut free_clusters,
			&mut total_clusters,
		)
	};
	if ok2 == 0 {
		return None;
	}
	u64::from(sectors_per_cluster).checked_mul(u64::from(bytes_per_sector)).filter(|&v| v > 0)
}

fn query_fs_type(dir: &Path) -> Result<(String, u64), BlockdiffError> {
	let probe_anchor = dir.join(".blockdiff-probe");
	let probe_file = TempOutput::create_next_to(&probe_anchor, "probe-vol")?;
	let mut fs_name = [0u16; 64];
	let mut flags: u32 = 0;
	let ok = unsafe {
		GetVolumeInformationByHandleW(
			probe_file.file().as_raw_handle() as HANDLE,
			std::ptr::null_mut(),
			0,
			std::ptr::null_mut(),
			std::ptr::null_mut(),
			&mut flags,
			fs_name.as_mut_ptr(),
			fs_name.len() as u32,
		)
	};
	if ok == 0 {
		return Err(BlockdiffError::io(
			format!("GetVolumeInformationByHandleW failed on '{}'", dir.display()),
			io::Error::last_os_error(),
		));
	}
	let nul = fs_name.iter().position(|&c| c == 0).unwrap_or(fs_name.len());
	let fs_type = String::from_utf16_lossy(&fs_name[..nul]).to_ascii_lowercase();
	let cluster_size = query_cluster_size(probe_file.path()).unwrap_or(BLOCK_SIZE);
	Ok((fs_type, cluster_size))
}

pub fn probe(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	let (fs_type, cluster_size) = query_fs_type(dir)?;
	let (recommended_engine, reason) =
		select_engine(TargetOs::Windows, &fs_type, &ProbeFacts::default(), EngineRequest::Auto)?;
	Ok(CapabilityReport {
		platform: "windows".to_string(),
		fs_type,
		block_map: false,
		whole_file_clone: false,
		range_clone: false,
		block_size: BLOCK_SIZE,
		cluster_size,
		recommended_engine,
		reason,
	})
}

pub fn view_file_extents(_path: &Path) -> Result<Vec<FileExtent>, BlockdiffError> {
	Err(BlockdiffError::unsupported(
		"extent inspection is not enabled on Windows; inspect .bdiff files directly",
	))
}

#[cfg(test)]
mod tests {
	use std::fs::{self, OpenOptions};
	use std::io::{Seek, SeekFrom, Write};

	use super::*;
	use crate::{
		ApplyOptions, CaptureEngine, CreateOptions, EngineRequest, apply_diff, create_diff,
	};

	#[test]
	fn windows_content_round_trip_after_immediate_in_place_write_and_readonly_source() {
		let dir = std::env::temp_dir().join(format!("atomic-blockdiff-win-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();

		let cap = probe(&dir).unwrap();
		assert_eq!(cap.recommended_engine, CaptureEngine::Content);

		let base = dir.join("base.img");
		let target = dir.join("target.img");
		let bdiff = dir.join("diff.bdiff");
		let restored = dir.join("restored.img");

		let base_bytes = vec![0x41u8; 64 * 1024];
		fs::write(&base, &base_bytes).unwrap();
		fs::copy(&base, &target).unwrap();

		// Immediate in-place write followed directly by create (no explicit flush before create).
		{
			let mut f = OpenOptions::new().read(true).write(true).open(&target).unwrap();
			f.seek(SeekFrom::Start(8192)).unwrap();
			f.write_all(&vec![0x7Au8; 4096]).unwrap();
		}

		// Mark source read-only to verify content create never fails calling FlushFileBuffers on read-only handles.
		let mut perms = fs::metadata(&target).unwrap().permissions();
		perms.set_readonly(true);
		fs::set_permissions(&target, perms).unwrap();

		let res = create_diff(&CreateOptions {
			bdiff_output: &bdiff,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: true,
		})
		.unwrap();
		assert_eq!(res.engine, CaptureEngine::Content);
		assert_eq!(res.range_count, 1);
		assert_eq!(res.diff_data_bytes, 4096);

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

		// Explicitly requesting metadata-only on Windows is refused cleanly in 0.11.0.
		let err = create_diff(&CreateOptions {
			bdiff_output: &dir.join("refused.bdiff"),
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::MetadataOnly,
			base_block_hashes: None,
			base_size: None,
			verify: false,
		})
		.unwrap_err();
		assert_eq!(err.code(), "UNSUPPORTED");

		#[allow(clippy::permissions_set_readonly_false)]
		{
			let mut rw = fs::metadata(&target).unwrap().permissions();
			rw.set_readonly(false);
			let _ = fs::set_permissions(&target, rw);
		}
		let _ = fs::remove_dir_all(&dir);
	}
}
