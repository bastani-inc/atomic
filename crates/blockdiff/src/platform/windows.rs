// Windows platform module.
//
// In 0.11.0 Windows (NTFS, ReFS, and Dev Drive) uses the portable `content` engine for both
// `create` and `apply`. ReFS retrieval-pointer block mapping stays disabled in shipped builds
// until full write-flush + divergence verification passes across the Windows chaos matrix.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use windows_sys::Win32::Foundation::{
	ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED, ERROR_SHARING_VIOLATION, HANDLE,
};
use windows_sys::Win32::Storage::FileSystem::{
	FILE_ATTRIBUTE_SPARSE_FILE, FILE_SHARE_READ, GetDiskFreeSpaceW, GetVolumeInformationByHandleW,
	GetVolumePathNameW,
};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::{
	DUPLICATE_EXTENTS_DATA, FSCTL_DUPLICATE_EXTENTS_TO_FILE, FSCTL_GET_INTEGRITY_INFORMATION,
	FSCTL_GET_INTEGRITY_INFORMATION_BUFFER, FSCTL_SET_INTEGRITY_INFORMATION,
	FSCTL_SET_INTEGRITY_INFORMATION_BUFFER, FSCTL_SET_SPARSE,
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

/// `FILE_SUPPORTS_BLOCK_REFCOUNTING` from winnt.h: the volume can share clusters between files (ReFS, Dev Drive).
const FILE_SUPPORTS_BLOCK_REFCOUNTING: u32 = 0x0800_0000;

/// Clones `source` into the new file `destination` on the same volume with `FSCTL_DUPLICATE_EXTENTS_TO_FILE`,
/// so both share the source's whole clusters (ReFS and Dev Drive block cloning); only the bytes of a last partial
/// cluster are copied.
///
/// The source is opened denying writers for the whole clone: while another handle has it open for writing (an
/// attached VHDX, for example), the call fails with `InUse` and creates nothing. Returns `Ok(false)`, leaving
/// nothing behind, when the source's volume can't share clusters (NTFS), the source is shorter than one cluster (so
/// nothing would be shared), or its file system refuses this clone (`ERROR_NOT_SUPPORTED`, `ERROR_INVALID_FUNCTION`):
/// `Ok(true)` always means at least one cluster is shared. `destination` must not exist, and an existing file there is
/// never touched; a clone that fails part way removes the destination this call created. The steps follow Microsoft's block-cloning rules: the destination is sparse while clusters
/// are cloned, carries the source's integrity-stream setting, has the source's length before any cluster is cloned,
/// and each call clones less than 4 GiB that begin and end on cluster boundaries within the destination's end of
/// file. A last cluster the file only partly fills is copied (at most one cluster, 4 or 64 KiB).
pub fn clone_file(source: &Path, destination: &Path) -> Result<bool, BlockdiffError> {
	let src =
		OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(source).map_err(|error| {
			if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) {
				BlockdiffError::InUse {
					reason: format!(
						"another program has '{}' open for writing, so it can't be cloned",
						source.display()
					),
				}
			} else {
				BlockdiffError::io(format!("open '{}'", source.display()), error)
			}
		})?;
	if volume_flags(&src, source)? & FILE_SUPPORTS_BLOCK_REFCOUNTING == 0 {
		return Ok(false);
	}
	let integrity = integrity_information(&src).map_err(|error| {
		BlockdiffError::io(format!("read the integrity setting of '{}'", source.display()), error)
	})?;
	let cluster = u64::from(integrity.ClusterSizeInBytes);
	if cluster == 0 || !cluster.is_power_of_two() {
		return Ok(false);
	}
	let metadata = src
		.metadata()
		.map_err(|error| BlockdiffError::io(format!("stat '{}'", source.display()), error))?;
	let length = metadata.len();
	// A file shorter than one cluster has no cluster to share: its "clone" would only copy bytes.
	if length < cluster {
		return Ok(false);
	}
	let source_sparse = metadata.file_attributes() & FILE_ATTRIBUTE_SPARSE_FILE != 0;

	let dest = OpenOptions::new()
		.read(true)
		.write(true)
		.create_new(true)
		.share_mode(0)
		.open(destination)
		.map_err(|error| BlockdiffError::io(format!("create '{}'", destination.display()), error))?;
	let cloned = clone_contents(&src, &dest, length, &integrity, cluster, source_sparse);
	if let Err(error) = cloned {
		drop(dest);
		// Only the destination this call created is removed: an existing file there failed `create_new` above.
		let removed = fs::remove_file(destination);
		// The file system won't clone these files: the caller may read them another way.
		let cannot_clone = matches!(
			error.raw_os_error(),
			Some(code) if code == ERROR_NOT_SUPPORTED as i32 || code == ERROR_INVALID_FUNCTION as i32
		);
		if cannot_clone && removed.is_ok() {
			return Ok(false);
		}
		return Err(BlockdiffError::io(
			format!("block-clone '{}' to '{}'", source.display(), destination.display()),
			error,
		));
	}
	Ok(true)
}

/// Clones the first `length` bytes of `src` into `dest`, which must be open for writing on the same volume: `dest`
/// becomes sparse while clusters are cloned, takes `integrity`'s setting and `length`, shares the whole clusters, and
/// gets the bytes of a last partial cluster copied. It stays sparse only when `sparse` (the source is).
fn clone_contents(
	src: &File,
	dest: &File,
	length: u64,
	integrity: &FSCTL_GET_INTEGRITY_INFORMATION_BUFFER,
	cluster: u64,
	sparse: bool,
) -> io::Result<()> {
	set_sparse(dest, true)?;
	// Dev Drive may refuse the setting; the clone then says whether the volume needed it.
	let _ = set_integrity_information(dest, integrity);
	dest.set_len(length)?;
	let (regions, tail) = clone_regions(length, cluster);
	for (offset, count) in regions {
		duplicate_extents(src, dest, offset, count)?;
	}
	copy_range(
		|buf, at| src.seek_read(buf, at),
		|buf, at| dest.seek_write(buf, at),
		tail,
		length - tail,
	)?;
	if !sparse {
		set_sparse(dest, false)?;
	}
	Ok(())
}

/// Fills `dest`, an empty file open for reading and writing, with a block clone of the base image at `base_path` and
/// checks it, so applying a diff starts from the base without copying it: `Ok(true)` once `dest` holds the base's
/// `expected_size` bytes, whose SHA-256 (read back from `dest`) is `expected_sha256` when given. `Ok(false)`, with
/// `dest` empty again, when the base can't be cloned into it: its volume can't share clusters, it is shorter than one
/// cluster, the two are on different volumes, another program has the base open for writing, or the clone fails; the
/// caller then copies it.
pub fn clone_base_into(
	base_path: &Path,
	dest: &mut File,
	dest_path: &Path,
	expected_size: u64,
	expected_sha256: Option<&str>,
) -> Result<bool, BlockdiffError> {
	let Ok(base) = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(base_path) else {
		return Ok(false);
	};
	if volume_flags(&base, base_path)? & FILE_SUPPORTS_BLOCK_REFCOUNTING == 0 {
		return Ok(false);
	}
	let Ok(integrity) = integrity_information(&base) else { return Ok(false) };
	let cluster = u64::from(integrity.ClusterSizeInBytes);
	if cluster == 0 || !cluster.is_power_of_two() {
		return Ok(false);
	}
	let metadata = base
		.metadata()
		.map_err(|error| BlockdiffError::io(format!("stat '{}'", base_path.display()), error))?;
	if metadata.len() != expected_size {
		return Err(BlockdiffError::BaseSizeMismatch {
			expected: expected_size,
			actual: metadata.len(),
		});
	}
	if expected_size < cluster {
		return Ok(false);
	}
	let sparse = metadata.file_attributes() & FILE_ATTRIBUTE_SPARSE_FILE != 0;
	if clone_contents(&base, dest, expected_size, &integrity, cluster, sparse).is_err() {
		// Empty again, so the caller's copy starts from nothing.
		let reset = dest.set_len(0).and_then(|()| set_sparse(dest, false));
		return reset.map(|()| false).map_err(|error| {
			BlockdiffError::io(format!("empty '{}' after a failed clone", dest_path.display()), error)
		});
	}
	if let Some(expected) = expected_sha256 {
		let actual = sha256_of(dest, dest_path)?;
		let expected = expected.to_ascii_lowercase();
		if actual != expected {
			return Err(BlockdiffError::BaseHashMismatch { expected, actual });
		}
	}
	Ok(true)
}

/// Lowercase hex SHA-256 of every byte of `file`, read from its start.
fn sha256_of(file: &mut File, path: &Path) -> Result<String, BlockdiffError> {
	use sha2::{Digest, Sha256};
	use std::io::{Read, Seek, SeekFrom};
	file
		.seek(SeekFrom::Start(0))
		.map_err(|error| BlockdiffError::io(format!("seek '{}'", path.display()), error))?;
	let mut hasher = Sha256::new();
	let mut buf = vec![0u8; 1 << 20];
	loop {
		let n = file
			.read(&mut buf)
			.map_err(|error| BlockdiffError::io(format!("read '{}'", path.display()), error))?;
		if n == 0 {
			break;
		}
		hasher.update(&buf[..n]);
	}
	Ok(crate::platform::content::hex_lower(&hasher.finalize()))
}

/// The regions to block-clone for a file of `length` bytes on a volume with `cluster`-byte clusters, as `(offset,
/// count)` pairs, and the offset where the bytes to copy instead begin. Each region begins and ends on a cluster
/// boundary, stays within the file, and is under 4 GiB; together they cover the whole clusters from the start of the
/// file, and the bytes after them (less than one cluster) are copied.
fn clone_regions(length: u64, cluster: u64) -> (Vec<(u64, u64)>, u64) {
	let aligned = length / cluster * cluster;
	let most = (4u64 << 30) - cluster;
	let mut regions = Vec::new();
	let mut offset = 0u64;
	while offset < aligned {
		let count = most.min(aligned - offset);
		regions.push((offset, count));
		offset += count;
	}
	(regions, aligned)
}

/// Copies `len` bytes at `offset` with `read_at` and writes them at the same offset with `write_at` (each takes a
/// buffer and an offset and returns how many bytes it moved). A read or a write that moves nothing is an error.
fn copy_range(
	read_at: impl Fn(&mut [u8], u64) -> io::Result<usize>,
	write_at: impl Fn(&[u8], u64) -> io::Result<usize>,
	offset: u64,
	len: u64,
) -> io::Result<()> {
	let mut buf = vec![0u8; usize::try_from(len).unwrap_or(usize::MAX)];
	let mut done = 0usize;
	while done < buf.len() {
		let read = read_at(&mut buf[done..], offset + done as u64)?;
		if read == 0 {
			return Err(io::Error::new(
				io::ErrorKind::UnexpectedEof,
				"the source ended while cloning it",
			));
		}
		done += read;
	}
	let mut written = 0usize;
	while written < buf.len() {
		let wrote = write_at(&buf[written..], offset + written as u64)?;
		if wrote == 0 {
			return Err(io::Error::new(io::ErrorKind::WriteZero, "the clone took no more bytes"));
		}
		written += wrote;
	}
	Ok(())
}

fn volume_flags(file: &File, path: &Path) -> Result<u32, BlockdiffError> {
	let mut flags = 0u32;
	// SAFETY: the handle stays open for the call; only the flags out-parameter is written.
	let ok = unsafe {
		GetVolumeInformationByHandleW(
			file.as_raw_handle() as HANDLE,
			std::ptr::null_mut(),
			0,
			std::ptr::null_mut(),
			std::ptr::null_mut(),
			&mut flags,
			std::ptr::null_mut(),
			0,
		)
	};
	if ok == 0 {
		return Err(BlockdiffError::io(
			format!("read the volume flags of '{}'", path.display()),
			io::Error::last_os_error(),
		));
	}
	Ok(flags)
}

fn control(
	file: &File,
	code: u32,
	input: *const core::ffi::c_void,
	input_len: usize,
	output: *mut core::ffi::c_void,
	output_len: usize,
) -> io::Result<()> {
	let mut returned = 0u32;
	// SAFETY: the buffers are valid for the lengths given and outlive the synchronous call; the handle stays open.
	let ok = unsafe {
		DeviceIoControl(
			file.as_raw_handle() as HANDLE,
			code,
			input,
			input_len as u32,
			output,
			output_len as u32,
			&mut returned,
			std::ptr::null_mut(),
		)
	};
	if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

fn set_sparse(file: &File, sparse: bool) -> io::Result<()> {
	let flag: u8 = u8::from(sparse);
	control(
		file,
		FSCTL_SET_SPARSE,
		(&raw const flag).cast(),
		size_of::<u8>(),
		std::ptr::null_mut(),
		0,
	)
}

fn integrity_information(file: &File) -> io::Result<FSCTL_GET_INTEGRITY_INFORMATION_BUFFER> {
	let mut info = FSCTL_GET_INTEGRITY_INFORMATION_BUFFER {
		ChecksumAlgorithm: 0,
		Reserved: 0,
		Flags: 0,
		ChecksumChunkSizeInBytes: 0,
		ClusterSizeInBytes: 0,
	};
	control(
		file,
		FSCTL_GET_INTEGRITY_INFORMATION,
		std::ptr::null(),
		0,
		(&raw mut info).cast(),
		size_of::<FSCTL_GET_INTEGRITY_INFORMATION_BUFFER>(),
	)?;
	Ok(info)
}

fn set_integrity_information(
	file: &File,
	from: &FSCTL_GET_INTEGRITY_INFORMATION_BUFFER,
) -> io::Result<()> {
	let info = FSCTL_SET_INTEGRITY_INFORMATION_BUFFER {
		ChecksumAlgorithm: from.ChecksumAlgorithm,
		Reserved: 0,
		Flags: from.Flags,
	};
	control(
		file,
		FSCTL_SET_INTEGRITY_INFORMATION,
		(&raw const info).cast(),
		size_of::<FSCTL_SET_INTEGRITY_INFORMATION_BUFFER>(),
		std::ptr::null_mut(),
		0,
	)
}

fn duplicate_extents(source: &File, dest: &File, offset: u64, count: u64) -> io::Result<()> {
	let to_i64 = |value: u64| {
		i64::try_from(value)
			.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "offset out of range"))
	};
	let data = DUPLICATE_EXTENTS_DATA {
		FileHandle: source.as_raw_handle() as HANDLE,
		SourceFileOffset: to_i64(offset)?,
		TargetFileOffset: to_i64(offset)?,
		ByteCount: to_i64(count)?,
	};
	control(
		dest,
		FSCTL_DUPLICATE_EXTENTS_TO_FILE,
		(&raw const data).cast(),
		size_of::<DUPLICATE_EXTENTS_DATA>(),
		std::ptr::null_mut(),
		0,
	)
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
			max_target_bytes: None,
			range_budget: None,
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
			max_target_bytes: None,
			range_budget: None,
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

	/// A new folder for one clone test: under `ATOMIC_BLOCKDIFF_REFS_DIR` (a folder on ReFS or a Dev Drive) when it is
	/// set, else under the temporary folder. Also says whether the folder is meant to block-clone.
	fn clone_test_dir(name: &str) -> (std::path::PathBuf, bool) {
		let refs = std::env::var_os("ATOMIC_BLOCKDIFF_REFS_DIR").map(std::path::PathBuf::from);
		let on_refs = refs.is_some();
		let dir = refs
			.unwrap_or_else(std::env::temp_dir)
			.join(format!("atomic-blockdiff-clone-{name}-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();
		(dir, on_refs)
	}

	fn pattern(len: usize) -> Vec<u8> {
		(0..len).map(|i| (i * 31 % 251) as u8).collect()
	}

	#[test]
	fn clone_file_shares_the_whole_file_where_the_volume_can_and_creates_nothing_elsewhere() {
		let (dir, on_refs) = clone_test_dir("copy");
		// Lengths that end inside a cluster (one byte past 4 KiB; part way into a 64 KiB cluster) and one that ends on
		// a cluster boundary. A file shorter than one cluster is never cloned: it would share nothing.
		for length in [1, 4_097, 3 * 65_536 + 12_345, 2 * 65_536] {
			let source = dir.join(format!("image-{length}.vhdx"));
			let bytes = pattern(length);
			fs::write(&source, &bytes).unwrap();
			let dest = dir.join(format!("clone-{length}.vhdx"));
			let cluster = integrity_information(&File::open(&source).unwrap())
				.map_or(0, |info| u64::from(info.ClusterSizeInBytes));

			let cloned = clone_file(&source, &dest).unwrap();

			if on_refs {
				assert_eq!(
					cloned,
					length as u64 >= cluster,
					"a {length}-byte file on {cluster}-byte clusters is cloned exactly when it holds a whole cluster"
				);
			}
			if cloned {
				assert_eq!(fs::read(&dest).unwrap(), bytes, "a clone of {length} bytes");
				// The clone is a file of its own: writing it leaves the source as it was.
				fs::write(&dest, b"changed").unwrap();
				assert_eq!(fs::read(&source).unwrap(), bytes);
			} else {
				assert!(!dest.exists());
			}
		}
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn clone_file_refuses_a_source_another_handle_has_open_for_writing() {
		let (dir, _) = clone_test_dir("writer");
		let source = dir.join("image.vhdx");
		fs::write(&source, pattern(65_536)).unwrap();
		let writer = OpenOptions::new().write(true).open(&source).unwrap();
		let dest = dir.join("clone.vhdx");

		let err = clone_file(&source, &dest).unwrap_err();

		assert_eq!(err.code(), "IN_USE");
		assert!(err.to_string().contains("open for writing"), "{err}");
		assert!(!dest.exists());
		drop(writer);
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn clone_file_never_replaces_an_existing_file() {
		let (dir, on_refs) = clone_test_dir("exists");
		let source = dir.join("image.vhdx");
		fs::write(&source, pattern(65_536)).unwrap();
		let dest = dir.join("clone.vhdx");
		fs::write(&dest, b"keep").unwrap();

		let outcome = clone_file(&source, &dest);

		if on_refs {
			assert_eq!(outcome.unwrap_err().code(), "IO");
		} else {
			assert!(!matches!(outcome, Ok(true)));
		}
		assert_eq!(fs::read(&dest).unwrap(), b"keep");
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn applying_a_diff_starts_from_a_block_clone_of_the_base_where_the_volume_can_and_checks_it() {
		let (dir, on_refs) = clone_test_dir("apply");
		let base = dir.join("base.img");
		let target = dir.join("target.img");
		let base_bytes = pattern(5 * 65_536 + 4_096);
		fs::write(&base, &base_bytes).unwrap();
		let mut target_bytes = base_bytes.clone();
		target_bytes[70_000..74_096].fill(0x5a);
		fs::write(&target, &target_bytes).unwrap();
		let bdiff = dir.join("diff.bdiff");
		create_diff(&CreateOptions {
			bdiff_output: &bdiff,
			target_file: &target,
			base_file: Some(&base),
			engine: EngineRequest::Auto,
			base_block_hashes: None,
			base_size: None,
			verify: false,
			max_target_bytes: None,
			range_budget: None,
		})
		.unwrap();
		let base_sha = crate::sha256_file(&base).unwrap();
		let restored = dir.join("restored.img");

		let applied = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &restored,
			base_file: Some(&base),
			expected_base_sha256: Some(&base_sha),
			allow_no_base: false,
			verify: true,
		})
		.unwrap();

		assert_eq!(applied.used_reflink, on_refs, "the base is cloned exactly where the volume can");
		assert_eq!(fs::read(&restored).unwrap(), target_bytes);
		assert_eq!(fs::read(&base).unwrap(), base_bytes, "the base is left as it was");

		// A base whose bytes aren't the expected ones is refused, cloned or copied.
		let wrong = "0".repeat(64);
		let err = apply_diff(&ApplyOptions {
			bdiff_input: &bdiff,
			target_file: &dir.join("refused.img"),
			base_file: Some(&base),
			expected_base_sha256: Some(&wrong),
			allow_no_base: false,
			verify: false,
		})
		.unwrap_err();
		assert_eq!(err.code(), "BASE_HASH_MISMATCH");
		assert!(!dir.join("refused.img").exists());
		let _ = fs::remove_dir_all(&dir);
	}

	#[test]
	fn clone_regions_stay_on_cluster_boundaries_inside_the_file_and_leave_only_a_partial_cluster_to_copy()
	 {
		let gib = 1u64 << 30;
		for cluster in [4_096u64, 65_536] {
			for length in [0, 1, 4_095, 4_096, 4_097, 3 * 65_536 + 12_345, 4 * gib, 9 * gib + 5] {
				let (regions, tail) = clone_regions(length, cluster);
				let mut next = 0u64;
				for (offset, count) in &regions {
					assert_eq!(
						*offset, next,
						"regions follow each other from the start ({length}, {cluster})"
					);
					assert!(
						*count > 0 && *count < 4 * gib,
						"each region is under 4 GiB ({length}, {cluster})"
					);
					assert_eq!(offset % cluster, 0);
					assert_eq!((offset + count) % cluster, 0, "each region ends on a cluster boundary");
					assert!(
						offset + count <= length,
						"no region runs past the end of the file ({length}, {cluster})"
					);
					next = offset + count;
				}
				assert_eq!(tail, next, "the copied bytes start where the regions end");
				assert!(
					length - tail < cluster,
					"only a partial cluster is copied ({length}, {cluster})"
				);
			}
		}
	}

	#[test]
	fn copy_range_moves_every_byte_through_short_reads_and_writes() {
		let source: Vec<u8> = pattern(10_000);
		let dest = std::cell::RefCell::new(vec![0u8; 10_000]);
		copy_range(
			|buf, at| {
				// At most 3 bytes per read, as a read may return fewer bytes than asked.
				let n = buf.len().min(3).min(source.len() - at as usize);
				buf[..n].copy_from_slice(&source[at as usize..at as usize + n]);
				Ok(n)
			},
			|buf, at| {
				let n = buf.len().min(5);
				dest.borrow_mut()[at as usize..at as usize + n].copy_from_slice(&buf[..n]);
				Ok(n)
			},
			4_096,
			5_904,
		)
		.unwrap();
		assert_eq!(dest.borrow()[4_096..], source[4_096..]);
		assert!(
			dest.borrow()[..4_096].iter().all(|&b| b == 0),
			"nothing before the offset is written"
		);
	}

	#[test]
	fn copy_range_fails_when_a_write_makes_no_progress() {
		let err = copy_range(|buf, _| Ok(buf.len()), |_, _| Ok(0), 0, 4_096).unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::WriteZero);
	}

	#[test]
	fn copy_range_fails_when_the_source_ends_early() {
		let err = copy_range(|_, _| Ok(0), |buf, _| Ok(buf.len()), 0, 4_096).unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
	}
}
