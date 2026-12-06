//! Whether a folder carries an extended POSIX access ACL on Linux.
//!
//! Linux shows an ACL's mask in a file's group mode bits, so named user and group entries can grant write access the
//! mode bits don't reveal. The kernel drops the `system.posix_acl_access` attribute when an ACL holds only the entries
//! the mode bits already describe, so the attribute is present exactly when named entries are.

use napi_derive::napi;

/// True when `path` itself (a link is not followed) has an extended POSIX access ACL, false when it has none or its
/// file system has no POSIX ACLs. Runs on a worker thread. Throws on any other failure, and off Linux.
#[napi(js_name = "hasExtendedPosixAcl")]
pub async fn has_extended_posix_acl(path: String) -> napi::Result<bool> {
	napi::tokio::task::spawn_blocking(move || extended_access_acl(&path))
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?
}

#[cfg(target_os = "linux")]
fn extended_access_acl(path: &str) -> napi::Result<bool> {
	let path = std::ffi::CString::new(path)
		.map_err(|_| napi::Error::new(napi::Status::InvalidArg, "the path contains a NUL byte"))?;
	// SAFETY: both strings are NUL-terminated and live across the call; a null buffer of size 0 asks only for the size.
	let size = unsafe {
		libc::lgetxattr(path.as_ptr(), c"system.posix_acl_access".as_ptr(), std::ptr::null_mut(), 0)
	};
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
fn extended_access_acl(_path: &str) -> napi::Result<bool> {
	Err(napi::Error::new(
		napi::Status::GenericFailure,
		"hasExtendedPosixAcl is only supported on Linux",
	))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
	use super::extended_access_acl;

	#[test]
	fn a_new_folder_has_no_extended_acl_and_a_missing_one_is_an_error() {
		let dir = std::env::temp_dir().join(format!("atomic-posix-acl-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let path = dir.to_string_lossy().into_owned();
		let plain = extended_access_acl(&path);
		std::fs::remove_dir(&dir).unwrap();
		assert!(!plain.unwrap());
		assert!(extended_access_acl(&path).is_err());
	}
}
