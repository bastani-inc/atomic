use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

use blockdiff::dup_target_fd;

fn scratch_file(name: &str, data: &[u8]) -> PathBuf {
	let path = std::env::temp_dir().join(format!(
		"blockdiff-handle-{name}-{}-{:x}",
		std::process::id(),
		std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
	));
	fs::write(&path, data).unwrap();
	path
}

#[cfg(unix)]
fn raw(file: &File) -> i64 {
	use std::os::fd::AsRawFd;
	i64::from(file.as_raw_fd())
}

#[cfg(windows)]
fn raw(file: &File) -> i64 {
	use std::os::windows::io::AsRawHandle;
	file.as_raw_handle() as isize as i64
}

#[test]
fn duplicated_handles_read_the_same_file_and_leave_the_original_open() {
	let path = scratch_file("dup", b"descriptor contents");
	let mut original = File::open(&path).unwrap();
	let mut dup = dup_target_fd(raw(&original)).unwrap();
	let mut text = String::new();
	dup.read_to_string(&mut text).unwrap();
	assert_eq!(text, "descriptor contents");
	drop(dup);

	original.seek(SeekFrom::Start(0)).unwrap();
	let mut again = String::new();
	original.read_to_string(&mut again).unwrap();
	assert_eq!(again, "descriptor contents");
	drop(original);
	fs::remove_file(&path).unwrap();
}

#[test]
fn invalid_handles_are_refused() {
	assert_eq!(dup_target_fd(-1).unwrap_err().code(), "INVALID_INPUT");
	#[cfg(unix)]
	{
		assert_eq!(dup_target_fd(i64::from(i32::MAX) + 1).unwrap_err().code(), "INVALID_INPUT");
		assert_eq!(dup_target_fd(1_000_000).unwrap_err().code(), "IO");
	}
	#[cfg(windows)]
	{
		assert_eq!(dup_target_fd(0).unwrap_err().code(), "INVALID_INPUT");
		assert_eq!(dup_target_fd(0x7_7774).unwrap_err().code(), "IO");
	}
}
