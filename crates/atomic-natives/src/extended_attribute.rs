//! Whether a file carries an extended attribute on Linux, without reading it.
//!
//! Atomic uses this to find access control lists the mode bits don't show. Linux shows a POSIX ACL's mask in a file's
//! group mode bits, so named user and group entries can grant write access the mode bits don't reveal; the kernel drops
//! the `system.posix_acl_access` attribute when an ACL holds only the entries the mode bits already describe, so the
//! attribute is present exactly when named entries are. NFSv4 access control lists, which the mode bits can't describe
//! at all, show as `system.nfs4_acl` or `system.nfs4_acl_xdr`.

use napi_derive::napi;

/// True when `path` itself (a link is not followed) has the extended attribute `name`, such as
/// `system.posix_acl_access`; false when it has none by that name or its file system keeps no attributes of that kind.
/// Runs on a worker thread. Throws on any other failure, and off Linux.
#[napi(js_name = "hasExtendedAttribute")]
pub async fn has_extended_attribute(path: String, name: String) -> napi::Result<bool> {
	napi::tokio::task::spawn_blocking(move || extended_attribute_present(&path, &name))
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?
}

/// Makes the folder at `path`, which the caller just made, private through one descriptor of it (a link is not
/// followed): removes every access control entry (on Linux its access and default ACLs, on macOS its extended ACL),
/// then sets mode 0700, and checks through that descriptor that it is a folder this account owns with exactly that
/// mode and no entry left. With `expectedDevice` and `expectedInode` (decimal strings, as `lstat` with `bigint` gives
/// them), a folder other than that one at the name is refused and left as it is. The folder must be readable by this
/// account (set its mode first). A new folder takes access control entries from the folder it is made in, and one that
/// only lets another account search it is enough to open a file inside whose mode allows it. Runs on a worker thread.
/// Throws when the folder can't be made private or isn't the one expected, and on Windows.
#[napi(js_name = "makeFolderPrivate")]
pub async fn make_folder_private(
	path: String,
	expected_device: Option<String>,
	expected_inode: Option<String>,
) -> napi::Result<()> {
	let expect = match (expected_device, expected_inode) {
		(Some(device), Some(inode)) => Some((
			device.parse::<u64>().map_err(|_| {
				napi::Error::new(napi::Status::InvalidArg, "expectedDevice is not a number")
			})?,
			inode.parse::<u64>().map_err(|_| {
				napi::Error::new(napi::Status::InvalidArg, "expectedInode is not a number")
			})?,
		)),
		(None, None) => None,
		_ => {
			return Err(napi::Error::new(
				napi::Status::InvalidArg,
				"pass both expectedDevice and expectedInode, or neither",
			));
		},
	};
	napi::tokio::task::spawn_blocking(move || make_folder_private_now(&path, expect))
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?
}

#[cfg(unix)]
fn make_folder_private_now(path: &str, expect: Option<(u64, u64)>) -> napi::Result<()> {
	blockdiff::make_folder_private(std::path::Path::new(path), expect)
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, format!("{path}: {error}")))
}

#[cfg(not(unix))]
fn make_folder_private_now(_path: &str, _expect: Option<(u64, u64)>) -> napi::Result<()> {
	Err(napi::Error::new(
		napi::Status::GenericFailure,
		"makeFolderPrivate is only supported on Linux and macOS",
	))
}

#[cfg(target_os = "linux")]
fn extended_attribute_present(path: &str, name: &str) -> napi::Result<bool> {
	let path = std::ffi::CString::new(path)
		.map_err(|_| napi::Error::new(napi::Status::InvalidArg, "the path contains a NUL byte"))?;
	let name = std::ffi::CString::new(name)
		.map_err(|_| napi::Error::new(napi::Status::InvalidArg, "the name contains a NUL byte"))?;
	// SAFETY: both strings are NUL-terminated and live across the call; a null buffer of size 0 asks only for the size.
	let size = unsafe { libc::lgetxattr(path.as_ptr(), name.as_ptr(), std::ptr::null_mut(), 0) };
	if size >= 0 {
		return Ok(true);
	}
	let error = std::io::Error::last_os_error();
	match error.raw_os_error() {
		Some(libc::ENODATA) | Some(libc::EOPNOTSUPP) => Ok(false),
		_ => Err(napi::Error::new(napi::Status::GenericFailure, format!("lgetxattr: {error}"))),
	}
}

#[cfg(not(target_os = "linux"))]
fn extended_attribute_present(_path: &str, _name: &str) -> napi::Result<bool> {
	Err(napi::Error::new(
		napi::Status::GenericFailure,
		"hasExtendedAttribute is only supported on Linux",
	))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
	use super::extended_attribute_present;

	#[test]
	fn finds_a_user_attribute_and_reports_a_missing_folder() {
		let dir = std::env::temp_dir().join(format!("atomic-xattr-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let path = dir.to_string_lossy().into_owned();
		let before = extended_attribute_present(&path, "user.atomic-test");
		let c_path = std::ffi::CString::new(path.clone()).unwrap();
		// SAFETY: the path and name are NUL-terminated and the value buffer outlives the call.
		let set = unsafe {
			libc::lsetxattr(c_path.as_ptr(), c"user.atomic-test".as_ptr(), b"1".as_ptr().cast(), 1, 0)
		};
		let after = extended_attribute_present(&path, "user.atomic-test");
		std::fs::remove_dir(&dir).unwrap();
		assert!(!before.unwrap());
		if set == 0 {
			assert!(after.unwrap());
		}
		assert!(extended_attribute_present(&path, "user.atomic-test").is_err());
	}
}
