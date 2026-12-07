//! The Linux and macOS folder handles, called directly: what each operation refuses and what it reports.

use std::ffi::CString;
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use super::platform::{self, Folder};

/// A fresh empty folder under the system's temporary folder, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
	fn new(name: &str) -> Self {
		let path =
			std::env::temp_dir().join(format!("atomic-worktree-folder-{}-{name}", std::process::id()));
		let _ = fs::remove_dir_all(&path);
		fs::create_dir_all(&path).unwrap();
		Self(path)
	}

	fn path(&self, name: &str) -> PathBuf {
		self.0.join(name)
	}

	fn folder(&self) -> Folder {
		open(&self.0)
	}
}

impl Drop for Scratch {
	fn drop(&mut self) {
		let _ = fs::remove_dir_all(&self.0);
	}
}

fn open(path: &Path) -> Folder {
	platform::open(path.to_str().unwrap()).unwrap()
}

fn code<T>(result: super::FolderResult<T>) -> &'static str {
	match result {
		Ok(_) => "ok",
		Err(error) => error.code,
	}
}

fn now_ns() -> i128 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as i128
}

#[test]
fn a_folder_handle_opens_only_a_real_folder() {
	let scratch = Scratch::new("open");
	fs::create_dir(scratch.path("real")).unwrap();
	fs::write(scratch.path("file"), "a file").unwrap();
	symlink(scratch.path("real"), scratch.path("link")).unwrap();

	// A link is refused, never followed: Linux says ENOTDIR for a link opened as a folder, macOS ELOOP.
	let refused_link = |result: &'static str| matches!(result, "ELOOP" | "ENOTDIR");
	assert!(refused_link(code(platform::open(scratch.path("link").to_str().unwrap()))));
	assert_eq!(code(platform::open(scratch.path("file").to_str().unwrap())), "ENOTDIR");
	let root = scratch.folder();
	assert!(refused_link(code(root.open_child("link"))));
	assert_eq!(code(root.open_child("file")), "ENOTDIR");
	assert_eq!(code(root.open_child("missing")), "ENOENT");
	assert!(root.open_child("real").is_ok());
}

#[test]
fn a_stat_reports_times_to_the_nanosecond() {
	let scratch = Scratch::new("times");
	fs::write(scratch.path("source"), "bytes").unwrap();
	let root = scratch.folder();
	let (atime, mtime) = (1_600_000_000_987_654_321, 1_700_000_000_123_456_789);
	let before = now_ns();
	root.copy_file_from(&root, "source", "copy", 0o640, atime, mtime).unwrap();
	let after = now_ns();

	let stat = root.stat(Some("copy")).unwrap().unwrap();
	assert_eq!(stat.kind, "file");
	assert_eq!(stat.size, 5);
	assert_eq!(stat.mode, 0o640);
	assert_eq!(stat.atime_ns, atime);
	assert_eq!(stat.mtime_ns, mtime);
	// The status-change time is the moment of the copy, read to the nanosecond (coarse clocks round down).
	assert!(
		stat.ctime_ns >= before - 20_000_000 && stat.ctime_ns <= after + 20_000_000,
		"{}",
		stat.ctime_ns
	);
	assert_eq!(fs::read(scratch.path("copy")).unwrap(), b"bytes");
}

#[test]
fn a_copy_never_replaces_a_name_and_reads_only_a_regular_file() {
	let scratch = Scratch::new("copy");
	fs::write(scratch.path("source"), "new").unwrap();
	fs::write(scratch.path("taken"), "kept").unwrap();
	symlink(scratch.path("source"), scratch.path("link-to-source")).unwrap();
	symlink(scratch.path("elsewhere"), scratch.path("dangling")).unwrap();
	let fifo = CString::new(scratch.path("fifo").to_str().unwrap()).unwrap();
	// SAFETY: `fifo` is a valid C string.
	assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
	let root = scratch.folder();

	assert_eq!(code(root.copy_file_from(&root, "source", "taken", 0o644, 0, 0)), "EEXIST");
	assert_eq!(fs::read(scratch.path("taken")).unwrap(), b"kept");
	assert_eq!(code(root.copy_file_from(&root, "source", "dangling", 0o644, 0, 0)), "EEXIST");
	assert!(!scratch.path("elsewhere").exists(), "nothing is written through a link");
	// A link, a missing name and a named pipe (which would block a plain open) aren't regular files to copy.
	for source in ["link-to-source", "missing", "fifo"] {
		assert_eq!(
			code(root.copy_file_from(&root, source, "out", 0o644, 0, 0)),
			"EINVAL",
			"{source}"
		);
		assert!(!scratch.path("out").exists(), "{source}");
	}
}

#[test]
fn a_copy_from_a_file_it_may_not_read_says_so() {
	// SAFETY: getuid has no preconditions.
	if unsafe { libc::getuid() } == 0 {
		return;
	}
	let scratch = Scratch::new("unreadable");
	fs::write(scratch.path("secret"), "hidden").unwrap();
	fs::set_permissions(scratch.path("secret"), fs::Permissions::from_mode(0o000)).unwrap();
	let root = scratch.folder();

	assert_eq!(code(root.copy_file_from(&root, "secret", "out", 0o644, 0, 0)), "EACCES");
}

#[test]
fn contents_are_compared_to_the_last_byte() {
	let scratch = Scratch::new("compare");
	let mut long = vec![7u8; 2 * 1024 * 1024 + 5];
	fs::write(scratch.path("a"), &long).unwrap();
	fs::write(scratch.path("same"), &long).unwrap();
	*long.last_mut().unwrap() = 8;
	fs::write(scratch.path("last-byte"), &long).unwrap();
	fs::write(scratch.path("short"), "short").unwrap();
	fs::create_dir(scratch.path("folder")).unwrap();
	let root = scratch.folder();

	assert_eq!(root.same_content("a", &root, "same").unwrap(), Some(true));
	assert_eq!(root.same_content("a", &root, "last-byte").unwrap(), Some(false));
	assert_eq!(root.same_content("a", &root, "short").unwrap(), Some(false));
	assert_eq!(root.same_content("a", &root, "folder").unwrap(), None);
}

#[test]
fn each_refusal_carries_its_posix_name() {
	let scratch = Scratch::new("refusals");
	fs::create_dir(scratch.path("folder")).unwrap();
	fs::write(scratch.path("folder/inside"), "x").unwrap();
	fs::write(scratch.path("file"), "x").unwrap();
	let root = scratch.folder();

	// Removing a folder as a file is refused: Linux says EISDIR, macOS EPERM. The folder stays either way.
	let folder_as_file = code(root.remove("folder", false));
	assert_eq!(folder_as_file, if cfg!(target_os = "macos") { "EPERM" } else { "EISDIR" });
	assert!(scratch.path("folder/inside").exists());
	assert_eq!(code(root.remove("folder", true)), "ENOTEMPTY");
	assert_eq!(code(root.remove("file", true)), "ENOTDIR");
	assert_eq!(code(root.link_into("folder", &root, "hard-link")), "EPERM");
	assert_eq!(code(root.move_into("file", &root, "folder")), "EEXIST");
	assert_eq!(code(root.make_folder("file", 0o700)), "EEXIST");
}

#[test]
fn listing_a_folder_after_a_lookup_that_found_nothing_lists_it() {
	let scratch = Scratch::new("names");
	fs::write(scratch.path("one"), "1").unwrap();
	let root = scratch.folder();

	// The lookup leaves "no such entry" behind as the thread's last error.
	assert!(root.stat(Some("missing")).unwrap().is_none());
	assert_eq!(root.names().unwrap(), vec!["one".to_owned()]);
}

#[test]
fn reading_a_link_that_isnt_one_says_why() {
	let scratch = Scratch::new("read-link");
	fs::write(scratch.path("file"), "not a link").unwrap();
	symlink("target/of/link", scratch.path("link")).unwrap();
	let root = scratch.folder();

	assert_eq!(root.read_link("link").unwrap(), "target/of/link");
	assert_eq!(code(root.read_link("file")), "EINVAL");
	assert_eq!(code(root.read_link("missing")), "ENOENT");
}

#[test]
fn a_folder_never_moves_into_itself() {
	let scratch = Scratch::new("into-itself");
	fs::create_dir_all(scratch.path("outer/inner")).unwrap();
	let root = scratch.folder();
	let inner = root.open_child("outer").unwrap().open_child("inner").unwrap();

	assert_eq!(code(root.move_into("outer", &inner, "moved")), "EINVAL");
	assert!(scratch.path("outer/inner").is_dir());
}

#[cfg(target_os = "linux")]
#[test]
fn a_move_to_another_file_system_says_so() {
	use std::os::unix::fs::MetadataExt;
	let scratch = Scratch::new("cross-device");
	let other = PathBuf::from(format!("/dev/shm/atomic-worktree-folder-{}", std::process::id()));
	if fs::create_dir_all(&other).is_err() {
		return;
	}
	let same_device = fs::metadata(&scratch.0).unwrap().dev() == fs::metadata(&other).unwrap().dev();
	fs::write(scratch.path("file"), "x").unwrap();
	let result = code(scratch.folder().move_into("file", &open(&other), "file"));
	let _ = fs::remove_dir_all(&other);
	if !same_device {
		assert_eq!(result, "EXDEV");
	}
}
