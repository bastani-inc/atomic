//! The listing digest of a mounted worktree, walked in parallel. It hashes the same lines in the same order as the
//! JavaScript walker in `worktree-changes.ts`, so either one may record a digest the other compares.

#[cfg(unix)]
use std::collections::HashSet;
#[cfg(unix)]
use std::ffi::OsString;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;
#[cfg(unix)]
use std::sync::Mutex;
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};

use napi_derive::napi;

#[napi(object)]
pub struct WorktreeListing {
	/// SHA-256 of the sorted listing lines, lowercase hex.
	pub digest: String,
	/// The newest change time in the listing, in nanoseconds since the epoch, as a decimal string.
	pub newest_ctime_ns: String,
}

/// Walks the worktree mounted at `mount_point`, skipping the top-level entries named in `skip_at_top`, and returns the
/// digest of its listing. Each entry is read with `lstat`, so a link it lists is recorded, not followed. Like the
/// in-process walk, it opens folders by path, so a folder replaced by a link while the walk runs is read through that
/// link. Runs on worker threads. Throws when any entry can't be read or a name isn't UTF-8, and off Linux and macOS.
#[napi(js_name = "worktreeListing")]
pub async fn worktree_listing(
	mount_point: String,
	skip_at_top: Vec<String>,
) -> napi::Result<WorktreeListing> {
	napi::tokio::task::spawn_blocking(move || read_listing(Path::new(&mount_point), &skip_at_top))
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error))
}

#[cfg(unix)]
fn read_listing(mount_point: &Path, skip_at_top: &[String]) -> Result<WorktreeListing, String> {
	use std::os::unix::fs::MetadataExt;

	let skip: HashSet<OsString> = skip_at_top.iter().map(OsString::from).collect();
	let top =
		std::fs::symlink_metadata(mount_point).map_err(|error| describe(mount_point, &error))?;
	let top_ctime = change_time_ns(&top);
	let top_line = [
		" top".to_string(),
		top.mode().to_string(),
		top.uid().to_string(),
		top.gid().to_string(),
		modification_time_ns(&top).to_string(),
		top_ctime.to_string(),
	]
	.join("\0");

	let walk = Walk {
		lines: Mutex::new(vec![top_line]),
		newest_ctime: Mutex::new(top_ctime),
		failure: Mutex::new(None),
		stopped: AtomicBool::new(false),
	};
	rayon::scope(|scope| walk.visit(scope, mount_point.to_path_buf(), String::new(), Some(&skip)));
	if let Some(failure) = walk.failure.into_inner().unwrap_or_else(|poison| poison.into_inner()) {
		return Err(failure);
	}
	let mut lines = walk.lines.into_inner().unwrap_or_else(|poison| poison.into_inner());
	lines.sort_unstable_by(|a, b| compare_utf16(a, b));
	Ok(WorktreeListing {
		digest: digest_of(&lines),
		newest_ctime_ns: walk
			.newest_ctime
			.into_inner()
			.unwrap_or_else(|poison| poison.into_inner())
			.to_string(),
	})
}

#[cfg(not(unix))]
fn read_listing(_mount_point: &Path, _skip_at_top: &[String]) -> Result<WorktreeListing, String> {
	Err("worktreeListing is only supported on Linux and macOS".to_string())
}

#[cfg(unix)]
struct Walk {
	lines: Mutex<Vec<String>>,
	newest_ctime: Mutex<i128>,
	failure: Mutex<Option<String>>,
	stopped: AtomicBool,
}

#[cfg(unix)]
impl Walk {
	fn visit<'scope>(
		&'scope self,
		scope: &rayon::Scope<'scope>,
		dir: PathBuf,
		relative: String,
		skip: Option<&'scope HashSet<OsString>>,
	) {
		if self.stopped.load(Ordering::Relaxed) {
			return;
		}
		if let Err(failure) = self.list_folder(scope, &dir, &relative, skip) {
			self.stopped.store(true, Ordering::Relaxed);
			let mut slot = self.failure.lock().unwrap_or_else(|poison| poison.into_inner());
			slot.get_or_insert(failure);
		}
	}

	fn list_folder<'scope>(
		&'scope self,
		scope: &rayon::Scope<'scope>,
		dir: &Path,
		relative: &str,
		skip: Option<&HashSet<OsString>>,
	) -> Result<(), String> {
		use std::os::unix::fs::MetadataExt;

		let mut lines = Vec::new();
		let mut newest = i128::MIN;
		for entry in std::fs::read_dir(dir).map_err(|error| describe(dir, &error))? {
			let entry = entry.map_err(|error| describe(dir, &error))?;
			let name = entry.file_name();
			if skip.is_some_and(|names| names.contains(&name)) {
				continue;
			}
			let path = entry.path();
			let Some(name) = name.to_str() else {
				return Err(format!("\"{}\" has a name that isn't UTF-8", path.display()));
			};
			let entry_relative = format!("{relative}/{name}");
			let metadata =
				std::fs::symlink_metadata(&path).map_err(|error| describe(&path, &error))?;
			let target = if metadata.file_type().is_symlink() {
				let target = std::fs::read_link(&path).map_err(|error| describe(&path, &error))?;
				String::from_utf8_lossy(std::os::unix::ffi::OsStrExt::as_bytes(target.as_os_str()))
					.into_owned()
			} else {
				String::new()
			};
			let ctime = change_time_ns(&metadata);
			newest = newest.max(ctime);
			lines.push(
				[
					entry_relative.clone(),
					metadata.mode().to_string(),
					metadata.uid().to_string(),
					metadata.gid().to_string(),
					metadata.size().to_string(),
					metadata.nlink().to_string(),
					metadata.ino().to_string(),
					modification_time_ns(&metadata).to_string(),
					ctime.to_string(),
					target,
				]
				.join("\0"),
			);
			if metadata.file_type().is_dir() {
				scope.spawn(move |scope| self.visit(scope, path, entry_relative, None));
			}
		}
		if !lines.is_empty() {
			self.lines.lock().unwrap_or_else(|poison| poison.into_inner()).append(&mut lines);
			let mut slot = self.newest_ctime.lock().unwrap_or_else(|poison| poison.into_inner());
			*slot = (*slot).max(newest);
		}
		Ok(())
	}
}

#[cfg(unix)]
fn change_time_ns(metadata: &std::fs::Metadata) -> i128 {
	use std::os::unix::fs::MetadataExt;
	i128::from(metadata.ctime()) * 1_000_000_000 + i128::from(metadata.ctime_nsec())
}

#[cfg(unix)]
fn modification_time_ns(metadata: &std::fs::Metadata) -> i128 {
	use std::os::unix::fs::MetadataExt;
	i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec())
}

#[cfg(unix)]
fn describe(path: &Path, error: &std::io::Error) -> String {
	format!("{}: {error}", path.display())
}

/// SHA-256 of `lines`, each followed by a newline, as lowercase hex.
#[cfg(unix)]
fn digest_of(lines: &[String]) -> String {
	use sha2::{Digest, Sha256};
	let mut hash = Sha256::new();
	for line in lines {
		hash.update(line.as_bytes());
		hash.update(b"\n");
	}
	hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Orders two strings by their UTF-16 code units, as JavaScript's default sort does. UTF-8 byte order agrees with it
/// except where a character above U+FFFF meets one in U+E000..=U+FFFF, so only the first differing characters are
/// compared that way.
#[cfg(any(unix, test))]
fn compare_utf16(a: &str, b: &str) -> std::cmp::Ordering {
	let (a_bytes, b_bytes) = (a.as_bytes(), b.as_bytes());
	let Some(first_difference) = a_bytes.iter().zip(b_bytes).position(|(x, y)| x != y) else {
		return a_bytes.len().cmp(&b_bytes.len());
	};
	let mut start = first_difference;
	while !a.is_char_boundary(start) {
		start -= 1;
	}
	let a_char = a[start..].chars().next();
	let b_char = b[start..].chars().next();
	match (a_char, b_char) {
		(Some(x), Some(y)) => {
			let mut x_units = [0u16; 2];
			let mut y_units = [0u16; 2];
			x.encode_utf16(&mut x_units).iter().cmp(y.encode_utf16(&mut y_units).iter())
		},
		_ => a_bytes.len().cmp(&b_bytes.len()),
	}
}

#[cfg(test)]
mod tests {
	use super::compare_utf16;
	use std::cmp::Ordering;

	#[test]
	fn orders_strings_by_utf16_code_units_like_javascript() {
		assert_eq!(compare_utf16("a", "b"), Ordering::Less);
		assert_eq!(compare_utf16("a", "ab"), Ordering::Less);
		assert_eq!(compare_utf16("ab", "ab"), Ordering::Equal);
		assert_eq!(compare_utf16("/x\u{10000}", "/x\u{FFFD}"), Ordering::Less);
		assert_eq!(compare_utf16("/x\u{E000}", "/x\u{1F600}"), Ordering::Greater);
		assert_eq!(compare_utf16("/x\u{1F600}", "/x\u{1F601}"), Ordering::Less);
		assert_eq!(compare_utf16("é", "z"), Ordering::Greater);
	}
}
