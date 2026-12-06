//! Which file system holds a folder, and whether the platform counts it as a local disk, on macOS and Windows.
//!
//! Atomic trusts a snapshot state folder's permissions only where this machine enforces them; on a network share the
//! server decides who can change a folder. macOS marks local file systems with `MNT_LOCAL` in `statfs`; Windows tells a
//! network drive or share from a local one with `GetDriveTypeW` on the folder's volume.

use napi_derive::napi;

/// The file system that holds a folder.
#[napi(object)]
pub struct FileSystemOf {
	/// Its name as the platform reports it, such as "apfs", "smbfs" or "nfs" on macOS and "NTFS" or "ReFS" on
	/// Windows; empty when Windows can't read a network drive's.
	pub name: String,
	/// True when the platform counts it as on this machine: `MNT_LOCAL` on macOS; a fixed, removable or RAM drive
	/// on Windows, not a network drive or share.
	pub local: bool,
	/// True when it is mounted to ignore ownership (`MNT_IGNORE_OWNERSHIP` on macOS, Finder's "Ignore ownership on this
	/// volume"), so every file reads as owned by whoever looks; always false on Windows.
	pub ignores_ownership: bool,
}

/// The file system that holds `path` (a link is followed), read on a worker thread. Throws when it can't be read, and
/// off macOS and Windows.
#[napi(js_name = "fileSystemOf")]
pub async fn file_system_of(path: String) -> napi::Result<FileSystemOf> {
	napi::tokio::task::spawn_blocking(move || read_file_system(&path))
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?
}

#[cfg(any(target_os = "macos", windows))]
fn failure(call: &str) -> napi::Error {
	napi::Error::new(
		napi::Status::GenericFailure,
		format!("{call}: {}", std::io::Error::last_os_error()),
	)
}

#[cfg(target_os = "macos")]
fn read_file_system(path: &str) -> napi::Result<FileSystemOf> {
	let path = std::ffi::CString::new(path)
		.map_err(|_| napi::Error::new(napi::Status::InvalidArg, "the path contains a NUL byte"))?;
	// SAFETY: `statfs` is plain data, so all zeroes is a valid value for the call to fill in.
	let mut info: libc::statfs = unsafe { std::mem::zeroed() };
	// SAFETY: the path is NUL-terminated and `info` is a valid, writable `statfs` that outlives the call.
	if unsafe { libc::statfs(path.as_ptr(), &mut info) } != 0 {
		return Err(failure("statfs"));
	}
	// SAFETY: the kernel NUL-terminates `f_fstypename` within its 16 bytes.
	let name = unsafe { std::ffi::CStr::from_ptr(info.f_fstypename.as_ptr()) };
	Ok(FileSystemOf {
		name: name.to_string_lossy().into_owned(),
		local: info.f_flags & (libc::MNT_LOCAL as u32) != 0,
		ignores_ownership: info.f_flags & (libc::MNT_IGNORE_OWNERSHIP as u32) != 0,
	})
}

#[cfg(windows)]
fn read_file_system(path: &str) -> napi::Result<FileSystemOf> {
	use std::{ffi::OsStr, os::windows::ffi::OsStrExt, ptr};
	use windows_sys::Win32::{
		Storage::FileSystem::{GetDriveTypeW, GetVolumeInformationW, GetVolumePathNameW},
		System::WindowsProgramming::{DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOVABLE},
	};
	let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(std::iter::once(0)).collect();
	if wide[..wide.len() - 1].contains(&0) {
		return Err(napi::Error::new(napi::Status::InvalidArg, "the path contains a NUL byte"));
	}
	let mut root = vec![0u16; 32_768];
	// SAFETY: `wide` is NUL-terminated and `root` is writable for the length passed.
	if unsafe { GetVolumePathNameW(wide.as_ptr(), root.as_mut_ptr(), root.len() as u32) } == 0 {
		return Err(failure("GetVolumePathNameW"));
	}
	// SAFETY: `root` holds the NUL-terminated volume path the call above wrote.
	let drive = unsafe { GetDriveTypeW(root.as_ptr()) };
	let local = matches!(drive, DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_RAMDISK);
	let mut name = [0u16; 261];
	// SAFETY: `root` is NUL-terminated, `name` is writable for the length passed, and the other outputs are optional.
	let named = unsafe {
		GetVolumeInformationW(
			root.as_ptr(),
			ptr::null_mut(),
			0,
			ptr::null_mut(),
			ptr::null_mut(),
			ptr::null_mut(),
			name.as_mut_ptr(),
			name.len() as u32,
		)
	};
	if named == 0 && local {
		return Err(failure("GetVolumeInformationW"));
	}
	let length =
		if named == 0 { 0 } else { name.iter().position(|&unit| unit == 0).unwrap_or(name.len()) };
	Ok(FileSystemOf {
		name: String::from_utf16_lossy(&name[..length]),
		local,
		ignores_ownership: false,
	})
}

#[cfg(not(any(target_os = "macos", windows)))]
fn read_file_system(_path: &str) -> napi::Result<FileSystemOf> {
	Err(napi::Error::new(
		napi::Status::GenericFailure,
		"fileSystemOf is only supported on macOS and Windows",
	))
}

#[cfg(all(test, any(target_os = "macos", windows)))]
mod tests {
	use super::read_file_system;

	#[test]
	fn the_temporary_folder_is_on_a_local_disk_and_a_missing_folder_is_an_error() {
		let temp = std::env::temp_dir();
		let found =
			read_file_system(&temp.to_string_lossy()).expect("the temporary folder's file system");
		assert!(found.local, "{}", found.name);
		assert!(!found.name.is_empty());
		let missing = temp.join(format!("atomic-missing-{}", std::process::id()));
		assert!(read_file_system(&missing.join("x").to_string_lossy()).is_err());
	}
}
