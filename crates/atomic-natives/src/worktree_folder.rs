//! Folder handles that never follow a link, for changing a live worktree's files in place.
//!
//! A [`WorktreeFolder`] is an open handle on one folder. Every look, create, link, move, removal and permission or
//! time change goes through the handle of the folder the entry is in, and opening a child folder refuses a link (or,
//! on Windows, any reparse point) instead of following it. A folder another program swaps for a link while this runs
//! can therefore never lead a change outside the folder tree the first handle was opened on.
//!
//! Errors carry the POSIX name of what happened at the start of their message (`EEXIST: …`, `ENOENT: …`, `ELOOP: …`,
//! `ENOTDIR: …`, `ENOTEMPTY: …`, `EACCES: …`, `EPERM: …`, `EBUSY: …`, `EXDEV: …`, `EINVAL: …`, `EIO: …`), on every
//! operating system.

use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::task::{Promise, blocking};

#[cfg(unix)]
#[path = "worktree_folder/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "worktree_folder/windows.rs"]
mod platform;
#[cfg(all(test, unix))]
#[path = "worktree_folder/unix_tests.rs"]
mod unix_tests;

/// What went wrong, with the POSIX name of it.
#[derive(Debug)]
pub(crate) struct FolderError {
	pub code: &'static str,
	pub detail: String,
}

impl FolderError {
	pub fn new(code: &'static str, detail: impl Into<String>) -> Self {
		Self { code, detail: detail.into() }
	}
}

pub(crate) type FolderResult<T> = std::result::Result<T, FolderError>;

fn to_napi(operation: &str, name: &str, error: FolderError) -> napi::Error {
	napi::Error::from_reason(format!("{}: {operation} \"{name}\": {}", error.code, error.detail))
}

/// One entry, as `lstat` shows it (a link is never followed).
pub(crate) struct EntryStat {
	pub kind: &'static str,
	pub id: u128,
	pub size: u64,
	pub atime_ns: i128,
	pub mtime_ns: i128,
	pub ctime_ns: i128,
	pub mode: u32,
	pub links: u32,
	pub folder_link: bool,
}

/// One entry, as a folder handle shows it: a link is never followed.
#[napi(object)]
pub struct WorktreeEntryStat {
	/// `"file"`, `"folder"`, `"link"` (on Windows, any reparse point) or `"other"`.
	pub kind: String,
	/// The entry's identity on its volume (an inode or file ID), as a decimal number.
	pub id: String,
	pub size: f64,
	/// Last access time in nanoseconds since 1970, as a decimal number.
	pub atime_ns: String,
	/// Last modification time in nanoseconds since 1970, as a decimal number.
	pub mtime_ns: String,
	/// Last change of contents or metadata in nanoseconds since 1970, as a decimal number.
	pub ctime_ns: String,
	/// Permission bits. On Windows: `0o444` when read-only, else `0o666`, plus `0o111` for a folder.
	pub mode: u32,
	pub links: u32,
	/// For a link: whether it is a link to a folder (Windows records this; elsewhere always false).
	pub folder_link: bool,
}

impl From<EntryStat> for WorktreeEntryStat {
	fn from(stat: EntryStat) -> Self {
		Self {
			kind: stat.kind.to_owned(),
			id: stat.id.to_string(),
			size: stat.size as f64,
			atime_ns: stat.atime_ns.to_string(),
			mtime_ns: stat.mtime_ns.to_string(),
			ctime_ns: stat.ctime_ns.to_string(),
			mode: stat.mode,
			links: stat.links,
			folder_link: stat.folder_link,
		}
	}
}

/// An entry name must be one path component: not empty, `.` or `..`, and without a separator (or, on Windows, a
/// colon, which would name a stream of a file).
fn check_name(name: &str) -> FolderResult<()> {
	let separators: &[char] = if cfg!(windows) { &['/', '\\', ':', '\0'] } else { &['/', '\0'] };
	if name.is_empty() || name == "." || name == ".." || name.contains(separators) {
		return Err(FolderError::new("EINVAL", "not a single file or folder name"));
	}
	Ok(())
}

fn parse_ns(value: &str) -> napi::Result<i128> {
	value
		.parse::<i128>()
		.map_err(|_| napi::Error::from_reason(format!("EINVAL: \"{value}\" is not a time")))
}

/// An open handle on one folder; see the module documentation.
#[napi]
pub struct WorktreeFolder {
	inner: Option<Arc<platform::Folder>>,
}

impl WorktreeFolder {
	fn handle(&self) -> napi::Result<Arc<platform::Folder>> {
		self
			.inner
			.clone()
			.ok_or_else(|| napi::Error::from_reason("EBADF: the folder handle is closed"))
	}
}

/// Opens the folder at `path`. On Linux and macOS the last part of `path` must not be a link; on Windows the path may
/// end at a mount point (a worktree is mounted at a folder), and everything below it is opened without following.
#[napi]
pub fn open_worktree_folder(path: String) -> Promise<WorktreeFolder> {
	blocking("worktree-folder-open", (), move |_| {
		let folder = platform::open(&path).map_err(|error| to_napi("open", &path, error))?;
		Ok(WorktreeFolder { inner: Some(Arc::new(folder)) })
	})
}

#[napi]
impl WorktreeFolder {
	/// Opens the child folder `name`, refusing a link with `ELOOP` and anything else that isn't a folder with
	/// `ENOTDIR`.
	#[napi]
	pub fn open_child(&self, name: String) -> Result<Promise<WorktreeFolder>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-open-child", (), move |_| {
			check_name(&name)
				.and_then(|()| folder.open_child(&name))
				.map_err(|error| to_napi("open", &name, error))
				.map(|child| WorktreeFolder { inner: Some(Arc::new(child)) })
		}))
	}

	/// The names of the entries in this folder, without `.` and `..`, in no particular order.
	#[napi]
	pub fn names(&self) -> Result<Promise<Vec<String>>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-names", (), move |_| {
			folder.names().map_err(|error| to_napi("list", ".", error))
		}))
	}

	/// The entry `name` (or, without a name, this folder) as `lstat` shows it; `null` when nothing is there.
	#[napi]
	pub fn stat(&self, name: Option<String>) -> Result<Promise<Option<WorktreeEntryStat>>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-stat", (), move |_| {
			let label = name.clone().unwrap_or_else(|| ".".to_owned());
			if let Some(name) = &name {
				check_name(name).map_err(|error| to_napi("stat", &label, error))?;
			}
			folder
				.stat(name.as_deref())
				.map(|stat| stat.map(Into::into))
				.map_err(|error| to_napi("stat", &label, error))
		}))
	}

	/// Makes the folder `name`; `EEXIST` when anything is there.
	#[napi]
	pub fn make_folder(&self, name: String, mode: u32) -> Result<Promise<()>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-mkdir", (), move |_| {
			check_name(&name)
				.and_then(|()| folder.make_folder(&name, mode))
				.map_err(|error| to_napi("make", &name, error))
		}))
	}

	/// Removes the empty folder `name`; `ENOTEMPTY` when something is in it.
	#[napi]
	pub fn remove_folder(&self, name: String) -> Result<Promise<()>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-rmdir", (), move |_| {
			check_name(&name)
				.and_then(|()| folder.remove(&name, true))
				.map_err(|error| to_napi("remove", &name, error))
		}))
	}

	/// Removes the file or link `name` (a link itself, never what it points to).
	#[napi]
	pub fn remove_file(&self, name: String) -> Result<Promise<()>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-unlink", (), move |_| {
			check_name(&name)
				.and_then(|()| folder.remove(&name, false))
				.map_err(|error| to_napi("remove", &name, error))
		}))
	}

	/// Moves the entry `name` to `to_name` in the folder `to`, on the same volume; `EEXIST` when anything is there.
	#[napi]
	pub fn move_into(
		&self,
		name: String,
		to: &WorktreeFolder,
		to_name: String,
	) -> Result<Promise<()>> {
		let (folder, to) = (self.handle()?, to.handle()?);
		Ok(blocking("worktree-folder-move", (), move |_| {
			check_name(&name)
				.and_then(|()| check_name(&to_name))
				.and_then(|()| folder.move_into(&name, &to, &to_name))
				.map_err(|error| to_napi("move", &name, error))
		}))
	}

	/// Adds the name `to_name` in the folder `to` for the file `name` (a hard link); `EEXIST` when anything is there.
	#[napi]
	pub fn link_into(
		&self,
		name: String,
		to: &WorktreeFolder,
		to_name: String,
	) -> Result<Promise<()>> {
		let (folder, to) = (self.handle()?, to.handle()?);
		Ok(blocking("worktree-folder-link", (), move |_| {
			check_name(&name)
				.and_then(|()| check_name(&to_name))
				.and_then(|()| folder.link_into(&name, &to, &to_name))
				.map_err(|error| to_napi("link", &name, error))
		}))
	}

	/// Makes the link `name` pointing to `target`; `EEXIST` when anything is there. `folder` says whether it points to
	/// a folder, which Windows needs to know.
	#[napi]
	pub fn make_link(&self, target: String, name: String, folder: bool) -> Result<Promise<()>> {
		let handle = self.handle()?;
		Ok(blocking("worktree-folder-symlink", (), move |_| {
			check_name(&name)
				.and_then(|()| handle.make_link(&target, &name, folder))
				.map_err(|error| to_napi("make link", &name, error))
		}))
	}

	/// Where the link `name` points.
	#[napi]
	pub fn read_link(&self, name: String) -> Result<Promise<String>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-readlink", (), move |_| {
			check_name(&name)
				.and_then(|()| folder.read_link(&name))
				.map_err(|error| to_napi("read link", &name, error))
		}))
	}

	/// Makes the file `name` (`EEXIST` when anything is there) as a copy of the regular file `source_name` in
	/// `source`, with permissions `mode` and the given access and modification times (nanoseconds since 1970, as
	/// decimal numbers). A `source_name` that isn't a regular file fails with `EINVAL`; on failure the new file goes.
	#[napi]
	pub fn copy_file_from(
		&self,
		source: &WorktreeFolder,
		source_name: String,
		name: String,
		mode: u32,
		atime_ns: String,
		mtime_ns: String,
	) -> Result<Promise<()>> {
		let (folder, source) = (self.handle()?, source.handle()?);
		let (atime_ns, mtime_ns) = (parse_ns(&atime_ns)?, parse_ns(&mtime_ns)?);
		Ok(blocking("worktree-folder-copy", (), move |_| {
			check_name(&name)
				.and_then(|()| check_name(&source_name))
				.and_then(|()| {
					folder.copy_file_from(&source, &source_name, &name, mode, atime_ns, mtime_ns)
				})
				.map_err(|error| to_napi("copy", &name, error))
		}))
	}

	/// Whether the regular file `name` holds the same bytes as the regular file `other_name` in `other`; `null` when
	/// either isn't a regular file (or isn't there). Opening never waits on a pipe.
	#[napi]
	pub fn same_content(
		&self,
		name: String,
		other: &WorktreeFolder,
		other_name: String,
	) -> Result<Promise<Option<bool>>> {
		let (folder, other) = (self.handle()?, other.handle()?);
		Ok(blocking("worktree-folder-compare", (), move |_| {
			check_name(&name)
				.and_then(|()| check_name(&other_name))
				.and_then(|()| folder.same_content(&name, &other, &other_name))
				.map_err(|error| to_napi("compare", &name, error))
		}))
	}

	/// Sets this folder's permissions (on Windows, only whether it is read-only).
	#[napi]
	pub fn set_mode(&self, mode: u32) -> Result<Promise<()>> {
		let folder = self.handle()?;
		Ok(blocking("worktree-folder-chmod", (), move |_| {
			folder.set_mode(mode).map_err(|error| to_napi("chmod", ".", error))
		}))
	}

	/// Sets this folder's access and modification times (nanoseconds since 1970, as decimal numbers).
	#[napi]
	pub fn set_times(&self, atime_ns: String, mtime_ns: String) -> Result<Promise<()>> {
		let folder = self.handle()?;
		let (atime_ns, mtime_ns) = (parse_ns(&atime_ns)?, parse_ns(&mtime_ns)?);
		Ok(blocking("worktree-folder-utimes", (), move |_| {
			folder.set_times(atime_ns, mtime_ns).map_err(|error| to_napi("set times", ".", error))
		}))
	}

	/// Closes the handle once no operation still uses it; closing again does nothing.
	#[napi]
	pub fn close(&mut self) {
		self.inner = None;
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn names_must_be_one_component() {
		for bad in ["", ".", "..", "a/b", "a\0b"] {
			assert_eq!(check_name(bad).unwrap_err().code, "EINVAL", "{bad:?}");
		}
		assert!(check_name("app.js").is_ok());
		assert!(check_name(".atomic-restore-files-1").is_ok());
		if cfg!(windows) {
			assert!(check_name("a\\b").is_err());
			assert!(check_name("file:stream").is_err());
		}
	}
}
