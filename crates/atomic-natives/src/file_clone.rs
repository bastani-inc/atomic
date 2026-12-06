//! A copy-on-write clone of a file on macOS (`clonefile(2)`).
//!
//! Node's `fs.copyFile` with `COPYFILE_FICLONE_FORCE` fails with `ENOSYS` on macOS, and runtimes differ in how they
//! clone there, so a worktree snapshot clones its disk images through this binding: the clone shares every block of the
//! source until either file is written, and it takes milliseconds whatever the size.

use napi_derive::napi;

/// Why `cloneFile` could not make a clone.
#[napi(object)]
pub struct CloneFileFailure {
	/// The cause as an error name, such as `ENOTSUP` (the volume can't clone), `EXDEV` (another volume), `EEXIST`, or
	/// `ENOSYS` off macOS.
	pub code: String,
	pub message: String,
}

/// Creates `destination` as an APFS clone of `source`, owned by the caller, on a worker thread, and resolves to
/// nothing, or to why it failed. `destination` must not exist, and a link at `source` is not followed.
#[napi(js_name = "cloneFile")]
pub async fn clone_file(
	source: String,
	destination: String,
) -> napi::Result<Option<CloneFileFailure>> {
	#[cfg(target_os = "macos")]
	{
		let failure = napi::tokio::task::spawn_blocking(move || {
			clone_file_now(&source, &destination).err().map(|error| CloneFileFailure {
				code: errno_name(error.raw_os_error()).to_string(),
				message: format!("clonefile '{source}' to '{destination}': {error}"),
			})
		})
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?;
		Ok(failure)
	}
	#[cfg(not(target_os = "macos"))]
	{
		let _ = (source, destination);
		Ok(Some(CloneFileFailure {
			code: "ENOSYS".to_string(),
			message: "cloneFile is only supported on macOS".to_string(),
		}))
	}
}

#[cfg(target_os = "macos")]
fn clone_file_now(source: &str, destination: &str) -> std::io::Result<()> {
	/// `<sys/clonefile.h>`: don't follow a link at the source, and make the clone the caller's own.
	const CLONE_NOFOLLOW: u32 = 0x0001;
	const CLONE_NOOWNERCOPY: u32 = 0x0002;
	let nul = |_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path contains a NUL byte");
	let source = std::ffi::CString::new(source).map_err(nul)?;
	let destination = std::ffi::CString::new(destination).map_err(nul)?;
	// SAFETY: both paths are NUL-terminated and outlive the call.
	if unsafe {
		libc::clonefile(source.as_ptr(), destination.as_ptr(), CLONE_NOFOLLOW | CLONE_NOOWNERCOPY)
	} == 0
	{
		Ok(())
	} else {
		Err(std::io::Error::last_os_error())
	}
}

#[cfg(target_os = "macos")]
fn errno_name(errno: Option<i32>) -> &'static str {
	match errno {
		Some(libc::ENOTSUP) => "ENOTSUP",
		Some(libc::EOPNOTSUPP) => "EOPNOTSUPP",
		Some(libc::EXDEV) => "EXDEV",
		Some(libc::EEXIST) => "EEXIST",
		Some(libc::ENOENT) => "ENOENT",
		Some(libc::EACCES) => "EACCES",
		Some(libc::EPERM) => "EPERM",
		Some(libc::ENOSPC) => "ENOSPC",
		Some(libc::EDQUOT) => "EDQUOT",
		Some(libc::EROFS) => "EROFS",
		Some(libc::EINVAL) => "EINVAL",
		Some(libc::ENOTDIR) => "ENOTDIR",
		Some(libc::EISDIR) => "EISDIR",
		_ => "EIO",
	}
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
	use super::*;

	#[test]
	fn clones_a_file_and_names_why_a_clone_fails() {
		let dir = std::env::temp_dir().join(format!("atomic-clone-file-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		let source = dir.join("source");
		let clone = dir.join("clone");
		std::fs::write(&source, b"blocks").unwrap();
		clone_file_now(&source.to_string_lossy(), &clone.to_string_lossy()).unwrap();
		assert_eq!(std::fs::read(&clone).unwrap(), b"blocks");

		let exists = clone_file_now(&source.to_string_lossy(), &clone.to_string_lossy()).unwrap_err();
		assert_eq!(errno_name(exists.raw_os_error()), "EEXIST");
		let missing = clone_file_now(
			&dir.join("missing").to_string_lossy(),
			&dir.join("other").to_string_lossy(),
		)
		.unwrap_err();
		assert_eq!(errno_name(missing.raw_os_error()), "ENOENT");
		std::fs::remove_dir_all(&dir).unwrap();
	}
}
