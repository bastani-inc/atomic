//! Folder handles on Linux and macOS: `openat` and the other `*at` calls relative to an `O_DIRECTORY | O_NOFOLLOW`
//! descriptor.

use std::ffi::{CStr, CString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

use super::{EntryStat, FolderError, FolderResult};

const FOLDER_FLAGS: libc::c_int =
	libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
const READ_FLAGS: libc::c_int =
	libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
const CHUNK: usize = 1024 * 1024;

pub struct Folder {
	fd: OwnedFd,
}

fn os_error(error: io::Error) -> FolderError {
	let code = match error.raw_os_error() {
		Some(libc::EEXIST) => "EEXIST",
		Some(libc::ENOENT) => "ENOENT",
		Some(libc::ELOOP) => "ELOOP",
		Some(libc::ENOTDIR) => "ENOTDIR",
		Some(libc::ENOTEMPTY) => "ENOTEMPTY",
		Some(libc::EACCES) => "EACCES",
		Some(libc::EPERM) => "EPERM",
		Some(libc::EBUSY) => "EBUSY",
		Some(libc::EXDEV) => "EXDEV",
		Some(libc::EINVAL) => "EINVAL",
		Some(libc::EISDIR) => "EISDIR",
		_ => "EIO",
	};
	FolderError::new(code, error.to_string())
}

fn check(result: libc::c_int) -> FolderResult<libc::c_int> {
	if result < 0 { Err(os_error(io::Error::last_os_error())) } else { Ok(result) }
}

fn c_name(name: &str) -> FolderResult<CString> {
	CString::new(name).map_err(|_| FolderError::new("EINVAL", "a name holds a NUL character"))
}

fn owned(fd: libc::c_int) -> OwnedFd {
	// SAFETY: `fd` was just returned by a successful open and nothing else owns it.
	unsafe { OwnedFd::from_raw_fd(fd) }
}

fn timespec(ns: i128) -> libc::timespec {
	libc::timespec {
		tv_sec: ns.div_euclid(1_000_000_000) as libc::time_t,
		tv_nsec: ns.rem_euclid(1_000_000_000) as libc::c_long,
	}
}

// `mode_t` and the `stat` field types differ between Linux and macOS, so some casts are no-ops on one of them.
#[allow(clippy::unnecessary_cast)]
fn entry_stat(st: &libc::stat) -> EntryStat {
	let format = st.st_mode as u32 & libc::S_IFMT as u32;
	let kind = if format == libc::S_IFDIR as u32 {
		"folder"
	} else if format == libc::S_IFLNK as u32 {
		"link"
	} else if format == libc::S_IFREG as u32 {
		"file"
	} else {
		"other"
	};
	EntryStat {
		kind,
		id: st.st_ino as u128,
		size: st.st_size as u64,
		atime_ns: st.st_atime as i128 * 1_000_000_000 + st.st_atime_nsec as i128,
		mtime_ns: st.st_mtime as i128 * 1_000_000_000 + st.st_mtime_nsec as i128,
		ctime_ns: st.st_ctime as i128 * 1_000_000_000 + st.st_ctime_nsec as i128,
		mode: st.st_mode as u32 & 0o7777,
		links: st.st_nlink as u32,
		folder_link: false,
	}
}

fn fstat(fd: RawFd) -> FolderResult<libc::stat> {
	let mut st = MaybeUninit::<libc::stat>::uninit();
	// SAFETY: `st` is written by a successful fstat.
	check(unsafe { libc::fstat(fd, st.as_mut_ptr()) })?;
	Ok(unsafe { st.assume_init() })
}

#[cfg(target_os = "linux")]
fn clear_errno() {
	// SAFETY: errno is this thread's.
	unsafe { *libc::__errno_location() = 0 };
}

#[cfg(target_os = "macos")]
fn clear_errno() {
	// SAFETY: errno is this thread's.
	unsafe { *libc::__error() = 0 };
}

pub fn open(path: &str) -> FolderResult<Folder> {
	let path =
		CString::new(path).map_err(|_| FolderError::new("EINVAL", "a path holds a NUL character"))?;
	// SAFETY: `path` is a valid C string.
	let fd = check(unsafe { libc::open(path.as_ptr(), FOLDER_FLAGS) })?;
	Ok(Folder { fd: owned(fd) })
}

impl Folder {
	fn raw(&self) -> RawFd {
		self.fd.as_raw_fd()
	}

	fn open_at(&self, name: &str, flags: libc::c_int, mode: libc::c_uint) -> FolderResult<OwnedFd> {
		let name = c_name(name)?;
		// SAFETY: `name` is a valid C string and `self.raw()` an open folder.
		Ok(owned(check(unsafe { libc::openat(self.raw(), name.as_ptr(), flags, mode) })?))
	}

	/// A regular file opened for reading, or `None` when `name` is something else or isn't there.
	#[allow(clippy::unnecessary_cast)]
	fn open_regular(&self, name: &str) -> FolderResult<Option<File>> {
		let fd = match self.open_at(name, READ_FLAGS, 0) {
			Ok(fd) => fd,
			Err(error) if matches!(error.code, "ENOENT" | "ELOOP") => return Ok(None),
			Err(error) => return Err(error),
		};
		if fstat(fd.as_raw_fd())?.st_mode as u32 & libc::S_IFMT as u32 != libc::S_IFREG as u32 {
			return Ok(None);
		}
		Ok(Some(File::from(fd)))
	}

	pub fn open_child(&self, name: &str) -> FolderResult<Folder> {
		Ok(Folder { fd: self.open_at(name, FOLDER_FLAGS, 0)? })
	}

	pub fn names(&self) -> FolderResult<Vec<String>> {
		// SAFETY: duplicating an open descriptor.
		let copy = check(unsafe { libc::fcntl(self.raw(), libc::F_DUPFD_CLOEXEC, 0) })?;
		// SAFETY: `copy` is ours; fdopendir takes it over.
		let dir = unsafe { libc::fdopendir(copy) };
		if dir.is_null() {
			let error = io::Error::last_os_error();
			drop(owned(copy));
			return Err(os_error(error));
		}
		let mut names = Vec::new();
		let mut failure = None;
		// SAFETY: `dir` is a valid stream until closedir below.
		unsafe { libc::rewinddir(dir) };
		loop {
			clear_errno();
			// SAFETY: as above.
			let entry = unsafe { libc::readdir(dir) };
			if entry.is_null() {
				let error = io::Error::last_os_error();
				if error.raw_os_error().unwrap_or(0) != 0 {
					failure = Some(os_error(error));
				}
				break;
			}
			// SAFETY: readdir returned an entry with a NUL-terminated name.
			let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
			let bytes = name.to_bytes();
			if bytes == b"." || bytes == b".." {
				continue;
			}
			match std::str::from_utf8(bytes) {
				Ok(name) => names.push(name.to_owned()),
				Err(_) => {
					failure = Some(FolderError::new("EILSEQ", "an entry's name isn't UTF-8"));
					break;
				},
			}
		}
		// SAFETY: closes the stream and the descriptor it took over.
		unsafe { libc::closedir(dir) };
		match failure {
			Some(error) => Err(error),
			None => Ok(names),
		}
	}

	pub fn stat(&self, name: Option<&str>) -> FolderResult<Option<EntryStat>> {
		let Some(name) = name else { return Ok(Some(entry_stat(&fstat(self.raw())?))) };
		let name = c_name(name)?;
		let mut st = MaybeUninit::<libc::stat>::uninit();
		// SAFETY: `name` is a valid C string; `st` is written on success.
		let result = unsafe {
			libc::fstatat(self.raw(), name.as_ptr(), st.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW)
		};
		if result < 0 {
			let error = io::Error::last_os_error();
			return if error.raw_os_error() == Some(libc::ENOENT) {
				Ok(None)
			} else {
				Err(os_error(error))
			};
		}
		Ok(Some(entry_stat(&unsafe { st.assume_init() })))
	}

	pub fn make_folder(&self, name: &str, mode: u32) -> FolderResult<()> {
		let name = c_name(name)?;
		// SAFETY: `name` is a valid C string.
		check(unsafe { libc::mkdirat(self.raw(), name.as_ptr(), mode as libc::mode_t) }).map(drop)
	}

	pub fn remove(&self, name: &str, folder: bool) -> FolderResult<()> {
		let name = c_name(name)?;
		let flags = if folder { libc::AT_REMOVEDIR } else { 0 };
		// SAFETY: `name` is a valid C string.
		check(unsafe { libc::unlinkat(self.raw(), name.as_ptr(), flags) }).map(drop)
	}

	pub fn move_into(&self, name: &str, to: &Folder, to_name: &str) -> FolderResult<()> {
		let (name, to_name) = (c_name(name)?, c_name(to_name)?);
		// SAFETY: both names are valid C strings and both descriptors open folders. `renameat2` is called through
		// `syscall`, as in `advisory_lock.rs`, because musl libc has no `renameat2` function to link against.
		#[cfg(target_os = "linux")]
		let result = unsafe {
			libc::syscall(
				libc::SYS_renameat2,
				self.raw(),
				name.as_ptr(),
				to.raw(),
				to_name.as_ptr(),
				libc::RENAME_NOREPLACE,
			)
		} as libc::c_int;
		// SAFETY: as above.
		#[cfg(target_os = "macos")]
		let result = unsafe {
			libc::renameatx_np(
				self.raw(),
				name.as_ptr(),
				to.raw(),
				to_name.as_ptr(),
				libc::RENAME_EXCL,
			)
		};
		check(result).map(drop)
	}

	pub fn link_into(&self, name: &str, to: &Folder, to_name: &str) -> FolderResult<()> {
		let (name, to_name) = (c_name(name)?, c_name(to_name)?);
		// SAFETY: both names are valid C strings; flags 0 links a link itself, never what it points to.
		check(unsafe { libc::linkat(self.raw(), name.as_ptr(), to.raw(), to_name.as_ptr(), 0) })
			.map(drop)
	}

	pub fn make_link(&self, target: &str, name: &str, _folder: bool) -> FolderResult<()> {
		let (target, name) = (c_name(target)?, c_name(name)?);
		// SAFETY: both are valid C strings.
		check(unsafe { libc::symlinkat(target.as_ptr(), self.raw(), name.as_ptr()) }).map(drop)
	}

	pub fn read_link(&self, name: &str) -> FolderResult<String> {
		let name = c_name(name)?;
		let mut buffer = vec![0u8; 4096];
		loop {
			// SAFETY: `buffer` has `len` writable bytes.
			let read = unsafe {
				libc::readlinkat(self.raw(), name.as_ptr(), buffer.as_mut_ptr().cast(), buffer.len())
			};
			if read < 0 {
				return Err(os_error(io::Error::last_os_error()));
			}
			if (read as usize) < buffer.len() {
				buffer.truncate(read as usize);
				return String::from_utf8(buffer)
					.map_err(|_| FolderError::new("EILSEQ", "a link's target isn't UTF-8"));
			}
			buffer.resize(buffer.len() * 2, 0);
		}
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
		let flags =
			libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
		let mut to = File::from(self.open_at(name, flags, 0o600)?);
		let written = (|| -> FolderResult<()> {
			io::copy(&mut from, &mut to).map_err(os_error)?;
			to.flush().map_err(os_error)?;
			// SAFETY: `to` is open.
			check(unsafe { libc::fchmod(to.as_raw_fd(), (mode & 0o7777) as libc::mode_t) })?;
			let times = [timespec(atime_ns), timespec(mtime_ns)];
			// SAFETY: `times` holds two timespecs.
			check(unsafe { libc::futimens(to.as_raw_fd(), times.as_ptr()) }).map(drop)
		})();
		if written.is_err() {
			drop(to);
			let _ = self.remove(name, false);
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
		let (size_a, size_b) = (fstat(a.as_raw_fd())?.st_size, fstat(b.as_raw_fd())?.st_size);
		if size_a != size_b {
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
		// SAFETY: `self.raw()` is open.
		check(unsafe { libc::fchmod(self.raw(), (mode & 0o7777) as libc::mode_t) }).map(drop)
	}

	pub fn set_times(&self, atime_ns: i128, mtime_ns: i128) -> FolderResult<()> {
		let times = [timespec(atime_ns), timespec(mtime_ns)];
		// SAFETY: `times` holds two timespecs.
		check(unsafe { libc::futimens(self.raw(), times.as_ptr()) }).map(drop)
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
			Err(error) => return Err(os_error(error)),
		}
	}
	Ok(filled)
}
