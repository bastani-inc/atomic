//! Folder handles on Windows: `NtCreateFile` relative to an open folder handle, with `FILE_OPEN_REPARSE_POINT` so no
//! link, junction or other reparse point is ever followed below the folder a handle was opened on.

use std::fs::File;
use std::io::{self, Read, Write};
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{null, null_mut};

use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
	FILE_CREATE, FILE_DIRECTORY_FILE, FILE_DIRECTORY_INFORMATION, FILE_LINK_INFORMATION,
	FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_FOR_BACKUP_INTENT, FILE_OPEN_REPARSE_POINT,
	FILE_RENAME_INFORMATION, FILE_RENAME_POSIX_SEMANTICS, FILE_SYNCHRONOUS_IO_NONALERT,
	FileDirectoryInformation, FileLinkInformation, FileRenameInformation, FileRenameInformationEx,
	NtCreateFile, NtQueryDirectoryFile, NtSetInformationFile,
};
use windows_sys::Win32::Foundation::{
	HANDLE, INVALID_HANDLE_VALUE, NTSTATUS, OBJ_CASE_INSENSITIVE, STATUS_ACCESS_DENIED,
	STATUS_DELETE_PENDING, STATUS_DIRECTORY_NOT_EMPTY, STATUS_FILE_IS_A_DIRECTORY,
	STATUS_INVALID_INFO_CLASS, STATUS_INVALID_PARAMETER, STATUS_NO_MORE_FILES, STATUS_NO_SUCH_FILE,
	STATUS_NOT_A_DIRECTORY, STATUS_NOT_SAME_DEVICE, STATUS_NOT_SUPPORTED,
	STATUS_OBJECT_NAME_COLLISION, STATUS_OBJECT_NAME_INVALID, STATUS_OBJECT_NAME_NOT_FOUND,
	STATUS_OBJECT_PATH_NOT_FOUND, STATUS_PRIVILEGE_NOT_HELD, STATUS_SHARING_VIOLATION,
	STATUS_STOPPED_ON_SYMLINK, UNICODE_STRING,
};
use windows_sys::Win32::Storage::FileSystem::{
	BY_HANDLE_FILE_INFORMATION, CreateFileW, DELETE, FILE_ATTRIBUTE_DIRECTORY,
	FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO,
	FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
	FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO, FILE_DISPOSITION_INFO_EX,
	FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
	FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE,
	FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FileBasicInfo, FileDispositionInfo,
	FileDispositionInfoEx, FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
	OPEN_EXISTING, SYNCHRONIZE, SetFileInformationByHandle,
};
use windows_sys::Win32::System::IO::{DeviceIoControl, IO_STATUS_BLOCK};

use super::{EntryStat, FolderError, FolderResult};

/// `FSCTL_GET_REPARSE_POINT` and `FSCTL_SET_REPARSE_POINT` (winioctl.h).
const FSCTL_GET_REPARSE_POINT: u32 = 0x0009_00A8;
const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;
/// `IO_REPARSE_TAG_SYMLINK` and `IO_REPARSE_TAG_MOUNT_POINT` (winnt.h).
const REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;
const REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
/// `SYMLINK_FLAG_RELATIVE`.
const SYMLINK_RELATIVE: u32 = 1;
const MAXIMUM_REPARSE_DATA_BUFFER_SIZE: usize = 16 * 1024;
/// 100-nanosecond intervals between 1601-01-01 and 1970-01-01.
const EPOCH_DIFFERENCE_100NS: i128 = 116_444_736_000_000_000;
const CHUNK: usize = 1024 * 1024;
const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
const FOLDER_ACCESS: u32 =
	FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES;

pub struct Folder {
	handle: OwnedHandle,
}

fn status_error(status: NTSTATUS) -> FolderError {
	let code = match status {
		STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND | STATUS_NO_SUCH_FILE => "ENOENT",
		STATUS_OBJECT_NAME_COLLISION => "EEXIST",
		STATUS_NOT_A_DIRECTORY => "ENOTDIR",
		STATUS_FILE_IS_A_DIRECTORY => "EISDIR",
		STATUS_DIRECTORY_NOT_EMPTY => "ENOTEMPTY",
		STATUS_ACCESS_DENIED => "EACCES",
		STATUS_PRIVILEGE_NOT_HELD => "EPERM",
		STATUS_SHARING_VIOLATION | STATUS_DELETE_PENDING => "EBUSY",
		STATUS_NOT_SAME_DEVICE => "EXDEV",
		STATUS_STOPPED_ON_SYMLINK => "ELOOP",
		STATUS_OBJECT_NAME_INVALID => "EINVAL",
		_ => "EIO",
	};
	FolderError::new(code, format!("NTSTATUS 0x{:08X}", status as u32))
}

fn win32_error(error: io::Error) -> FolderError {
	// ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_NOT_SAME_DEVICE,
	// ERROR_FILE_EXISTS, ERROR_DIR_NOT_EMPTY, ERROR_ALREADY_EXISTS, ERROR_PRIVILEGE_NOT_HELD, ERROR_DIRECTORY.
	let code = match error.raw_os_error() {
		Some(2 | 3) => "ENOENT",
		Some(5) => "EACCES",
		Some(32) => "EBUSY",
		Some(17) => "EXDEV",
		Some(80 | 183) => "EEXIST",
		Some(145) => "ENOTEMPTY",
		Some(1314) => "EPERM",
		Some(267) => "ENOTDIR",
		Some(87) => "EINVAL",
		_ => "EIO",
	};
	FolderError::new(code, error.to_string())
}

fn last_error() -> FolderError {
	win32_error(io::Error::last_os_error())
}

fn wide(text: &str) -> Vec<u16> {
	text.encode_utf16().collect()
}

fn raw(handle: &OwnedHandle) -> HANDLE {
	handle.as_raw_handle() as HANDLE
}

/// Opens `name` relative to the folder `root`, never following a reparse point at `name`.
fn open_relative(
	root: HANDLE,
	name: &str,
	access: u32,
	disposition: u32,
	options: u32,
	attributes: u32,
) -> FolderResult<OwnedHandle> {
	let name = wide(name);
	let bytes = u16::try_from(name.len() * 2)
		.map_err(|_| FolderError::new("EINVAL", "the name is too long"))?;
	let unicode =
		UNICODE_STRING { Length: bytes, MaximumLength: bytes, Buffer: name.as_ptr() as *mut u16 };
	let object = OBJECT_ATTRIBUTES {
		Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
		RootDirectory: root,
		ObjectName: &unicode,
		Attributes: OBJ_CASE_INSENSITIVE,
		..Default::default()
	};
	let mut handle: HANDLE = null_mut();
	let mut io_status = IO_STATUS_BLOCK::default();
	// SAFETY: every pointer refers to a live local of the right type.
	let status = unsafe {
		NtCreateFile(
			&mut handle,
			access | SYNCHRONIZE,
			&object,
			&mut io_status,
			null(),
			attributes,
			SHARE_ALL,
			disposition,
			options
				| FILE_SYNCHRONOUS_IO_NONALERT
				| FILE_OPEN_REPARSE_POINT
				| FILE_OPEN_FOR_BACKUP_INTENT,
			null(),
			0,
		)
	};
	if status < 0 {
		return Err(status_error(status));
	}
	// SAFETY: NtCreateFile returned a new handle that nothing else owns.
	Ok(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) })
}

fn handle_information(handle: HANDLE) -> FolderResult<BY_HANDLE_FILE_INFORMATION> {
	let mut information = BY_HANDLE_FILE_INFORMATION::default();
	// SAFETY: `information` is a valid output buffer.
	if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
		return Err(last_error());
	}
	Ok(information)
}

fn filetime_ns(high: u32, low: u32) -> i128 {
	((((high as i128) << 32) | low as i128) - EPOCH_DIFFERENCE_100NS) * 100
}

fn ns_filetime(ns: i128) -> i64 {
	(ns.div_euclid(100) + EPOCH_DIFFERENCE_100NS) as i64
}

fn entry_stat(handle: HANDLE) -> FolderResult<EntryStat> {
	let information = handle_information(handle)?;
	let attributes = information.dwFileAttributes;
	let kind = if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		"link"
	} else if attributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
		"folder"
	} else {
		"file"
	};
	let mut id_information = FILE_ID_INFO::default();
	// SAFETY: `id_information` is a valid output buffer of the size given.
	let has_id = unsafe {
		GetFileInformationByHandleEx(
			handle,
			FileIdInfo,
			(&mut id_information as *mut FILE_ID_INFO).cast(),
			size_of::<FILE_ID_INFO>() as u32,
		)
	} != 0;
	let id = if has_id {
		u128::from_le_bytes(id_information.FileId.Identifier)
	} else {
		((information.nFileIndexHigh as u128) << 32) | information.nFileIndexLow as u128
	};
	let mut basic = FILE_BASIC_INFO::default();
	// SAFETY: `basic` is a valid output buffer of the size given.
	let has_basic = unsafe {
		GetFileInformationByHandleEx(
			handle,
			FileBasicInfo,
			(&mut basic as *mut FILE_BASIC_INFO).cast(),
			size_of::<FILE_BASIC_INFO>() as u32,
		)
	} != 0;
	let mut mode = if attributes & FILE_ATTRIBUTE_READONLY != 0 { 0o444 } else { 0o666 };
	if kind == "folder" {
		mode |= 0o111;
	}
	Ok(EntryStat {
		kind,
		id,
		size: ((information.nFileSizeHigh as u64) << 32) | information.nFileSizeLow as u64,
		atime_ns: filetime_ns(
			information.ftLastAccessTime.dwHighDateTime,
			information.ftLastAccessTime.dwLowDateTime,
		),
		mtime_ns: filetime_ns(
			information.ftLastWriteTime.dwHighDateTime,
			information.ftLastWriteTime.dwLowDateTime,
		),
		ctime_ns: if has_basic {
			(basic.ChangeTime as i128 - EPOCH_DIFFERENCE_100NS) * 100
		} else {
			filetime_ns(
				information.ftLastWriteTime.dwHighDateTime,
				information.ftLastWriteTime.dwLowDateTime,
			)
		},
		mode,
		links: information.nNumberOfLinks,
		folder_link: kind == "link" && attributes & FILE_ATTRIBUTE_DIRECTORY != 0,
	})
}

fn set_basic(handle: HANDLE, basic: &FILE_BASIC_INFO) -> FolderResult<()> {
	// SAFETY: `basic` is a FILE_BASIC_INFO of the size given.
	if unsafe {
		SetFileInformationByHandle(
			handle,
			FileBasicInfo,
			(basic as *const FILE_BASIC_INFO).cast(),
			size_of::<FILE_BASIC_INFO>() as u32,
		)
	} == 0
	{
		return Err(last_error());
	}
	Ok(())
}

/// Marks the open entry for removal; it goes when its last handle closes.
fn delete_on_close(handle: HANDLE) -> FolderResult<()> {
	let posix = FILE_DISPOSITION_INFO_EX {
		Flags: FILE_DISPOSITION_FLAG_DELETE
			| FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
			| FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
	};
	// SAFETY: `posix` is a FILE_DISPOSITION_INFO_EX of the size given.
	if unsafe {
		SetFileInformationByHandle(
			handle,
			FileDispositionInfoEx,
			(&posix as *const FILE_DISPOSITION_INFO_EX).cast(),
			size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
		)
	} != 0
	{
		return Ok(());
	}
	let error = io::Error::last_os_error();
	// A file system without POSIX removal (FAT) refuses the extended form; the classic one works there.
	if error.raw_os_error() != Some(87) {
		return Err(win32_error(error));
	}
	let classic = FILE_DISPOSITION_INFO { DeleteFile: 1 };
	// SAFETY: `classic` is a FILE_DISPOSITION_INFO of the size given.
	if unsafe {
		SetFileInformationByHandle(
			handle,
			FileDispositionInfo,
			(&classic as *const FILE_DISPOSITION_INFO).cast(),
			size_of::<FILE_DISPOSITION_INFO>() as u32,
		)
	} == 0
	{
		return Err(last_error());
	}
	Ok(())
}

/// A buffer holding a variable-size information structure followed by a name.
fn with_name<T>(name: &str, fill: impl FnOnce(&mut T, u32)) -> FolderResult<Vec<u64>> {
	let name = wide(name);
	let name_bytes = name.len() * 2;
	let header = size_of::<T>();
	let total = header + name_bytes;
	let mut buffer = vec![0u64; total.div_ceil(8)];
	// SAFETY: the buffer is zeroed, 8-byte aligned and at least `header` bytes long.
	let structure = unsafe { &mut *(buffer.as_mut_ptr() as *mut T) };
	fill(
		structure,
		u32::try_from(name_bytes).map_err(|_| FolderError::new("EINVAL", "the name is too long"))?,
	);
	// The name starts where the structure's one-character name field does: two bytes before its end, rounded.
	let name_offset = header - 4;
	// SAFETY: `name_offset + name_bytes <= total` because the field is at least two bytes wide.
	unsafe {
		std::ptr::copy_nonoverlapping(
			name.as_ptr().cast::<u8>(),
			(buffer.as_mut_ptr() as *mut u8).add(name_offset),
			name_bytes,
		);
	}
	Ok(buffer)
}

fn reparse_buffer(handle: HANDLE) -> FolderResult<Vec<u8>> {
	let mut buffer = vec![0u8; MAXIMUM_REPARSE_DATA_BUFFER_SIZE];
	let mut returned = 0u32;
	// SAFETY: `buffer` is writable for its whole length.
	if unsafe {
		DeviceIoControl(
			handle,
			FSCTL_GET_REPARSE_POINT,
			null(),
			0,
			buffer.as_mut_ptr().cast(),
			buffer.len() as u32,
			&mut returned,
			null_mut(),
		)
	} == 0
	{
		return Err(last_error());
	}
	buffer.truncate(returned as usize);
	Ok(buffer)
}

fn u16_at(buffer: &[u8], offset: usize) -> FolderResult<u16> {
	buffer
		.get(offset..offset + 2)
		.map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]]))
		.ok_or_else(|| FolderError::new("EIO", "a link's data is cut short"))
}

fn utf16_at(buffer: &[u8], start: usize, offset: u16, length: u16) -> FolderResult<String> {
	let from = start + offset as usize;
	let bytes = buffer
		.get(from..from + length as usize)
		.ok_or_else(|| FolderError::new("EIO", "a link's data is cut short"))?;
	let units: Vec<u16> =
		bytes.as_chunks::<2>().0.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
	String::from_utf16(&units)
		.map_err(|_| FolderError::new("EILSEQ", "a link's target isn't valid UTF-16"))
}

pub fn open(path: &str) -> FolderResult<Folder> {
	let mut path = wide(path);
	path.push(0);
	// The worktree itself may be a mount point: this one open follows it; nothing below does.
	// SAFETY: `path` is NUL-terminated.
	let handle = unsafe {
		CreateFileW(
			path.as_ptr(),
			FOLDER_ACCESS | SYNCHRONIZE,
			SHARE_ALL,
			null(),
			OPEN_EXISTING,
			FILE_FLAG_BACKUP_SEMANTICS,
			null_mut(),
		)
	};
	if handle == INVALID_HANDLE_VALUE {
		return Err(last_error());
	}
	// SAFETY: CreateFileW returned a new handle that nothing else owns.
	let handle = unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) };
	if handle_information(raw(&handle))?.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
		return Err(FolderError::new("ENOTDIR", "not a folder"));
	}
	Ok(Folder { handle })
}

impl Folder {
	fn raw(&self) -> HANDLE {
		raw(&self.handle)
	}

	/// A regular file (not a reparse point) opened for reading, or `None` when `name` is something else or missing.
	fn open_regular(&self, name: &str) -> FolderResult<Option<File>> {
		let handle = match open_relative(
			self.raw(),
			name,
			FILE_READ_DATA | FILE_READ_ATTRIBUTES,
			FILE_OPEN,
			FILE_NON_DIRECTORY_FILE,
			0,
		) {
			Ok(handle) => handle,
			Err(error) if matches!(error.code, "ENOENT" | "EISDIR") => return Ok(None),
			Err(error) => return Err(error),
		};
		if handle_information(raw(&handle))?.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return Ok(None);
		}
		Ok(Some(File::from(handle)))
	}

	pub fn open_child(&self, name: &str) -> FolderResult<Folder> {
		let handle =
			open_relative(self.raw(), name, FOLDER_ACCESS, FILE_OPEN, FILE_DIRECTORY_FILE, 0)?;
		if handle_information(raw(&handle))?.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return Err(FolderError::new("ELOOP", "a link or other reparse point, not a folder"));
		}
		Ok(Folder { handle })
	}

	pub fn names(&self) -> FolderResult<Vec<String>> {
		let mut buffer = vec![0u64; 64 * 1024 / 8];
		let mut names = Vec::new();
		let mut restart = 1u8;
		loop {
			let mut io_status = IO_STATUS_BLOCK::default();
			// SAFETY: `buffer` is writable for its whole length.
			let status = unsafe {
				NtQueryDirectoryFile(
					self.raw(),
					null_mut(),
					None,
					null(),
					&mut io_status,
					buffer.as_mut_ptr().cast(),
					(buffer.len() * 8) as u32,
					FileDirectoryInformation,
					0,
					null(),
					restart,
				)
			};
			restart = 0;
			if status == STATUS_NO_MORE_FILES {
				return Ok(names);
			}
			if status < 0 {
				return Err(status_error(status));
			}
			let bytes = buffer.as_ptr() as *const u8;
			let mut offset = 0usize;
			loop {
				// SAFETY: the system wrote a chain of FILE_DIRECTORY_INFORMATION records at 8-byte aligned offsets.
				let entry = unsafe { &*(bytes.add(offset) as *const FILE_DIRECTORY_INFORMATION) };
				// SAFETY: the record's name has FileNameLength bytes.
				let units = unsafe {
					std::slice::from_raw_parts(
						entry.FileName.as_ptr(),
						entry.FileNameLength as usize / 2,
					)
				};
				let name = String::from_utf16(units)
					.map_err(|_| FolderError::new("EILSEQ", "an entry's name isn't valid UTF-16"))?;
				if name != "." && name != ".." {
					names.push(name);
				}
				if entry.NextEntryOffset == 0 {
					break;
				}
				offset += entry.NextEntryOffset as usize;
			}
		}
	}

	pub fn stat(&self, name: Option<&str>) -> FolderResult<Option<EntryStat>> {
		let Some(name) = name else { return entry_stat(self.raw()).map(Some) };
		match open_relative(self.raw(), name, FILE_READ_ATTRIBUTES, FILE_OPEN, 0, 0) {
			Ok(handle) => entry_stat(raw(&handle)).map(Some),
			Err(error) if error.code == "ENOENT" => Ok(None),
			Err(error) => Err(error),
		}
	}

	pub fn make_folder(&self, name: &str, mode: u32) -> FolderResult<()> {
		let handle = open_relative(
			self.raw(),
			name,
			FOLDER_ACCESS,
			FILE_CREATE,
			FILE_DIRECTORY_FILE,
			FILE_ATTRIBUTE_NORMAL,
		)?;
		if mode & 0o200 == 0 {
			set_basic(
				raw(&handle),
				&FILE_BASIC_INFO {
					FileAttributes: FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_READONLY,
					..Default::default()
				},
			)?;
		}
		Ok(())
	}

	pub fn remove(&self, name: &str, folder: bool) -> FolderResult<()> {
		let options = if folder { FILE_DIRECTORY_FILE } else { 0 };
		let handle =
			open_relative(self.raw(), name, DELETE | FILE_READ_ATTRIBUTES, FILE_OPEN, options, 0)?;
		let attributes = handle_information(raw(&handle))?.dwFileAttributes;
		let is_folder = attributes & FILE_ATTRIBUTE_DIRECTORY != 0
			&& attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0;
		if !folder && is_folder {
			return Err(FolderError::new("EISDIR", "a folder"));
		}
		if folder && attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return Err(FolderError::new("ENOTDIR", "a link or other reparse point, not a folder"));
		}
		delete_on_close(raw(&handle))
	}

	pub fn move_into(&self, name: &str, to: &Folder, to_name: &str) -> FolderResult<()> {
		let handle = open_relative(self.raw(), name, DELETE | FILE_READ_ATTRIBUTES, FILE_OPEN, 0, 0)?;
		let target = to.raw();
		// `SetFileInformationByHandle` turns the new name into a full path from the current folder, which a rename
		// relative to `target` can't take (it fails with ERROR_INVALID_PARAMETER): the rename goes to the file system
		// directly, as `link_into` does.
		let rename = |class, fill: &dyn Fn(&mut FILE_RENAME_INFORMATION)| -> FolderResult<NTSTATUS> {
			let buffer = with_name::<FILE_RENAME_INFORMATION>(to_name, |info, bytes| {
				fill(info);
				info.RootDirectory = target;
				info.FileNameLength = bytes;
			})?;
			let mut io_status = IO_STATUS_BLOCK::default();
			// SAFETY: `buffer` holds a FILE_RENAME_INFORMATION followed by the name.
			Ok(unsafe {
				NtSetInformationFile(
					raw(&handle),
					&mut io_status,
					buffer.as_ptr().cast(),
					(buffer.len() * 8) as u32,
					class,
				)
			})
		};
		// POSIX semantics: the old name is gone from its folder at once, as on Linux.
		let status = rename(FileRenameInformationEx, &|info| {
			info.Anonymous.Flags = FILE_RENAME_POSIX_SEMANTICS
		})?;
		if status >= 0 {
			return Ok(());
		}
		if !matches!(
			status,
			STATUS_INVALID_INFO_CLASS | STATUS_NOT_SUPPORTED | STATUS_INVALID_PARAMETER
		) {
			return Err(status_error(status));
		}
		// Before Windows 10 1709 there is no extended rename; the classic one with ReplaceIfExists FALSE never replaces.
		let status = rename(FileRenameInformation, &|info| info.Anonymous.ReplaceIfExists = 0)?;
		if status < 0 { Err(status_error(status)) } else { Ok(()) }
	}

	pub fn link_into(&self, name: &str, to: &Folder, to_name: &str) -> FolderResult<()> {
		let handle = open_relative(
			self.raw(),
			name,
			FILE_READ_ATTRIBUTES,
			FILE_OPEN,
			FILE_NON_DIRECTORY_FILE,
			0,
		)?;
		let target = to.raw();
		let buffer = with_name::<FILE_LINK_INFORMATION>(to_name, |info, bytes| {
			info.Anonymous.ReplaceIfExists = 0;
			info.RootDirectory = target;
			info.FileNameLength = bytes;
		})?;
		let mut io_status = IO_STATUS_BLOCK::default();
		// SAFETY: `buffer` holds a FILE_LINK_INFORMATION followed by the name.
		let status = unsafe {
			NtSetInformationFile(
				raw(&handle),
				&mut io_status,
				buffer.as_ptr().cast(),
				(buffer.len() * 8) as u32,
				FileLinkInformation,
			)
		};
		if status < 0 { Err(status_error(status)) } else { Ok(()) }
	}

	pub fn make_link(&self, target: &str, name: &str, folder: bool) -> FolderResult<()> {
		let options = if folder { FILE_DIRECTORY_FILE } else { FILE_NON_DIRECTORY_FILE };
		let handle = open_relative(
			self.raw(),
			name,
			FILE_WRITE_DATA | FILE_WRITE_ATTRIBUTES | DELETE,
			FILE_CREATE,
			options,
			FILE_ATTRIBUTE_NORMAL,
		)?;
		let relative =
			!(target.starts_with('\\') || target.starts_with('/') || target.get(1..2) == Some(":"));
		let substitute = if relative { wide(target) } else { wide(&format!("\\??\\{target}")) };
		let print = wide(target);
		let path_bytes = (substitute.len() + print.len()) * 2;
		let data_length = 12 + path_bytes;
		let mut buffer = Vec::with_capacity(8 + data_length);
		buffer.extend_from_slice(&REPARSE_TAG_SYMLINK.to_le_bytes());
		buffer.extend_from_slice(&(data_length as u16).to_le_bytes());
		buffer.extend_from_slice(&0u16.to_le_bytes());
		buffer.extend_from_slice(&0u16.to_le_bytes());
		buffer.extend_from_slice(&((substitute.len() * 2) as u16).to_le_bytes());
		buffer.extend_from_slice(&((substitute.len() * 2) as u16).to_le_bytes());
		buffer.extend_from_slice(&((print.len() * 2) as u16).to_le_bytes());
		buffer.extend_from_slice(&(if relative { SYMLINK_RELATIVE } else { 0 }).to_le_bytes());
		for unit in substitute.iter().chain(print.iter()) {
			buffer.extend_from_slice(&unit.to_le_bytes());
		}
		let mut returned = 0u32;
		// SAFETY: `buffer` holds a symbolic-link reparse data buffer.
		let set = unsafe {
			DeviceIoControl(
				raw(&handle),
				FSCTL_SET_REPARSE_POINT,
				buffer.as_ptr().cast(),
				buffer.len() as u32,
				null_mut(),
				0,
				&mut returned,
				null_mut(),
			)
		};
		if set == 0 {
			let error = last_error();
			let _ = delete_on_close(raw(&handle));
			return Err(error);
		}
		Ok(())
	}

	pub fn read_link(&self, name: &str) -> FolderResult<String> {
		let handle = open_relative(self.raw(), name, FILE_READ_ATTRIBUTES, FILE_OPEN, 0, 0)?;
		let buffer = reparse_buffer(raw(&handle))?;
		let tag = u32::from_le_bytes(
			buffer
				.get(0..4)
				.ok_or_else(|| FolderError::new("EIO", "a link's data is cut short"))?
				.try_into()
				.unwrap(),
		);
		// The path buffer follows the offsets (and, for a symbolic link, its flags).
		let paths = match tag {
			REPARSE_TAG_SYMLINK => 20usize,
			REPARSE_TAG_MOUNT_POINT => 16usize,
			_ => return Err(FolderError::new("EINVAL", "not a link")),
		};
		let substitute = utf16_at(&buffer, paths, u16_at(&buffer, 8)?, u16_at(&buffer, 10)?)?;
		let print = utf16_at(&buffer, paths, u16_at(&buffer, 12)?, u16_at(&buffer, 14)?)?;
		if !print.is_empty() {
			return Ok(print);
		}
		Ok(substitute.strip_prefix("\\??\\").unwrap_or(&substitute).to_owned())
	}

	pub fn copy_file_from(
		&self,
		source: &Folder,
		source_name: &str,
		name: &str,
		mode: u32,
		atime_ns: i128,
		mtime_ns: i128,
	) -> FolderResult<()> {
		let mut from = source
			.open_regular(source_name)?
			.ok_or_else(|| FolderError::new("EINVAL", "the source isn't a regular file"))?;
		let handle = open_relative(
			self.raw(),
			name,
			FILE_WRITE_DATA | FILE_WRITE_ATTRIBUTES | DELETE,
			FILE_CREATE,
			FILE_NON_DIRECTORY_FILE,
			FILE_ATTRIBUTE_NORMAL,
		)?;
		let mut to = File::from(handle);
		let written = (|| -> FolderResult<()> {
			io::copy(&mut from, &mut to).map_err(win32_error)?;
			to.flush().map_err(win32_error)?;
			let attributes =
				if mode & 0o200 == 0 { FILE_ATTRIBUTE_READONLY } else { FILE_ATTRIBUTE_NORMAL };
			set_basic(
				to.as_raw_handle() as HANDLE,
				&FILE_BASIC_INFO {
					LastAccessTime: ns_filetime(atime_ns),
					LastWriteTime: ns_filetime(mtime_ns),
					FileAttributes: attributes,
					..Default::default()
				},
			)
		})();
		if written.is_err() {
			let _ = delete_on_close(to.as_raw_handle() as HANDLE);
		}
		written
	}

	pub fn same_content(
		&self,
		name: &str,
		other: &Folder,
		other_name: &str,
	) -> FolderResult<Option<bool>> {
		let (Some(mut a), Some(mut b)) = (self.open_regular(name)?, other.open_regular(other_name)?)
		else {
			return Ok(None);
		};
		let size = |file: &File| file.metadata().map(|metadata| metadata.len()).map_err(win32_error);
		if size(&a)? != size(&b)? {
			return Ok(Some(false));
		}
		let (mut buffer_a, mut buffer_b) = (vec![0u8; CHUNK], vec![0u8; CHUNK]);
		loop {
			let read_a = read_full(&mut a, &mut buffer_a)?;
			let read_b = read_full(&mut b, &mut buffer_b)?;
			if read_a != read_b || buffer_a[..read_a] != buffer_b[..read_b] {
				return Ok(Some(false));
			}
			if read_a == 0 {
				return Ok(Some(true));
			}
		}
	}

	pub fn set_mode(&self, mode: u32) -> FolderResult<()> {
		let attributes = handle_information(self.raw())?.dwFileAttributes;
		let wanted = if mode & 0o200 == 0 {
			attributes | FILE_ATTRIBUTE_READONLY
		} else {
			attributes & !FILE_ATTRIBUTE_READONLY
		};
		if wanted == attributes {
			return Ok(());
		}
		set_basic(self.raw(), &FILE_BASIC_INFO { FileAttributes: wanted, ..Default::default() })
	}

	pub fn set_times(&self, atime_ns: i128, mtime_ns: i128) -> FolderResult<()> {
		set_basic(
			self.raw(),
			&FILE_BASIC_INFO {
				LastAccessTime: ns_filetime(atime_ns),
				LastWriteTime: ns_filetime(mtime_ns),
				..Default::default()
			},
		)
	}
}

/// Reads until `buffer` is full or the file ends.
fn read_full(file: &mut File, buffer: &mut [u8]) -> FolderResult<usize> {
	let mut filled = 0;
	while filled < buffer.len() {
		match file.read(&mut buffer[filled..]) {
			Ok(0) => break,
			Ok(read) => filled += read,
			Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
			Err(error) => return Err(win32_error(error)),
		}
	}
	Ok(filled)
}
