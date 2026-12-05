// Windows ReFS (`FSCTL_GET_RETRIEVAL_POINTERS` + `FSCTL_DUPLICATE_EXTENTS_TO_FILE`) and
// NTFS portable content fallback. Produces and consumes the exact same `BDIFFv1\0` wire format.

use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use windows_sys::Win32::Foundation::{ERROR_HANDLE_EOF, ERROR_MORE_DATA, HANDLE};
use windows_sys::Win32::Storage::FileSystem::{
	BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_COMPRESSED, FILE_ATTRIBUTE_ENCRYPTED,
	FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_SPARSE_FILE, FlushFileBuffers, GetDiskFreeSpaceW,
	GetFileInformationByHandle, GetVolumeInformationByHandleW, GetVolumePathNameW,
};

const FILE_SUPPORTS_BLOCK_REFCOUNTING: u32 = 0x0800_0000;
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::{
	DUPLICATE_EXTENTS_DATA, FSCTL_DUPLICATE_EXTENTS_TO_FILE, FSCTL_GET_RETRIEVAL_POINTERS,
	FSCTL_SET_SPARSE, STARTING_VCN_INPUT_BUFFER,
};

use crate::atomic_file::TempOutput;
use crate::diff::{Extent, diff_ranges};
use crate::error::BlockdiffError;
use crate::format::{BDiffHeader, BLOCK_SIZE, serialize_header};
use crate::platform::content::{
	check_no_base_allowed, copy_and_verify_base, copy_exact_buffered, create_diff_content,
	read_and_validate_header, verify_temp_base,
};
use crate::platform::{CapabilityReport, CaptureEngine, FileExtent};
use crate::{ApplyOptions, ApplyResult, CreateResult};

/// Maximum single `FSCTL_DUPLICATE_EXTENTS_TO_FILE` byte count (< 4 GiB, aligned down to 1 GiB).
const MAX_DUPLICATE_CHUNK: u64 = 1024 * 1024 * 1024;

#[repr(C)]
struct RetrievalPointersExtent {
	next_vcn: i64,
	lcn: i64,
}

#[repr(C)]
struct RetrievalPointersHeader {
	extent_count: u32,
	_padding: u32,
	starting_vcn: i64,
}

struct VolumeInfo {
	fs_type: String,
	supports_refcount: bool,
	cluster_size: u64,
}

fn wide_null(path: &Path) -> Vec<u16> {
	path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn query_volume_info_for_file(file: &File, path: &Path) -> Result<VolumeInfo, BlockdiffError> {
	let mut fs_name = [0u16; 64];
	let mut flags: u32 = 0;
	let ok = unsafe {
		GetVolumeInformationByHandleW(
			file.as_raw_handle() as HANDLE,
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
			format!("GetVolumeInformationByHandleW failed on '{}'", path.display()),
			io::Error::last_os_error(),
		));
	}
	let nul = fs_name.iter().position(|&c| c == 0).unwrap_or(fs_name.len());
	let fs_type = String::from_utf16_lossy(&fs_name[..nul]).to_ascii_lowercase();
	let supports_refcount = (flags & FILE_SUPPORTS_BLOCK_REFCOUNTING) != 0;
	let cluster_size = query_cluster_size(path).unwrap_or(BLOCK_SIZE);
	Ok(VolumeInfo { fs_type, supports_refcount, cluster_size })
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

fn file_handle_info(
	file: &File,
	path: &Path,
) -> Result<BY_HANDLE_FILE_INFORMATION, BlockdiffError> {
	let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
	if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
		return Err(BlockdiffError::io(
			format!("GetFileInformationByHandle failed on '{}'", path.display()),
			io::Error::last_os_error(),
		));
	}
	Ok(info)
}

fn flush_file(file: &File, path: &Path) -> Result<(), BlockdiffError> {
	if unsafe { FlushFileBuffers(file.as_raw_handle() as HANDLE) } == 0 {
		let err = io::Error::last_os_error();
		// Read-only handles can return ERROR_ACCESS_DENIED on FlushFileBuffers; ignore that on read handles.
		if err.kind() != io::ErrorKind::PermissionDenied {
			return Err(BlockdiffError::io(
				format!("FlushFileBuffers failed on '{}'", path.display()),
				err,
			));
		}
	}
	Ok(())
}

fn read_retrieval_pointers(
	file: &File,
	path: &Path,
	file_size: u64,
	cluster_size: u64,
) -> Result<Vec<Extent>, BlockdiffError> {
	flush_file(file, path)?;
	let info = file_handle_info(file, path)?;
	if (info.dwFileAttributes & FILE_ATTRIBUTE_COMPRESSED) != 0 {
		return Err(BlockdiffError::UnsafeFileState {
			offset: 0,
			flag: "COMPRESSED",
			message: "File uses NTFS/ReFS compression",
		});
	}
	if (info.dwFileAttributes & FILE_ATTRIBUTE_ENCRYPTED) != 0 {
		return Err(BlockdiffError::UnsafeFileState {
			offset: 0,
			flag: "ENCRYPTED",
			message: "File uses EFS encryption",
		});
	}
	if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		return Err(BlockdiffError::UnsafeFileState {
			offset: 0,
			flag: "REPARSE_POINT",
			message: "File is a reparse point",
		});
	}

	if file_size == 0 {
		return Ok(Vec::new());
	}

	let header_size = std::mem::size_of::<RetrievalPointersHeader>();
	let entry_size = std::mem::size_of::<RetrievalPointersExtent>();
	let batch_entries = 256usize;
	let mut out_buf = vec![0u8; header_size + batch_entries * entry_size];
	let mut extents = Vec::new();
	let mut starting_vcn: i64 = 0;

	loop {
		let input = STARTING_VCN_INPUT_BUFFER { StartingVcn: starting_vcn };
		let mut bytes_returned: u32 = 0;
		let ok = unsafe {
			DeviceIoControl(
				file.as_raw_handle() as HANDLE,
				FSCTL_GET_RETRIEVAL_POINTERS,
				&input as *const _ as *const _,
				std::mem::size_of::<STARTING_VCN_INPUT_BUFFER>() as u32,
				out_buf.as_mut_ptr() as *mut _,
				out_buf.len() as u32,
				&mut bytes_returned,
				std::ptr::null_mut(),
			)
		};

		let more = if ok != 0 {
			false
		} else {
			let err = io::Error::last_os_error();
			let raw = err.raw_os_error().map(|c| c as u32);
			if raw == Some(ERROR_MORE_DATA) {
				true
			} else if raw == Some(ERROR_HANDLE_EOF) {
				if extents.is_empty() && file_size > 0 {
					// Small resident NTFS file stored inside MFT: no nonresident clusters.
					return Err(BlockdiffError::UnsafeFileState {
						offset: 0,
						flag: "RESIDENT",
						message: "File data is resident in filesystem metadata",
					});
				}
				break;
			} else {
				return Err(BlockdiffError::unsupported(format!(
					"FSCTL_GET_RETRIEVAL_POINTERS failed on '{}': {err}",
					path.display()
				)));
			}
		};

		if (bytes_returned as usize) < header_size {
			return Err(BlockdiffError::corrupt("truncated RETRIEVAL_POINTERS_BUFFER response"));
		}

		// SAFETY: `out_buf` is large enough for the header and returned extents.
		let hdr =
			unsafe { std::ptr::read_unaligned(out_buf.as_ptr() as *const RetrievalPointersHeader) };
		let count = hdr.extent_count as usize;
		let max_count = (bytes_returned as usize - header_size) / entry_size;
		let actual_count = count.min(max_count);
		let mut prev_vcn = hdr.starting_vcn;

		for i in 0..actual_count {
			let ptr = unsafe { out_buf.as_ptr().add(header_size + i * entry_size) };
			let ext = unsafe { std::ptr::read_unaligned(ptr as *const RetrievalPointersExtent) };
			if ext.next_vcn <= prev_vcn {
				return Err(BlockdiffError::corrupt("non-increasing VCN in retrieval pointers"));
			}
			let vcn_len = u64::try_from(ext.next_vcn - prev_vcn)
				.map_err(|_| BlockdiffError::corrupt("negative VCN extent length"))?;
			if ext.lcn >= 0 {
				let logical_offset = u64::try_from(prev_vcn)
					.ok()
					.and_then(|v| v.checked_mul(cluster_size))
					.ok_or_else(|| BlockdiffError::corrupt("logical cluster offset overflows u64"))?;
				let physical_offset = u64::try_from(ext.lcn)
					.ok()
					.and_then(|v| v.checked_mul(cluster_size))
					.ok_or_else(|| BlockdiffError::corrupt("physical cluster offset overflows u64"))?;
				let length = vcn_len
					.checked_mul(cluster_size)
					.ok_or_else(|| BlockdiffError::corrupt("extent byte length overflows u64"))?;
				extents.push(Extent { logical_offset, physical_offset, length, shared: true });
			}
			prev_vcn = ext.next_vcn;
		}

		if !more || actual_count == 0 {
			break;
		}
		starting_vcn = prev_vcn;
	}

	Ok(extents)
}

fn set_sparse(file: &File) -> io::Result<()> {
	let mut bytes_returned = 0u32;
	let ok = unsafe {
		DeviceIoControl(
			file.as_raw_handle() as HANDLE,
			FSCTL_SET_SPARSE,
			std::ptr::null(),
			0,
			std::ptr::null_mut(),
			0,
			&mut bytes_returned,
			std::ptr::null_mut(),
		)
	};
	if ok != 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

fn duplicate_extents(
	src: &File,
	dst: &File,
	src_offset: u64,
	dst_offset: u64,
	length: u64,
	cluster_size: u64,
) -> io::Result<()> {
	if length == 0 {
		return Ok(());
	}
	if !src_offset.is_multiple_of(cluster_size)
		|| !dst_offset.is_multiple_of(cluster_size)
		|| !length.is_multiple_of(cluster_size)
	{
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"duplicate extents require cluster-aligned offsets and length",
		));
	}
	let mut done = 0u64;
	while done < length {
		let chunk = (length - done).min(MAX_DUPLICATE_CHUNK);
		let chunk_aligned = chunk - (chunk % cluster_size);
		let byte_count = if chunk_aligned == 0 { length - done } else { chunk_aligned };
		let req = DUPLICATE_EXTENTS_DATA {
			FileHandle: src.as_raw_handle() as HANDLE,
			SourceFileOffset: i64::try_from(src_offset + done)
				.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "src offset overflow"))?,
			TargetFileOffset: i64::try_from(dst_offset + done)
				.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "dst offset overflow"))?,
			ByteCount: i64::try_from(byte_count)
				.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "byte count overflow"))?,
		};
		let mut bytes_returned = 0u32;
		let ok = unsafe {
			DeviceIoControl(
				dst.as_raw_handle() as HANDLE,
				FSCTL_DUPLICATE_EXTENTS_TO_FILE,
				&req as *const _ as *const _,
				std::mem::size_of::<DUPLICATE_EXTENTS_DATA>() as u32,
				std::ptr::null_mut(),
				0,
				&mut bytes_returned,
				std::ptr::null_mut(),
			)
		};
		if ok == 0 {
			return Err(io::Error::last_os_error());
		}
		done += byte_count;
	}
	Ok(())
}

pub fn probe(dir: &Path) -> Result<CapabilityReport, BlockdiffError> {
	let probe_anchor = dir.join(".blockdiff-probe");
	let mut src = TempOutput::create_next_to(&probe_anchor, "probe-src")?;
	let vol = query_volume_info_for_file(src.file(), src.path())?;
	let probe_len = vol.cluster_size.max(BLOCK_SIZE);
	let zeros = vec![0x5Au8; usize::try_from(probe_len).unwrap_or(BLOCK_SIZE as usize)];
	src.file_mut()
		.write_all(&zeros)
		.map_err(|e| BlockdiffError::io("Failed to write capability probe file", e))?;
	src.file()
		.sync_all()
		.map_err(|e| BlockdiffError::io("Failed to sync capability probe file", e))?;

	let src_exts = read_retrieval_pointers(src.file(), src.path(), probe_len, vol.cluster_size);
	let block_map_ok = matches!(&src_exts, Ok(exts) if !exts.is_empty());

	let mut range_clone_ok = false;
	if vol.supports_refcount && block_map_ok {
		let dst = TempOutput::create_next_to(&probe_anchor, "probe-dst")?;
		if dst.file().set_len(probe_len).is_ok()
			&& duplicate_extents(src.file(), dst.file(), 0, 0, probe_len, vol.cluster_size).is_ok()
			&& let (Ok(s), Ok(d)) = (
				&src_exts,
				read_retrieval_pointers(dst.file(), dst.path(), probe_len, vol.cluster_size),
			) {
			range_clone_ok = !d.is_empty() && s[0].physical_offset == d[0].physical_offset;
		}
	}

	let (recommended_engine, reason) = if range_clone_ok && vol.cluster_size == BLOCK_SIZE {
		(CaptureEngine::MetadataOnly, None)
	} else if range_clone_ok {
		(
			CaptureEngine::CloneBase,
			Some(format!(
				"ReFS volume uses {} KiB clusters (bdiff header aligns to 4 KiB); using clone-base tier",
				vol.cluster_size / 1024
			)),
		)
	} else {
		(
			CaptureEngine::Content,
			Some(format!(
				"volume filesystem '{}' does not support ReFS block cloning; using content diffing",
				vol.fs_type
			)),
		)
	};

	Ok(CapabilityReport {
		platform: "windows".to_string(),
		fs_type: vol.fs_type,
		block_map: block_map_ok,
		whole_file_clone: range_clone_ok,
		range_clone: range_clone_ok && vol.cluster_size == BLOCK_SIZE,
		block_size: BLOCK_SIZE,
		cluster_size: vol.cluster_size,
		recommended_engine,
		reason,
	})
}

pub fn create_diff_refs(
	bdiff_output: &Path,
	target_path: &Path,
	base_path: Option<&Path>,
	require_metadata_only: bool,
) -> Result<CreateResult, BlockdiffError> {
	let mut target = File::open(target_path).map_err(|err| {
		BlockdiffError::io(format!("Failed to open target file '{}'", target_path.display()), err)
	})?;
	let target_info = file_handle_info(&target, target_path)?;
	let target_size = target
		.metadata()
		.map_err(|err| {
			BlockdiffError::io(format!("Failed to stat '{}'", target_path.display()), err)
		})?
		.len();
	if target_size > i64::MAX as u64 {
		return Err(BlockdiffError::invalid_input("target file size exceeds i64::MAX"));
	}

	let vol = query_volume_info_for_file(&target, target_path)?;
	if !vol.supports_refcount {
		return Err(BlockdiffError::unsupported(format!(
			"volume filesystem '{}' does not support ReFS block cloning",
			vol.fs_type
		)));
	}
	if require_metadata_only && vol.cluster_size != BLOCK_SIZE {
		return Err(BlockdiffError::unsupported(format!(
			"metadata-only requires 4 KiB ReFS clusters; volume has {} byte clusters",
			vol.cluster_size
		)));
	}

	let target_extents =
		read_retrieval_pointers(&target, target_path, target_size, vol.cluster_size)?;
	let (base_size, base_extents, shared_found) = if let Some(bp) = base_path {
		let base = File::open(bp).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", bp.display()), err)
		})?;
		let base_info = file_handle_info(&base, bp)?;
		if base_info.dwVolumeSerialNumber != target_info.dwVolumeSerialNumber {
			return Err(BlockdiffError::unsupported("target and base files are on different volumes"));
		}
		let b_size = base
			.metadata()
			.map_err(|err| {
				BlockdiffError::io(format!("Failed to stat base file '{}'", bp.display()), err)
			})?
			.len();
		let b_exts = read_retrieval_pointers(&base, bp, b_size, vol.cluster_size)?;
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
	let header = BDiffHeader::new(target_size, base_size, ranges);
	let header_bytes = serialize_header(&header)?;
	let diff_data_bytes = header.total_diff_bytes()?;
	let bdiff_file_bytes = (header_bytes.len() as u64)
		.checked_add(diff_data_bytes)
		.ok_or_else(|| BlockdiffError::corrupt("bdiff file size overflows u64"))?;

	let mut temp = TempOutput::create_next_to(bdiff_output, "create")?;
	let temp_path = temp.path().to_path_buf();
	if (target_info.dwFileAttributes & FILE_ATTRIBUTE_SPARSE_FILE) != 0 {
		let _ = set_sparse(temp.file());
	}
	temp.file().set_len(bdiff_file_bytes).map_err(|err| {
		BlockdiffError::io(format!("Failed to pre-size '{}'", temp_path.display()), err)
	})?;
	temp.file_mut().write_all(&header_bytes).map_err(|err| {
		BlockdiffError::io(format!("Failed to write header to '{}'", temp_path.display()), err)
	})?;

	let temp_info = file_handle_info(temp.file(), &temp_path)?;
	let same_vol = temp_info.dwVolumeSerialNumber == target_info.dwVolumeSerialNumber;
	let mut buf = vec![0u8; 256 * 1024];
	let mut out_offset = header_bytes.len() as u64;
	let mut used_range_clone = false;

	for range in &header.ranges {
		let cloned = if same_vol
			&& range.logical_offset.is_multiple_of(vol.cluster_size)
			&& out_offset.is_multiple_of(vol.cluster_size)
			&& range.length.is_multiple_of(vol.cluster_size)
		{
			duplicate_extents(
				&target,
				temp.file(),
				range.logical_offset,
				out_offset,
				range.length,
				vol.cluster_size,
			)
			.is_ok()
		} else {
			false
		};

		if cloned {
			used_range_clone = true;
		} else {
			target.seek(SeekFrom::Start(range.logical_offset)).map_err(|e| {
				BlockdiffError::io(format!("Failed to seek '{}'", target_path.display()), e)
			})?;
			temp.file_mut().seek(SeekFrom::Start(out_offset)).map_err(|e| {
				BlockdiffError::io(format!("Failed to seek '{}'", temp_path.display()), e)
			})?;
			copy_exact_buffered(
				&mut target,
				target_path,
				temp.file_mut(),
				&temp_path,
				range.length,
				&mut buf,
			)?;
		}
		out_offset += range.length;
	}

	temp.persist(bdiff_output)?;

	let engine = if vol.cluster_size == BLOCK_SIZE && (used_range_clone || header.ranges.is_empty())
	{
		CaptureEngine::MetadataOnly
	} else {
		CaptureEngine::CloneBase
	};

	Ok(CreateResult {
		engine,
		target_size,
		base_size,
		range_count: header.ranges.len(),
		diff_data_bytes,
		bdiff_file_bytes,
		shared_extents_found: shared_found,
		fallback_reason: None,
		bdiff_sha256: None,
	})
}

pub fn apply_diff_windows(options: &ApplyOptions<'_>) -> Result<ApplyResult, BlockdiffError> {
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
	let temp_vol = query_volume_info_for_file(temp.file(), &temp_path).ok();
	let temp_info = file_handle_info(temp.file(), &temp_path).ok();
	let mut buf = vec![0u8; 256 * 1024];
	let mut used_reflink = false;

	if let Some(base_path) = options.base_file {
		let mut base = File::open(base_path).map_err(|err| {
			BlockdiffError::io(format!("Failed to open base file '{}'", base_path.display()), err)
		})?;
		let actual_size = base
			.metadata()
			.map_err(|err| {
				BlockdiffError::io(format!("Failed to stat base file '{}'", base_path.display()), err)
			})?
			.len();
		if actual_size != header.base_size {
			return Err(BlockdiffError::BaseSizeMismatch {
				expected: header.base_size,
				actual: actual_size,
			});
		}

		let mut cloned_full_base = false;
		if let (Some(vol), Some(t_info), Ok(b_info)) =
			(&temp_vol, &temp_info, file_handle_info(&base, base_path))
			&& vol.supports_refcount
			&& b_info.dwVolumeSerialNumber == t_info.dwVolumeSerialNumber
		{
			if (b_info.dwFileAttributes & FILE_ATTRIBUTE_SPARSE_FILE) != 0 {
				let _ = set_sparse(temp.file());
			}
			let aligned_len = header.base_size - (header.base_size % vol.cluster_size);
			if aligned_len > 0
				&& temp.file().set_len(header.base_size).is_ok()
				&& duplicate_extents(&base, temp.file(), 0, 0, aligned_len, vol.cluster_size).is_ok()
			{
				used_reflink = true;
				if aligned_len < header.base_size {
					base.seek(SeekFrom::Start(aligned_len)).map_err(|e| {
						BlockdiffError::io(format!("Failed to seek '{}'", base_path.display()), e)
					})?;
					temp.file_mut().seek(SeekFrom::Start(aligned_len)).map_err(|e| {
						BlockdiffError::io(format!("Failed to seek '{}'", temp_path.display()), e)
					})?;
					copy_exact_buffered(
						&mut base,
						base_path,
						temp.file_mut(),
						&temp_path,
						header.base_size - aligned_len,
						&mut buf,
					)?;
				}
				// Verify size + SHA-256 directly on the cloned private temp (fixes A1 TOCTOU).
				verify_temp_base(
					temp.file_mut(),
					&temp_path,
					header.base_size,
					options.expected_base_sha256,
				)?;
				cloned_full_base = true;
			}
		}

		if !cloned_full_base {
			copy_and_verify_base(
				&mut base,
				base_path,
				temp.file_mut(),
				&temp_path,
				header.base_size,
				options.expected_base_sha256,
				&mut buf,
			)?;
		}
	}

	temp.file().set_len(header.target_size).map_err(|err| {
		BlockdiffError::io(format!("Failed to size temporary target '{}'", temp_path.display()), err)
	})?;

	let diff_info = file_handle_info(&diff_in, options.bdiff_input).ok();
	let mut in_offset = data_start;
	for range in &header.ranges {
		let cloned = match (&temp_vol, &temp_info, &diff_info) {
			(Some(vol), Some(t_info), Some(d_info))
				if vol.supports_refcount
					&& d_info.dwVolumeSerialNumber == t_info.dwVolumeSerialNumber
					&& in_offset.is_multiple_of(vol.cluster_size)
					&& range.logical_offset.is_multiple_of(vol.cluster_size)
					&& range.length.is_multiple_of(vol.cluster_size) =>
			{
				duplicate_extents(
					&diff_in,
					temp.file(),
					in_offset,
					range.logical_offset,
					range.length,
					vol.cluster_size,
				)
				.is_ok()
			},
			_ => false,
		};

		if !cloned {
			diff_in.seek(SeekFrom::Start(in_offset)).map_err(|e| {
				BlockdiffError::io(format!("Failed to seek '{}'", options.bdiff_input.display()), e)
			})?;
			temp.file_mut().seek(SeekFrom::Start(range.logical_offset)).map_err(|e| {
				BlockdiffError::io(format!("Failed to seek '{}'", temp_path.display()), e)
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

pub fn create_diff_windows_fallback(
	bdiff_output: &Path,
	target_path: &Path,
	base_path: Option<&Path>,
	base_block_hashes: Option<&[u8]>,
	explicit_base_size: Option<u64>,
) -> Result<CreateResult, BlockdiffError> {
	create_diff_content(
		bdiff_output,
		target_path,
		base_path,
		base_block_hashes,
		explicit_base_size,
		CaptureEngine::Content,
	)
}

pub fn view_file_extents(path: &Path) -> Result<Vec<FileExtent>, BlockdiffError> {
	let file = File::open(path)
		.map_err(|err| BlockdiffError::io(format!("Failed to open '{}'", path.display()), err))?;
	let size = file
		.metadata()
		.map_err(|err| BlockdiffError::io(format!("Failed to stat '{}'", path.display()), err))?
		.len();
	let vol = query_volume_info_for_file(&file, path)?;
	let exts = read_retrieval_pointers(&file, path, size, vol.cluster_size)?;
	Ok(exts
		.into_iter()
		.map(|e| FileExtent {
			logical_offset: e.logical_offset,
			physical_offset: e.physical_offset,
			length: e.length,
			shared: false,
			flags: "RETRIEVAL_POINTER".to_string(),
		})
		.collect())
}
