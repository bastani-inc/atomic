//! Which folders an output may be written in.
//!
//! Every output is made in a private staging folder inside its folder, then published (renamed or linked into place)
//! or removed by name. Those steps resolve the folder's path again, so the folder and every folder above it must be
//! ones no other account can change. The path is resolved once (`canonicalize`), then checked one folder at a time
//! from `/` down to the output's folder. Each must be:
//!
//! - a real folder (not a link or another kind of file);
//! - on a local file system whose permissions this machine enforces (on Linux a known local `statfs` type, as the
//!   TypeScript state-folder check accepts, with an overlay's visible layer folders checked as it checks them; see
//!   [`overlay`]; on macOS an APFS or HFS+ volume marked local and not mounted to ignore ownership), not a network or
//!   userspace one, where a server or daemon decides who can write;
//! - owned by this account or by root;
//! - not writable by other accounts unless it is sticky (only an entry's owner, the folder's owner or root can then
//!   rename or remove an entry, `inode(7)`), as `/tmp` is;
//! - not writable by the other members of its group unless it is sticky. There is no exception for an account's own
//!   private group: telling that nobody else is in a group would mean trusting every source of group membership the
//!   system has (files, systemd, LDAP, SSSD), and `chmod g-w` fixes such a folder. A shell with umask 002 (the Ubuntu
//!   default) creates folders like that; Atomic creates its own with mode 0700;
//! - not opened to another account by an access control entry: on Linux a named user or group entry of the access ACL
//!   (and, for the output's folder, the default ACL) that can write; on macOS an allow entry giving another account a
//!   right to add, delete, change the ACL or take ownership (entries that only pass to new folders don't count for a
//!   folder above).
//!
//! Checking from the top down is what makes the answer hold: once a folder passes, no other account can rename,
//! replace or remove what is in it, so the next folder down is the one the path reaches, and stays so through the
//! last step. A folder that turned into a link or a file after the path was resolved is refused. Windows relies on the
//! exclusive create and the checks of the file opened; the folder is used as given there.

use std::path::{Path, PathBuf};

use crate::error::BlockdiffError;

/// The real path of the folder the output `final_path` is written in, after checking it and every folder above it
/// (see the module docs). Every later step uses this path, so it never goes through a link another account could
/// change.
#[cfg(unix)]
pub(crate) fn checked_output_folder(final_path: &Path) -> Result<PathBuf, BlockdiffError> {
	let parent = crate::atomic_file::parent_dir_of(final_path);
	let folder = std::fs::canonicalize(parent).map_err(|err| {
		BlockdiffError::io(format!("Failed to find the folder '{}'", parent.display()), err)
	})?;
	check_from_root(&folder, final_path, &mut inspect_folder)?;
	Ok(folder)
}

#[cfg(not(unix))]
pub(crate) fn checked_output_folder(final_path: &Path) -> Result<PathBuf, BlockdiffError> {
	Ok(crate::atomic_file::parent_dir_of(final_path).to_path_buf())
}

/// What one folder on the way is, as `inspect` reads it: the facts the rule needs, or why it can't be judged.
#[cfg(unix)]
type Inspected = Result<FolderFacts, FolderProblem>;

/// Checks `folder` and every folder above it, from `/` down, reading each with `inspect` (`itself` is true for
/// `folder`). Stops at the first folder that fails, naming it.
#[cfg(unix)]
fn check_from_root(
	folder: &Path,
	output: &Path,
	inspect: &mut dyn FnMut(&Path, bool) -> Result<Inspected, BlockdiffError>,
) -> Result<(), BlockdiffError> {
	// SAFETY: `geteuid` has no preconditions.
	let me = unsafe { libc::geteuid() };
	let chain: Vec<&Path> = folder.ancestors().collect();
	for current in chain.into_iter().rev() {
		let problem = match inspect(current, current == folder)? {
			Ok(facts) => folder_problem(&facts, me),
			Err(problem) => Some(problem),
		};
		if let Some(problem) = problem {
			let (text, fix) = problem.describe(current);
			return Err(BlockdiffError::UnsafeOutputFolder {
				folder: current.to_path_buf(),
				output: output.to_path_buf(),
				problem: text,
				fix,
			});
		}
	}
	Ok(())
}

/// Reads one folder on the way: that it is a real folder on a trusted file system, then its owner, mode and ACL.
#[cfg(unix)]
fn inspect_folder(path: &Path, itself: bool) -> Result<Inspected, BlockdiffError> {
	use std::os::unix::fs::MetadataExt;

	let st = std::fs::symlink_metadata(path).map_err(|err| {
		BlockdiffError::io(format!("Failed to check the folder '{}'", path.display()), err)
	})?;
	if !st.file_type().is_dir() {
		return Ok(Err(FolderProblem::NotAFolder));
	}
	match foreign_file_system(path) {
		Ok(None) => {},
		Ok(Some(why)) => return Ok(Err(FolderProblem::ForeignFileSystem(why))),
		Err(err) => {
			return Ok(Err(FolderProblem::ForeignFileSystem(format!("can't be checked ({err})"))));
		},
	}
	#[cfg(target_os = "linux")]
	if let Some(problem) = overlay::problem(path, itself) {
		return Ok(Err(problem));
	}
	let acl = match read_acl(path, itself) {
		Ok(acl) => acl,
		Err(err) => return Ok(Err(FolderProblem::UnreadableAcl(err.to_string()))),
	};
	Ok(Ok(FolderFacts { mode: st.mode(), owner: st.uid(), group: st.gid(), acl }))
}

/// The Linux `statfs` type (`f_type`) of the file system holding `path`.
#[cfg(target_os = "linux")]
fn file_system_type(path: &Path) -> std::io::Result<u32> {
	use std::ffi::CString;
	use std::os::unix::ffi::OsStrExt;

	let c_path = CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
	// SAFETY: `statfs` is plain data, so all zeroes is a valid value for the call to fill in.
	let mut info: libc::statfs = unsafe { std::mem::zeroed() };
	// SAFETY: the path is NUL-terminated and `info` is a valid, writable `statfs` that outlives the call.
	if unsafe { libc::statfs(c_path.as_ptr(), &mut info) } != 0 {
		return Err(std::io::Error::last_os_error());
	}
	Ok(info.f_type as u32)
}

/// Why the permissions this machine shows can't tell who may change the folder at `path`, or `None` when they can.
#[cfg(target_os = "linux")]
fn foreign_file_system(path: &Path) -> std::io::Result<Option<String>> {
	let kind = file_system_type(path)?;
	Ok(linux_file_system_problem(kind).or_else(|| {
		// ZFS built with NFSv4 ACLs keeps access rules its permission bits don't describe.
		let nfs4 = kind == linux_fs::ZFS
			&& ["system.nfs4_acl", "system.nfs4_acl_xdr"]
				.iter()
				.any(|name| read_xattr(path, name).map_or(true, |value| value.is_some()));
		nfs4.then(|| {
			"has an NFSv4 access control list, which its permissions don't describe".to_string()
		})
	}))
}

/// Linux `statfs` types (`f_type`) whose access rules the permission bits and POSIX ACLs describe in full, checked
/// by this machine's kernel: the list the TypeScript state-folder check (`private-state.ts`) accepts.
#[cfg(target_os = "linux")]
mod linux_fs {
	pub const ZFS: u32 = 0x2fc1_2fc1;
	pub const LOCAL: [u32; 12] = [
		0x7371_7368, // SquashFS (read-only)
		0xe0f5_e1e2, // EROFS (read-only)
		0x9660,      // ISO 9660 (read-only)
		0xef53,      // ext2/3/4
		0x5846_5342, // XFS
		0x9123_683e, // btrfs
		0x0102_1994, // tmpfs
		0x8584_58f6, // ramfs
		0xf2f5_2010, // F2FS
		0xca45_1a4e, // bcachefs
		0x794c_7630, // overlayfs
		ZFS,
	];
	/// Names for the file systems a folder is most likely refused for, as `mount` shows them, with their article.
	pub const NAMES: [(u32, &str); 14] = [
		(0x6969, "an NFS"),
		(0xff53_4d42, "a CIFS"),
		(0xfe53_4d42, "an SMB"),
		(0x517b, "an SMB"),
		(0x6573_5546, "a FUSE"),
		(0x0102_1997, "a 9p"),
		(0x00c3_6400, "a Ceph"),
		(0x5346_414f, "an AFS"),
		(0x6b41_4653, "an AFS"),
		(0xf15f, "an eCryptfs"),
		(0x4d44, "a FAT"),
		(0x2011_bab0, "an exFAT"),
		(0x7366_746e, "an NTFS"),
		(0x0187, "an autofs"),
	];
}

/// Why a Linux file system of `statfs` type `kind` doesn't keep the permissions checked here, or `None` when it does.
#[cfg(target_os = "linux")]
fn linux_file_system_problem(kind: u32) -> Option<String> {
	if linux_fs::LOCAL.contains(&kind) {
		return None;
	}
	Some(match linux_fs::NAMES.iter().find(|(known, _)| *known == kind) {
		Some((_, name)) => {
			format!(
				"is on {name} file system, where the permissions Atomic can see don't decide who can change it"
			)
		},
		None => {
			format!("is on a file system Atomic doesn't know to be a local disk (type 0x{kind:x})")
		},
	})
}

/// Why the folder at `path` is on a file system whose permissions this Mac doesn't enforce, or `None`: it must be an
/// APFS or HFS+ volume marked local (`MNT_LOCAL`).
#[cfg(target_os = "macos")]
fn foreign_file_system(path: &Path) -> std::io::Result<Option<String>> {
	use std::ffi::{CStr, CString};
	use std::os::unix::ffi::OsStrExt;

	let c_path = CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
	// SAFETY: `statfs` is plain data, so all zeroes is a valid value for the call to fill in.
	let mut info: libc::statfs = unsafe { std::mem::zeroed() };
	// SAFETY: the path is NUL-terminated and `info` is a valid, writable `statfs` that outlives the call.
	if unsafe { libc::statfs(c_path.as_ptr(), &mut info) } != 0 {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: the kernel NUL-terminates `f_fstypename` within its 16 bytes.
	let name = unsafe { CStr::from_ptr(info.f_fstypename.as_ptr()) }.to_string_lossy().into_owned();
	Ok(macos_file_system_problem(
		&name,
		info.f_flags & (libc::MNT_LOCAL as u32) != 0,
		info.f_flags & (libc::MNT_IGNORE_OWNERSHIP as u32) != 0,
	))
}

/// Why a macOS volume of file system `name` doesn't keep the permissions checked here: it must be local, APFS or
/// HFS+, and not mounted to ignore ownership (Finder's "Ignore ownership on this volume", `MNT_IGNORE_OWNERSHIP`),
/// where every file reads as owned by whoever looks.
#[cfg(target_os = "macos")]
fn macos_file_system_problem(name: &str, local: bool, ignores_ownership: bool) -> Option<String> {
	if !local {
		return Some(format!("is on a file system that isn't a local disk ({name})"));
	}
	if name != "apfs" && name != "hfs" {
		return Some(format!(
			"is on a file system that doesn't keep the permissions Atomic checks ({name})"
		));
	}
	ignores_ownership.then(|| {
		"is on a volume that ignores ownership (\"Ignore ownership on this volume\" in Finder's Get Info), so who \
		 owns it means nothing"
			.to_string()
	})
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn foreign_file_system(_path: &Path) -> std::io::Result<Option<String>> {
	Ok(None)
}

/// Overlayfs layers, as the TypeScript state-folder check (`overlayLayerRefusal` in `private-state.ts`) checks them.
///
/// The owner and mode of a folder on overlayfs are only the merged view's: whoever can write one of the overlay's
/// layer folders can change it all the same. When `/proc/self/mountinfo` names the overlay's layers by absolute paths
/// visible here (on a host), the folder's counterpart in each layer, and every folder above that, must pass the rule
/// for a folder above, and the first counterpart that exists (the folder's own, or the nearest folder above a missing
/// one) must let no other account add entries, sticky or not. When the layers aren't visible here (in a container),
/// the merged view's permissions are what can be checked; whoever controls the container engine can still change the
/// folder, as the snapshot guide says. Overlays nested in layers are followed, at most 8 deep.
#[cfg(target_os = "linux")]
mod overlay {
	use std::path::{Path, PathBuf};

	use super::{FolderFacts, FolderProblem, folder_problem, foreign_file_system};

	pub const OVERLAYFS: u32 = 0x794c_7630;
	/// SquashFS, EROFS and ISO 9660: read-only, so nobody adds entries through the mount.
	const READ_ONLY: [u32; 3] = [0x7371_7368, 0xe0f5_e1e2, 0x9660];

	/// An overlay mount as `/proc/self/mountinfo` lists it.
	#[derive(Debug, Clone, PartialEq, Eq)]
	pub struct Mount {
		pub mount_point: PathBuf,
		pub root: PathBuf,
		pub layers: Vec<PathBuf>,
	}

	/// `text` with mountinfo's octal escapes (`\040` for a space) turned back into characters.
	fn unescape(text: &str) -> String {
		let bytes = text.as_bytes();
		let mut out = Vec::with_capacity(bytes.len());
		let mut index = 0;
		while index < bytes.len() {
			if bytes[index] == b'\\'
				&& index + 3 < bytes.len()
				&& bytes[index + 1..index + 4].iter().all(|digit| (b'0'..=b'7').contains(digit))
			{
				let value = bytes[index + 1..index + 4]
					.iter()
					.fold(0u32, |acc, digit| acc * 8 + u32::from(digit - b'0'));
				out.push(value as u8);
				index += 4;
			} else {
				out.push(bytes[index]);
				index += 1;
			}
		}
		String::from_utf8_lossy(&out).into_owned()
	}

	/// The overlay mounts in mountinfo `text`, with their lower, data-only and upper layer folders: the same reading
	/// as `overlayMounts` in `private-state.ts`.
	pub fn mounts(text: &str) -> Vec<Mount> {
		let mut found = Vec::new();
		for line in text.lines() {
			let Some(separator) = line.find(" - ") else {
				continue;
			};
			let fields: Vec<&str> = line[..separator].split(' ').collect();
			let mut after = line[separator + 3..].split(' ');
			let (kind, _source, options) = (after.next(), after.next(), after.next().unwrap_or(""));
			if kind != Some("overlay") || fields.len() < 5 {
				continue;
			}
			let mut layers = Vec::new();
			for option in options.split(',') {
				let (key, value) = option.split_once('=').unwrap_or((option, ""));
				match key {
					// Colons separate layers ("::" before data-only ones). A colon inside a folder's name shows as
					// "\134:" (an escaped "\:"), so split before unescaping, then turn "\:" back into ":".
					"lowerdir" => {
						let mut start = 0;
						for (at, _) in value.match_indices(':') {
							if value[..at].ends_with("\\134") {
								continue;
							}
							if at > start {
								layers.push(PathBuf::from(unescape(&value[start..at]).replace("\\:", ":")));
							}
							start = at + 1;
						}
						if start < value.len() {
							layers.push(PathBuf::from(unescape(&value[start..]).replace("\\:", ":")));
						}
					},
					"lowerdir+" | "datadir+" | "upperdir" => layers.push(PathBuf::from(unescape(value))),
					_ => {},
				}
			}
			found.push(Mount {
				mount_point: PathBuf::from(unescape(fields[4])),
				root: PathBuf::from(unescape(fields[3])),
				layers,
			});
		}
		found
	}

	/// Why the overlay layers behind the folder `real` (on overlayfs; `itself` for the output's folder) let another
	/// account change it, read from this process's mountinfo.
	pub fn problem(real: &Path, itself: bool) -> Option<FolderProblem> {
		match super::file_system_type(real) {
			Ok(OVERLAYFS) => {},
			Ok(_) => return None,
			Err(err) => return Some(FolderProblem::CantCheck(err.to_string())),
		}
		let text = match std::fs::read_to_string("/proc/self/mountinfo") {
			Ok(text) => text,
			Err(err) => return Some(FolderProblem::CantCheck(format!("its overlay layers: {err}"))),
		};
		let on_overlay =
			|path: &Path| super::file_system_type(path).is_ok_and(|kind| kind == OVERLAYFS);
		layer_problem(real, itself, &mounts(&text), &[], &on_overlay).map(
			|(layer_folder, problem)| FolderProblem::OverlayLayer {
				layer_folder,
				problem: Box::new(problem),
			},
		)
	}

	/// The layer folder behind `real` that fails, and how, given the overlay `mounts`. `checking` holds the overlays
	/// followed on the way to this one (each branch its own, as the TypeScript check's set), and `on_overlay` says
	/// whether a folder is on overlayfs.
	pub fn layer_problem(
		real: &Path,
		itself: bool,
		mounts: &[Mount],
		checking: &[PathBuf],
		on_overlay: &dyn Fn(&Path) -> bool,
	) -> Option<(PathBuf, FolderProblem)> {
		use std::os::unix::fs::MetadataExt;

		let mount = mounts
			.iter()
			.filter(|mount| real.starts_with(&mount.mount_point))
			.max_by_key(|mount| mount.mount_point.as_os_str().len())?;
		if checking.contains(&mount.mount_point) {
			return None;
		}
		if checking.len() >= 8 {
			return Some((
				real.to_path_buf(),
				FolderProblem::CantCheck("overlays nested too deep".to_string()),
			));
		}
		let mut nested = checking.to_vec();
		nested.push(mount.mount_point.clone());
		let inside = mount.root.join(real.strip_prefix(&mount.mount_point).ok()?);
		let inside = inside.strip_prefix("/").unwrap_or(&inside).to_path_buf();
		// SAFETY: `geteuid` has no preconditions.
		let me = unsafe { libc::geteuid() };
		for layer in &mount.layers {
			if !layer.is_absolute() {
				continue;
			}
			// The layer as its path leads here now, links followed. A path that leads nowhere here (a container's, or a
			// link to nothing) is not visible: the merged folder's own permissions are what can be checked.
			let resolved = match std::fs::canonicalize(layer) {
				Ok(resolved) if std::fs::metadata(&resolved).is_ok_and(|st| st.is_dir()) => resolved,
				Ok(_) => continue,
				Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
				Err(err) => return Some((layer.clone(), FolderProblem::CantCheck(err.to_string()))),
			};
			// Named through links: every folder and link the path passes on the way to the layer, as written, as resolved,
			// and through each link's target as the kernel follows it, must be stable too, so nobody else can point the
			// path elsewhere.
			if resolved != *layer {
				let on_the_way = match folders_on_the_way(layer) {
					Ok(folders) => folders,
					Err((folder, why)) => return Some((folder, FolderProblem::CantCheck(why))),
				};
				for (folder, st) in &on_the_way {
					if let Some(found) =
						above_problem(folder, st, me, mounts, &nested, on_overlay, false)
					{
						return Some(found);
					}
				}
			}
			let mut missing = false;
			let mut first = true;
			let mut counterpart = resolved.join(&inside);
			loop {
				match std::fs::symlink_metadata(&counterpart) {
					Err(err) if first && err.kind() == std::io::ErrorKind::NotFound => missing = true,
					Err(err) => return Some((counterpart, FolderProblem::CantCheck(err.to_string()))),
					Ok(st) => {
						// The first counterpart that exists: the folder's own (for the output's folder), or the nearest
						// folder above one missing from this layer. No other account may add entries to it, sticky or
						// not, and the same holds behind it when it is itself on an overlay.
						let strict = first && (missing || itself);
						if strict && !st.file_type().is_symlink() {
							let read_only = super::file_system_type(&counterpart)
								.is_ok_and(|kind| READ_ONLY.contains(&kind));
							let mode = st.mode() & 0o7777;
							if !read_only && mode & 0o022 != 0 {
								return Some((counterpart, FolderProblem::OthersCanAddEntries { mode }));
							}
						}
						first = false;
						if let Some(found) =
							above_problem(&counterpart, &st, me, mounts, &nested, on_overlay, strict)
						{
							return Some(found);
						}
					},
				}
				if !counterpart.pop() {
					break;
				}
			}
		}
		None
	}

	/// Why `folder` (its `lstat` `st`), on the way to or behind an overlay layer, fails the rule for a folder above:
	/// a file system this machine enforces, the owner and mode rule (only the owner for a link, whose mode means
	/// nothing), and the layers of an overlay it is itself on, checked as strictly as `folder` was (`strict`: no other
	/// account may add entries to their first counterpart either).
	fn above_problem(
		folder: &Path,
		st: &std::fs::Metadata,
		me: u32,
		mounts: &[Mount],
		checking: &[PathBuf],
		on_overlay: &dyn Fn(&Path) -> bool,
		strict: bool,
	) -> Option<(PathBuf, FolderProblem)> {
		use std::os::unix::fs::MetadataExt;

		let link = st.file_type().is_symlink();
		if !link {
			match foreign_file_system(folder) {
				Ok(None) => {},
				Ok(Some(why)) => {
					return Some((folder.to_path_buf(), FolderProblem::ForeignFileSystem(why)));
				},
				Err(err) => {
					return Some((folder.to_path_buf(), FolderProblem::CantCheck(err.to_string())));
				},
			}
		}
		let facts = FolderFacts {
			mode: if link { 0o40755 } else { st.mode() },
			owner: st.uid(),
			group: st.gid(),
			acl: Default::default(),
		};
		if let Some(problem) = folder_problem(&facts, me) {
			return Some((folder.to_path_buf(), problem));
		}
		if !link && on_overlay(folder) {
			return layer_problem(folder, strict, mounts, checking, on_overlay);
		}
		None
	}

	/// Every folder and link the kernel passes on the way to `start` (with its `lstat`): the folders on its path as
	/// written, on its real path, and, for each link among them, on the way its target leads, as written, following
	/// links again (at most 40). The same walk as the TypeScript `assertFoldersAboveKeepPath`. A link whose target goes
	/// back up with ".." after a folder, or resolves differently from how it is written, can't be followed safely, and
	/// neither can one that can't be read: the error names it.
	pub fn folders_on_the_way(
		start: &Path,
	) -> Result<Vec<(PathBuf, std::fs::Metadata)>, (PathBuf, String)> {
		use std::collections::BTreeMap;
		use std::path::Component;

		let mut folders: BTreeMap<PathBuf, std::fs::Metadata> = BTreeMap::new();
		let add_with_above = |from: &Path,
		                      folders: &mut BTreeMap<PathBuf, std::fs::Metadata>|
		 -> Result<(), (PathBuf, String)> {
			for folder in from.ancestors() {
				if folders.contains_key(folder) {
					continue;
				}
				let st = std::fs::symlink_metadata(folder)
					.map_err(|err| (folder.to_path_buf(), format!("it can't be looked at ({err})")))?;
				folders.insert(folder.to_path_buf(), st);
			}
			Ok(())
		};
		add_with_above(start, &mut folders)?;
		let real = std::fs::canonicalize(start)
			.map_err(|err| (start.to_path_buf(), format!("it can't be resolved ({err})")))?;
		add_with_above(&real, &mut folders)?;
		let mut followed: Vec<PathBuf> = Vec::new();
		let mut pending: Vec<PathBuf> = folders.keys().cloned().collect();
		while let Some(link) = pending.pop() {
			if !folders.get(&link).is_some_and(|st| st.file_type().is_symlink())
				|| followed.contains(&link)
			{
				continue;
			}
			followed.push(link.clone());
			if followed.len() > 40 {
				return Err((link, "too many links on the way (ELOOP)".to_string()));
			}
			let refuse = |why: String| (link.clone(), why);
			let written = std::fs::read_link(&link)
				.map_err(|err| refuse(format!("its link can't be read ({err})")))?;
			// The kernel takes ".." after a folder from wherever that folder leads now, so a folder that is (or
			// becomes) a link changes where the target goes without being a folder on the way. Only ".." at the start
			// of a relative target is taken as written: it climbs from the folder the link is really in.
			let parts: Vec<Component> =
				written.components().filter(|part| !matches!(part, Component::CurDir)).collect();
			let first_name = parts.iter().position(|part| matches!(part, Component::Normal(_)));
			let after_name_goes_up = match first_name {
				Some(index) => parts[index..].iter().any(|part| matches!(part, Component::ParentDir)),
				None => false,
			};
			if written.is_absolute() && parts.iter().any(|part| matches!(part, Component::ParentDir))
				|| (!written.is_absolute() && after_name_goes_up)
			{
				return Err(refuse(format!(
					"a link whose target goes back up with \"..\" after a folder: {}",
					written.display()
				)));
			}
			// A relative target is read from the folder the link is really in.
			let parent = link.parent().unwrap_or(Path::new("/"));
			let mut target = if written.is_absolute() {
				PathBuf::from("/")
			} else {
				std::fs::canonicalize(parent)
					.map_err(|err| refuse(format!("its folder can't be resolved ({err})")))?
			};
			for part in &parts {
				match part {
					Component::ParentDir => {
						target.pop();
					},
					Component::Normal(name) => target.push(name),
					Component::RootDir | Component::Prefix(_) | Component::CurDir => {},
				}
			}
			let resolved_link = std::fs::canonicalize(&link)
				.map_err(|err| refuse(format!("its link can't be resolved ({err})")))?;
			if std::fs::canonicalize(&target).ok().as_deref() != Some(resolved_link.as_path()) {
				return Err(refuse(
					"a link whose target resolves differently from how it is written".to_string(),
				));
			}
			let before: Vec<PathBuf> = folders.keys().cloned().collect();
			add_with_above(&target, &mut folders)?;
			pending.extend(folders.keys().filter(|folder| !before.contains(folder)).cloned());
		}
		Ok(folders.into_iter().collect())
	}
}

/// What decides whether another account can change a folder.
#[cfg(unix)]
#[derive(Debug, Clone)]
pub(crate) struct FolderFacts {
	pub mode: u32,
	pub owner: u32,
	pub group: u32,
	pub acl: Acl,
}

/// The access control entries of a folder that matter here.
#[cfg(unix)]
#[derive(Debug, Clone, Default)]
pub(crate) struct Acl {
	/// Linux: whether the owning group can write (the access ACL's group entry under its mask), when the folder has an
	/// access ACL; the permission bits then show the mask, not the group's rights.
	pub group_can_write: Option<bool>,
	/// Entries that let an account other than the owner change the folder.
	pub grants: Vec<AclGrant>,
}

/// One access control entry letting `who` change the folder.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AclGrant {
	pub who: AclAccount,
	/// The rights it gives, as the platform names them (for example "write" or "add_file,delete_child").
	pub rights: String,
	/// The command that removes it, without the folder.
	pub remove: String,
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AclAccount {
	User(u32),
	Group(u32),
	/// An account macOS can't name (an unknown UUID).
	#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
	Unknown,
}

/// Why another account could change a folder, or why that can't be told.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FolderProblem {
	NotAFolder,
	/// A folder that can't be looked at (`lstat` failed), such as an overlay layer folder.
	#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
	CantCheck(String),
	/// Other accounts, or the other members of its group, can add entries to it, sticky or not: a folder of an overlay's
	/// layer, where a name added behind the merged folder shows in it.
	#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
	OthersCanAddEntries {
		mode: u32,
	},
	/// The folder of an overlay's layer behind this one fails the rule: whoever can change it can change this folder.
	#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
	OverlayLayer {
		layer_folder: PathBuf,
		problem: Box<FolderProblem>,
	},
	ForeignFileSystem(String),
	UnreadableAcl(String),
	OwnedByAnother {
		owner: u32,
	},
	OthersCanWrite {
		mode: u32,
	},
	GroupCanWrite {
		mode: u32,
		group: u32,
	},
	AclGrant(AclGrant),
}

/// The first reason another account could change a folder with `facts`, for the account `me`.
#[cfg(unix)]
pub(crate) fn folder_problem(facts: &FolderFacts, me: u32) -> Option<FolderProblem> {
	let mode = facts.mode & 0o7777;
	let sticky = mode & 0o1000 != 0;
	if facts.owner != me && facts.owner != 0 {
		return Some(FolderProblem::OwnedByAnother { owner: facts.owner });
	}
	if !sticky {
		if mode & 0o002 != 0 {
			return Some(FolderProblem::OthersCanWrite { mode });
		}
		let group_can_write = facts.acl.group_can_write.unwrap_or(mode & 0o020 != 0);
		if group_can_write {
			return Some(FolderProblem::GroupCanWrite { mode, group: facts.group });
		}
	}
	facts
		.acl
		.grants
		.iter()
		.find(|grant| match grant.who {
			AclAccount::User(uid) => uid != me && uid != 0,
			AclAccount::Group(_) | AclAccount::Unknown => true,
		})
		.cloned()
		.map(FolderProblem::AclGrant)
}

#[cfg(unix)]
impl FolderProblem {
	/// What is wrong with `folder`, and the sentence that says how to fix it.
	pub(crate) fn describe(&self, folder: &Path) -> (String, String) {
		let quoted = crate::error::shell_word(&folder.to_string_lossy());
		let fix_with = |command: String| format!("Fix it with: {command}, or choose another folder");
		match self {
			Self::CantCheck(err) => {
				(format!("can't be checked ({err})"), "Choose another folder".to_string())
			},
			Self::OthersCanAddEntries { mode } => (
				format!(
					"lets other accounts or the other members of its group add entries (mode {mode:04o})"
				),
				fix_with(format!("chmod go-w {quoted}")),
			),
			Self::OverlayLayer { layer_folder, problem } => {
				let (text, fix) = problem.describe(layer_folder);
				(
					format!(
						"is on an overlay whose layer folder '{}' behind it {text}",
						layer_folder.display()
					),
					fix,
				)
			},
			Self::NotAFolder => (
				"is not a folder (a link or another kind of file is at its path now)".to_string(),
				"Run the command again, or choose another folder".to_string(),
			),
			Self::ForeignFileSystem(why) => {
				(why.clone(), "Choose a folder on a local disk instead".to_string())
			},
			Self::UnreadableAcl(err) => (
				format!("has an access control list Atomic couldn't read ({err})"),
				"Choose another folder".to_string(),
			),
			Self::OwnedByAnother { owner } => (
				format!(
					"is owned by another account (uid {owner}), which can rename or replace anything in it"
				),
				"Choose a folder you own instead, in folders that you or root own all the way up"
					.to_string(),
			),
			Self::OthersCanWrite { mode } => (
				format!("can be changed by other accounts (mode {mode:04o}) and isn't sticky"),
				fix_with(format!("chmod o-w {quoted} (or chmod +t {quoted} to keep it shared)")),
			),
			Self::GroupCanWrite { mode, group } => (
				format!(
					"is group-writable and not sticky (mode {mode:04o}, group {group}; a shell with umask 002, the Ubuntu \
					 default, creates folders like this)"
				),
				fix_with(format!("chmod g-w {quoted}")),
			),
			Self::AclGrant(grant) => {
				let who = match grant.who {
					AclAccount::User(uid) => format!("user {uid}"),
					AclAccount::Group(gid) => format!("group {gid}"),
					AclAccount::Unknown => "an account this Mac can't name".to_string(),
				};
				(
					format!("has an access control entry giving {who} {}", grant.rights),
					fix_with(format!("{} {quoted}", grant.remove)),
				)
			},
		}
	}
}

/// Linux ACL tags (`<linux/posix_acl.h>`) and the write bit.
#[cfg(target_os = "linux")]
mod posix_acl {
	pub const USER: u16 = 0x02;
	pub const GROUP_OBJ: u16 = 0x04;
	pub const GROUP: u16 = 0x08;
	pub const MASK: u16 = 0x10;
	pub const WRITE: u16 = 0x02;
	pub const VERSION: u32 = 2;
}

/// The grants in one Linux ACL in its extended-attribute form (`system.posix_acl_access` or `..._default`): a
/// little-endian version 2 header, then 8-byte entries of tag, permissions and ID. Returns whether the owning group can
/// write, and the named entries that can write, under the ACL's mask. `default` names the default ACL in the fix.
#[cfg(target_os = "linux")]
pub(crate) fn parse_posix_acl(
	bytes: &[u8],
	default: bool,
) -> Result<(bool, Vec<AclGrant>), String> {
	use posix_acl::*;

	let (header, body) = bytes.split_at_checked(4).ok_or("too short")?;
	if u32::from_le_bytes(header.try_into().unwrap()) != VERSION || body.len() % 8 != 0 {
		return Err("not a version 2 access control list".to_string());
	}
	let entries: Vec<(u16, u16, u32)> = body
		.as_chunks::<8>()
		.0
		.iter()
		.map(|entry| {
			(
				u16::from_le_bytes([entry[0], entry[1]]),
				u16::from_le_bytes([entry[2], entry[3]]),
				u32::from_le_bytes([entry[4], entry[5], entry[6], entry[7]]),
			)
		})
		.collect();
	let mask = entries.iter().find(|(tag, ..)| *tag == MASK).map_or(0o7, |(_, perm, _)| *perm);
	let can_write = |perm: u16| perm & mask & WRITE != 0;
	let group_can_write = entries.iter().any(|(tag, perm, _)| *tag == GROUP_OBJ && can_write(*perm));
	let flag = if default { "-d " } else { "" };
	let grants = entries
		.iter()
		.filter(|(tag, perm, _)| (*tag == USER || *tag == GROUP) && can_write(*perm))
		.map(|(tag, _, id)| {
			let (who, kind) =
				if *tag == USER { (AclAccount::User(*id), "u") } else { (AclAccount::Group(*id), "g") };
			AclGrant {
				who,
				rights: format!("write{}", if default { " (for new entries)" } else { "" }),
				remove: format!("setfacl {flag}-x {kind}:{id}"),
			}
		})
		.collect();
	Ok((group_can_write, grants))
}

#[cfg(target_os = "linux")]
fn read_acl(folder: &Path, itself: bool) -> Result<Acl, std::io::Error> {
	let mut acl = Acl::default();
	let names: &[(&str, bool)] = if itself {
		&[("system.posix_acl_access", false), ("system.posix_acl_default", true)]
	} else {
		&[("system.posix_acl_access", false)]
	};
	for (name, default) in names {
		let Some(bytes) = read_xattr(folder, name)? else {
			continue;
		};
		let (group_can_write, grants) = parse_posix_acl(&bytes, *default)
			.map_err(|reason| std::io::Error::new(std::io::ErrorKind::InvalidData, reason))?;
		if !default {
			acl.group_can_write = Some(group_can_write);
		}
		acl.grants.extend(grants);
	}
	Ok(acl)
}

/// The value of the extended attribute `name` of `path` (not following a link), or `None` when it has none or its file
/// system keeps none.
#[cfg(target_os = "linux")]
fn read_xattr(path: &Path, name: &str) -> Result<Option<Vec<u8>>, std::io::Error> {
	use std::ffi::CString;
	use std::os::unix::ffi::OsStrExt;

	let c_path = CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
	let c_name = CString::new(name).map_err(std::io::Error::other)?;
	let mut buf = vec![0u8; 4096];
	loop {
		// SAFETY: both strings are NUL-terminated and `buf` holds `buf.len()` writable bytes.
		let len = unsafe {
			libc::lgetxattr(c_path.as_ptr(), c_name.as_ptr(), buf.as_mut_ptr().cast(), buf.len())
		};
		if len >= 0 {
			buf.truncate(len as usize);
			return Ok(Some(buf));
		}
		let err = std::io::Error::last_os_error();
		match err.raw_os_error() {
			Some(libc::ENODATA | libc::ENOTSUP) => return Ok(None),
			Some(libc::ERANGE) if buf.len() < 1 << 20 => buf.resize(buf.len() * 4, 0),
			_ => return Err(err),
		}
	}
}

/// macOS `<sys/acl.h>` and `<membership.h>`.
#[cfg(target_os = "macos")]
mod macos_acl {
	use std::ffi::{c_char, c_int, c_void};

	pub type AclT = *mut c_void;
	pub type AclEntryT = *mut c_void;
	pub type AclFlagsetT = *mut c_void;

	pub const ACL_TYPE_EXTENDED: c_int = 0x0000_0100;
	pub const ACL_FIRST_ENTRY: c_int = 0;
	pub const ACL_NEXT_ENTRY: c_int = -1;
	pub const ACL_EXTENDED_ALLOW: c_int = 1;
	pub const ACL_ENTRY_ONLY_INHERIT: c_int = 1 << 8;
	pub const ID_TYPE_UID: c_int = 0;
	pub const ID_TYPE_GID: c_int = 1;

	/// Rights that let an account add, remove or rename entries in a folder, rename the folder, or take it over, with
	/// the names `ls -le` and `chmod +a` use.
	pub const CHANGE_RIGHTS: [(u64, &str); 6] = [
		(1 << 2, "add_file"),
		(1 << 5, "add_subdirectory"),
		(1 << 4, "delete"),
		(1 << 6, "delete_child"),
		(1 << 12, "writesecurity"),
		(1 << 13, "chown"),
	];

	unsafe extern "C" {
		pub fn acl_get_link_np(path: *const c_char, kind: c_int) -> AclT;
		pub fn acl_get_entry(acl: AclT, entry_id: c_int, entry: *mut AclEntryT) -> c_int;
		pub fn acl_get_tag_type(entry: AclEntryT, tag: *mut c_int) -> c_int;
		pub fn acl_get_permset_mask_np(entry: AclEntryT, mask: *mut u64) -> c_int;
		pub fn acl_get_flagset_np(object: *mut c_void, flagset: *mut AclFlagsetT) -> c_int;
		pub fn acl_get_flag_np(flagset: AclFlagsetT, flag: c_int) -> c_int;
		pub fn acl_get_qualifier(entry: AclEntryT) -> *mut c_void;
		pub fn acl_free(object: *mut c_void) -> c_int;
		pub fn acl_init(count: c_int) -> AclT;
		pub fn acl_set_fd_np(fd: c_int, acl: AclT, kind: c_int) -> c_int;
		pub fn acl_get_fd_np(fd: c_int, kind: c_int) -> AclT;
		pub fn mbr_uuid_to_id(uuid: *const u8, id: *mut libc::id_t, id_type: *mut c_int) -> c_int;
	}
}

#[cfg(target_os = "macos")]
fn read_acl(folder: &Path, itself: bool) -> Result<Acl, std::io::Error> {
	use std::ffi::CString;
	use std::os::unix::ffi::OsStrExt;

	use macos_acl::*;

	let c_path = CString::new(folder.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
	// SAFETY: `c_path` is NUL-terminated.
	let acl = unsafe { acl_get_link_np(c_path.as_ptr(), ACL_TYPE_EXTENDED) };
	if acl.is_null() {
		let err = std::io::Error::last_os_error();
		return match err.raw_os_error() {
			Some(libc::ENOENT | libc::ENOTSUP) => Ok(Acl::default()),
			_ => Err(err),
		};
	}
	let mut grants = Vec::new();
	let mut result = Ok(());
	let mut entry_id = ACL_FIRST_ENTRY;
	for index in 0.. {
		let mut entry: AclEntryT = std::ptr::null_mut();
		// SAFETY: `acl` is a live ACL and `entry` receives a pointer into it.
		if unsafe { acl_get_entry(acl, entry_id, &mut entry) } != 0 {
			break;
		}
		entry_id = ACL_NEXT_ENTRY;
		let mut tag = 0;
		let mut mask = 0u64;
		let mut flags: AclFlagsetT = std::ptr::null_mut();
		// SAFETY: `entry` is an entry of `acl`; the out-pointers are valid.
		let read = unsafe {
			acl_get_tag_type(entry, &mut tag) == 0
				&& acl_get_permset_mask_np(entry, &mut mask) == 0
				&& acl_get_flagset_np(entry, &mut flags) == 0
		};
		if !read {
			result = Err(std::io::Error::last_os_error());
			break;
		}
		// SAFETY: `flags` was set by `acl_get_flagset_np`.
		let only_inherit = unsafe { acl_get_flag_np(flags, ACL_ENTRY_ONLY_INHERIT) } == 1;
		if tag != ACL_EXTENDED_ALLOW || (!itself && only_inherit) {
			continue;
		}
		let rights: Vec<&str> =
			CHANGE_RIGHTS.iter().filter(|(bit, _)| mask & bit != 0).map(|(_, name)| *name).collect();
		if rights.is_empty() {
			continue;
		}
		// SAFETY: `entry` is an entry of `acl`; the qualifier is a 16-byte UUID freed with `acl_free`.
		let who = unsafe {
			let qualifier = acl_get_qualifier(entry);
			if qualifier.is_null() {
				AclAccount::Unknown
			} else {
				let mut id: libc::id_t = 0;
				let mut id_type = 0;
				let mapped = mbr_uuid_to_id(qualifier.cast(), &mut id, &mut id_type);
				acl_free(qualifier);
				match (mapped, id_type) {
					(0, ID_TYPE_UID) => AclAccount::User(id),
					(0, ID_TYPE_GID) => AclAccount::Group(id),
					_ => AclAccount::Unknown,
				}
			}
		};
		grants.push(AclGrant { who, rights: rights.join(","), remove: format!("chmod -a# {index}") });
	}
	// SAFETY: `acl` came from `acl_get_link_np`.
	unsafe { acl_free(acl) };
	result.map(|()| Acl { group_can_write: None, grants })
}

/// Opens the folder at `path` without following a link, checks it is the folder `expect` names (device and inode)
/// when given, and makes it private through that descriptor (see [`make_private`]). A folder put at the name in its
/// place is refused, not changed. The folder must be one this account can read (its mode set to 0700 first).
#[cfg(unix)]
pub fn make_folder_private(path: &Path, expect: Option<(u64, u64)>) -> std::io::Result<()> {
	use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

	let folder = std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
		.open(path)?;
	let st = folder.metadata()?;
	if !st.is_dir() || expect.is_some_and(|(dev, ino)| (st.dev(), st.ino()) != (dev, ino)) {
		return Err(std::io::Error::other("it is not the folder that was just made"));
	}
	make_private(&folder)
}

/// Makes the folder open as `folder`, one this process just made, private through that descriptor: removes every
/// access control entry (see [`clear_access_list_of`]), then sets mode 0700, and checks it is a folder this account
/// owns with exactly that mode. The mode is set after the entries go, so a mode another account changed through an
/// entry the folder took from its parent (macOS `writesecurity`) doesn't last.
#[cfg(unix)]
pub fn make_private(folder: &std::fs::File) -> std::io::Result<()> {
	use std::os::fd::AsRawFd;
	use std::os::unix::fs::MetadataExt;

	clear_access_list_of(folder)?;
	// SAFETY: `folder` is open; the mode is a permission mask.
	if unsafe { libc::fchmod(folder.as_raw_fd(), 0o700) } != 0 {
		return Err(std::io::Error::last_os_error());
	}
	let st = folder.metadata()?;
	// SAFETY: `geteuid` has no preconditions.
	let me = unsafe { libc::geteuid() };
	if !st.is_dir() || st.uid() != me || st.mode() & 0o7777 != 0o700 {
		return Err(std::io::Error::other("it is not a private folder of this account"));
	}
	Ok(())
}

/// Removes every access control entry of the folder open as `folder`, one this process just made, and checks through
/// the same descriptor that none is left, so only its mode decides who can reach what is inside it. A new folder takes
/// entries from the folder it is made in (a Linux default ACL, macOS inheritable entries), and one that only lets
/// another account search it is enough to open a file inside whose mode allows it, whatever the folder's own mode.
#[cfg(target_os = "linux")]
pub fn clear_access_list_of(folder: &std::fs::File) -> std::io::Result<()> {
	use std::os::fd::AsRawFd;

	let fd = folder.as_raw_fd();
	for name in [c"system.posix_acl_access", c"system.posix_acl_default"] {
		// SAFETY: `fd` is open and `name` is NUL-terminated.
		if unsafe { libc::fremovexattr(fd, name.as_ptr()) } != 0 {
			let err = std::io::Error::last_os_error();
			if !matches!(err.raw_os_error(), Some(libc::ENODATA | libc::ENOTSUP)) {
				return Err(err);
			}
		}
		// SAFETY: as above; a null buffer of size 0 asks only for the size.
		if unsafe { libc::fgetxattr(fd, name.as_ptr(), std::ptr::null_mut(), 0) } >= 0 {
			return Err(std::io::Error::other(format!(
				"its access control list ({}) is still there",
				name.to_string_lossy()
			)));
		}
		// Only "no such attribute" (or none kept here) shows it is gone; any other failure leaves it unknown.
		let err = std::io::Error::last_os_error();
		if !matches!(err.raw_os_error(), Some(libc::ENODATA | libc::ENOTSUP)) {
			return Err(err);
		}
	}
	Ok(())
}

/// Removes every access control entry of the folder open as `folder`, one this process just made, and checks through
/// the same descriptor that none is left, so only its mode decides who can reach what is inside it. A new folder takes
/// entries from the folder it is made in (a Linux default ACL, macOS inheritable entries), and one that only lets
/// another account search it is enough to open a file inside whose mode allows it, whatever the folder's own mode.
#[cfg(target_os = "macos")]
pub fn clear_access_list_of(folder: &std::fs::File) -> std::io::Result<()> {
	use std::os::fd::AsRawFd;

	use macos_acl::*;

	let fd = folder.as_raw_fd();
	// SAFETY: `acl_init` has no preconditions; the empty list is freed below.
	let empty = unsafe { acl_init(0) };
	if empty.is_null() {
		return Err(std::io::Error::last_os_error());
	}
	// SAFETY: `fd` is open and `empty` is a live ACL.
	let set = unsafe { acl_set_fd_np(fd, empty, ACL_TYPE_EXTENDED) };
	let set_error = (set != 0).then(std::io::Error::last_os_error);
	// SAFETY: `empty` came from `acl_init`.
	unsafe { acl_free(empty) };
	if let Some(err) = set_error
		&& err.raw_os_error() != Some(libc::ENOTSUP)
	{
		return Err(err);
	}
	// SAFETY: `fd` is open.
	let acl = unsafe { acl_get_fd_np(fd, ACL_TYPE_EXTENDED) };
	let left = acl_entries(acl)?;
	if left != 0 {
		return Err(std::io::Error::other(format!("{left} access control entries are still there")));
	}
	Ok(())
}

/// How many entries the extended ACL of `path` (not following a link) holds.
#[cfg(all(test, target_os = "macos"))]
pub(crate) fn acl_entry_count(path: &Path) -> std::io::Result<usize> {
	use std::ffi::CString;
	use std::os::unix::ffi::OsStrExt;

	use macos_acl::*;

	let c_path = CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
	// SAFETY: `c_path` is NUL-terminated.
	acl_entries(unsafe { acl_get_link_np(c_path.as_ptr(), ACL_TYPE_EXTENDED) })
}

/// How many entries `acl` (as an `acl_get_*` call returned it, null when it failed) holds; frees it.
#[cfg(target_os = "macos")]
fn acl_entries(acl: macos_acl::AclT) -> std::io::Result<usize> {
	use macos_acl::*;

	if acl.is_null() {
		let err = std::io::Error::last_os_error();
		return match err.raw_os_error() {
			Some(libc::ENOENT | libc::ENOTSUP) => Ok(0),
			_ => Err(err),
		};
	}
	let mut count = 0;
	let mut entry_id = ACL_FIRST_ENTRY;
	loop {
		let mut entry: AclEntryT = std::ptr::null_mut();
		// SAFETY: `acl` is a live ACL and `entry` receives a pointer into it.
		if unsafe { acl_get_entry(acl, entry_id, &mut entry) } != 0 {
			break;
		}
		entry_id = ACL_NEXT_ENTRY;
		count += 1;
	}
	// SAFETY: `acl` came from an `acl_get_*` call.
	unsafe { acl_free(acl) };
	Ok(count)
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
pub fn clear_access_list_of(_folder: &std::fs::File) -> std::io::Result<()> {
	Ok(())
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn read_acl(_folder: &Path, _itself: bool) -> Result<Acl, std::io::Error> {
	Ok(Acl::default())
}

#[cfg(all(test, unix))]
mod tests {
	use super::*;

	const ME: u32 = 1000;

	fn facts(mode: u32, owner: u32) -> FolderFacts {
		FolderFacts { mode, owner, group: ME, acl: Acl::default() }
	}

	fn problem(facts: &FolderFacts) -> Option<FolderProblem> {
		folder_problem(facts, ME)
	}

	#[test]
	fn the_permission_rule_matches_the_shared_cases() {
		let cases = include_str!("../../../test/fixtures/folder-permission-vectors.txt");
		let mut checked = 0;
		for line in cases.lines().filter(|line| !line.starts_with('#') && !line.trim().is_empty()) {
			let [name, mode, owner, expect] = line.split_whitespace().collect::<Vec<_>>()[..] else {
				panic!("malformed case: {line}");
			};
			let owner = match owner {
				"me" => ME,
				"root" => 0,
				"other" => ME + 1,
				_ => panic!("{name}: owner {owner}"),
			};
			let found = match problem(&facts(0o40000 | u32::from_str_radix(mode, 8).unwrap(), owner)) {
				None => "ok",
				Some(FolderProblem::OwnedByAnother { .. }) => "owned-by-another",
				Some(FolderProblem::OthersCanWrite { .. }) => "others-can-write",
				Some(FolderProblem::GroupCanWrite { .. }) => "group-can-write",
				Some(other) => panic!("{name}: {other:?}"),
			};
			assert_eq!(found, expect, "{name}");
			checked += 1;
		}
		assert!(checked >= 12, "only {checked} cases");
	}

	#[test]
	fn a_group_writable_folder_names_the_fix_and_why_it_exists() {
		let (text, fix) =
			FolderProblem::GroupCanWrite { mode: 0o775, group: ME }.describe(Path::new("/srv/vms"));
		assert_eq!(
			text,
			"is group-writable and not sticky (mode 0775, group 1000; a shell with umask 002, the Ubuntu default, \
			 creates folders like this)"
		);
		assert_eq!(fix, "Fix it with: chmod g-w /srv/vms, or choose another folder");
	}

	#[test]
	fn an_access_control_entry_letting_another_account_change_the_folder_is_refused() {
		let grant =
			|who| AclGrant { who, rights: "write".into(), remove: "setfacl -x u:1001".into() };
		let with = |grants: Vec<AclGrant>| FolderFacts {
			acl: Acl { group_can_write: Some(false), grants },
			..facts(0o40775, ME)
		};
		let other = grant(AclAccount::User(1001));
		assert_eq!(problem(&with(vec![other.clone()])), Some(FolderProblem::AclGrant(other)));
		assert_eq!(
			problem(&with(vec![grant(AclAccount::User(ME)), grant(AclAccount::User(0))])),
			None
		);
		let group = grant(AclAccount::Group(ME));
		assert_eq!(problem(&with(vec![group.clone()])), Some(FolderProblem::AclGrant(group)));
		let unknown = grant(AclAccount::Unknown);
		assert_eq!(problem(&with(vec![unknown.clone()])), Some(FolderProblem::AclGrant(unknown)));
		// With an access ACL, the group bits show its mask: the owning group's own entry decides.
		assert_eq!(problem(&with(vec![])), None);
		let (described, fix) = FolderProblem::AclGrant(AclGrant {
			who: AclAccount::User(65534),
			rights: "write".to_string(),
			remove: "setfacl -x u:65534".to_string(),
		})
		.describe(Path::new("/tmp/out"));
		assert_eq!(described, "has an access control entry giving user 65534 write");
		assert_eq!(fix, "Fix it with: setfacl -x u:65534 /tmp/out, or choose another folder");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_linux_acl_grants_write_only_under_its_mask() {
		use posix_acl::*;
		let acl = |entries: &[(u16, u16, u32)]| {
			let mut bytes = VERSION.to_le_bytes().to_vec();
			for (tag, perm, id) in entries {
				bytes.extend_from_slice(&tag.to_le_bytes());
				bytes.extend_from_slice(&perm.to_le_bytes());
				bytes.extend_from_slice(&id.to_le_bytes());
			}
			bytes
		};
		const USER_OBJ: u16 = 0x01;
		const OTHER: u16 = 0x20;
		let base = [(USER_OBJ, 7, u32::MAX), (GROUP_OBJ, 5, u32::MAX), (OTHER, 5, u32::MAX)];
		let mut writable = base.to_vec();
		writable.extend([(USER, 7, 1001), (GROUP, 6, 1002), (MASK, 7, u32::MAX)]);
		let (group_can_write, grants) = parse_posix_acl(&acl(&writable), false).unwrap();
		assert!(!group_can_write);
		assert_eq!(
			grants.iter().map(|grant| (grant.who, grant.remove.as_str())).collect::<Vec<_>>(),
			vec![
				(AclAccount::User(1001), "setfacl -x u:1001"),
				(AclAccount::Group(1002), "setfacl -x g:1002")
			]
		);
		let mut masked = base.to_vec();
		masked.extend([(USER, 7, 1001), (MASK, 5, u32::MAX)]);
		assert_eq!(parse_posix_acl(&acl(&masked), false).unwrap(), (false, vec![]));
		let (_, default) = parse_posix_acl(&acl(&writable), true).unwrap();
		assert_eq!(default[0].remove, "setfacl -d -x u:1001");
		assert!(parse_posix_acl(&[1, 0, 0, 0], false).is_err());
		assert!(parse_posix_acl(&[2, 0, 0, 0, 1], false).is_err());
	}

	/// A fresh folder for one test under the system's temporary folder, removed when dropped.
	#[cfg(unix)]
	struct Scratch(PathBuf);

	#[cfg(unix)]
	impl Scratch {
		fn new(name: &str) -> Self {
			use std::os::unix::fs::PermissionsExt;
			let path = std::env::temp_dir()
				.join(format!("atomic-output-folder-{name}-{}", std::process::id()));
			let _ = std::fs::remove_dir_all(&path);
			std::fs::create_dir(&path).unwrap();
			std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
			Self(path)
		}

		/// Makes `name` (and any folder on the way, with mode 0700) inside the scratch folder, with `mode`.
		fn folder(&self, name: &str, mode: u32) -> PathBuf {
			use std::os::unix::fs::PermissionsExt;
			let mut path = self.0.clone();
			for part in Path::new(name).components() {
				path.push(part);
				if !path.exists() {
					std::fs::create_dir(&path).unwrap();
					std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
				}
			}
			std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
			path
		}
	}

	#[cfg(unix)]
	impl Drop for Scratch {
		fn drop(&mut self) {
			let _ = std::process::Command::new("chmod").arg("-R").arg("u+rwx").arg(&self.0).status();
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	#[cfg(unix)]
	fn refusal(output: &Path) -> Option<(PathBuf, String)> {
		match checked_output_folder(output) {
			Ok(_) => None,
			Err(BlockdiffError::UnsafeOutputFolder { folder, problem, .. }) => Some((folder, problem)),
			Err(other) => panic!("{}: {other}", output.display()),
		}
	}

	#[cfg(unix)]
	#[test]
	fn tmp_home_and_a_project_folder_are_accepted() {
		let home = std::env::var_os("HOME").map(PathBuf::from).expect("HOME");
		let scratch = Scratch::new("project");
		let project = scratch.folder("project/src", 0o755);
		for folder in [PathBuf::from("/tmp"), home, project] {
			assert_eq!(refusal(&folder.join("out.img")), None, "{}", folder.display());
			let temp =
				crate::atomic_file::TempOutput::create_named_next_to(&folder.join("out.img"), "probe")
					.unwrap_or_else(|err| panic!("{}: {err}", folder.display()));
			drop(temp);
		}
	}

	#[cfg(unix)]
	#[test]
	fn a_folder_others_can_write_above_the_output_is_refused_by_name() {
		let scratch = Scratch::new("above");
		let shared = scratch.folder("shared", 0o777);
		let own = scratch.folder("shared/own", 0o755);
		let (folder, problem) = refusal(&own.join("out.img")).expect("refused");
		assert_eq!(folder, std::fs::canonicalize(&shared).unwrap());
		assert!(
			problem.contains("can be changed by other accounts (mode 0777) and isn't sticky"),
			"expected world-writable non-sticky refusal message"
		);
		let message =
			crate::atomic_file::TempOutput::create_named_next_to(&own.join("out.img"), "apply")
				.err()
				.expect("refused")
				.to_string();
		assert!(
			message.contains(&format!("Fix it with: chmod o-w {}", folder.display())),
			"expected chmod o-w fix guidance"
		);
		assert_eq!(std::fs::read_dir(&own).unwrap().count(), 0);
		// Through a link, the folder's real path is checked.
		let link = scratch.0.join("link");
		std::os::unix::fs::symlink(&own, &link).unwrap();
		assert_eq!(refusal(&link.join("out.img")).map(|(folder, _)| folder), Some(folder));
	}

	#[cfg(unix)]
	#[test]
	fn a_group_writable_folder_is_refused_unless_it_is_sticky() {
		let scratch = Scratch::new("group");
		let folder = scratch.folder("project", 0o775);
		let (at, problem) = refusal(&folder.join("out.img")).expect("refused");
		assert_eq!(at, std::fs::canonicalize(&folder).unwrap());
		assert!(
			problem.starts_with("is group-writable and not sticky"),
			"expected group-writable non-sticky refusal message"
		);
		let sticky = scratch.folder("sticky", 0o1775);
		assert_eq!(refusal(&sticky.join("out.img")), None);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_linux_acl_entry_letting_another_user_write_is_refused() {
		use std::ffi::CString;
		use std::os::unix::ffi::OsStrExt;

		use posix_acl::*;
		let scratch = Scratch::new("acl");
		let folder = scratch.folder("shared-by-acl", 0o700);
		let mut acl = VERSION.to_le_bytes().to_vec();
		for (tag, perm, id) in [
			(0x01u16, 7u16, u32::MAX),
			(USER, 7, 65534),
			(GROUP_OBJ, 0, u32::MAX),
			(MASK, 7, u32::MAX),
			(0x20, 0, u32::MAX),
		] {
			acl.extend_from_slice(&tag.to_le_bytes());
			acl.extend_from_slice(&perm.to_le_bytes());
			acl.extend_from_slice(&id.to_le_bytes());
		}
		let c_path = CString::new(folder.as_os_str().as_bytes()).unwrap();
		// SAFETY: both strings are NUL-terminated and `acl` holds `acl.len()` bytes.
		let set = unsafe {
			libc::setxattr(
				c_path.as_ptr(),
				c"system.posix_acl_access".as_ptr(),
				acl.as_ptr().cast(),
				acl.len(),
				0,
			)
		};
		if set != 0 {
			let err = std::io::Error::last_os_error();
			assert_eq!(err.raw_os_error(), Some(libc::ENOTSUP), "{err}");
			eprintln!("skipped: {} keeps no ACLs", folder.display());
			return;
		}
		let (at, problem) = refusal(&folder.join("out.img")).expect("refused");
		assert_eq!(at, std::fs::canonicalize(&folder).unwrap());
		assert!(
			problem.contains("has an access control entry giving user 65534 write"),
			"expected Linux ACL user write refusal message"
		);
		let message =
			crate::atomic_file::TempOutput::create_named_next_to(&folder.join("out.img"), "apply")
				.err()
				.expect("refused")
				.to_string();
		assert!(
			message.contains(&format!("Fix it with: setfacl -x u:65534 {}", at.display())),
			"expected setfacl fix guidance"
		);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn a_macos_acl_entry_letting_another_user_add_or_delete_is_refused() {
		let scratch = Scratch::new("acl");
		let folder = scratch.folder("shared-by-acl", 0o700);
		let added = std::process::Command::new("/bin/chmod")
			.arg("+a")
			.arg("user:nobody allow add_file,delete_child")
			.arg(&folder)
			.status()
			.unwrap();
		assert!(added.success());
		let (at, problem) = refusal(&folder.join("out.img")).expect("refused");
		assert_eq!(at, std::fs::canonicalize(&folder).unwrap());
		assert!(
			problem.contains("has an access control entry giving user "),
			"expected macOS ACL user refusal message"
		);
		assert!(problem.ends_with("add_file,delete_child"), "expected macOS ACL rights suffix");
		let message =
			crate::atomic_file::TempOutput::create_named_next_to(&folder.join("out.img"), "apply")
				.err()
				.expect("refused")
				.to_string();
		assert!(
			message.contains(&format!("Fix it with: chmod -a# 0 {}", at.display())),
			"expected macOS chmod -a# fix guidance"
		);
		// A deny entry, as macOS puts on home folders, gives nothing.
		let denied = scratch.folder("denied", 0o700);
		std::process::Command::new("/bin/chmod")
			.arg("+a")
			.arg("group:everyone deny delete")
			.arg(&denied)
			.status()
			.unwrap();
		assert_eq!(refusal(&denied.join("out.img")), None);
	}

	#[test]
	fn the_folders_are_checked_from_the_root_down_and_one_that_is_no_longer_a_folder_is_refused() {
		let scratch = Scratch::new("walk");
		let leaf = scratch.folder("a/b/c", 0o700);
		let real = std::fs::canonicalize(&leaf).unwrap();
		let mut seen = Vec::new();
		check_from_root(&real, &real.join("out.img"), &mut |path, itself| {
			seen.push((path.to_path_buf(), itself));
			inspect_folder(path, itself)
		})
		.unwrap();
		let expected: Vec<(PathBuf, bool)> = real
			.ancestors()
			.collect::<Vec<_>>()
			.into_iter()
			.rev()
			.map(|path| (path.to_path_buf(), path == real))
			.collect();
		assert_eq!(seen, expected);

		// After a folder passes, the one below it is read next: one replaced by a link, or by a file, is refused.
		let parent = real.parent().unwrap().to_path_buf();
		for replacement in ["link", "file"] {
			let refused = check_from_root(&real, &real.join("out.img"), &mut |path, itself| {
				let read = inspect_folder(path, itself);
				if path == parent {
					std::fs::rename(&real, parent.join("moved")).unwrap();
					if replacement == "link" {
						std::os::unix::fs::symlink(parent.join("moved"), &real).unwrap();
					} else {
						std::fs::write(&real, b"not a folder").unwrap();
					}
				}
				read
			})
			.expect_err("refused");
			match refused {
				BlockdiffError::UnsafeOutputFolder { folder, problem, .. } => {
					assert_eq!(folder, real, "{replacement}");
					assert!(
						problem.starts_with("is not a folder"),
						"expected non-folder refusal for {replacement}"
					);
				},
				other => panic!("{replacement}: {other}"),
			}
			std::fs::remove_file(&real).unwrap();
			std::fs::rename(parent.join("moved"), &real).unwrap();
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_folder_on_a_file_system_whose_permissions_this_machine_does_not_enforce_is_refused() {
		assert_eq!(linux_file_system_problem(0x5846_5342), None, "XFS");
		assert_eq!(linux_file_system_problem(0xef53), None, "ext4");
		assert_eq!(linux_file_system_problem(0x0102_1994), None, "tmpfs");
		assert_eq!(
			linux_file_system_problem(0x6969).as_deref(),
			Some(
				"is on an NFS file system, where the permissions Atomic can see don't decide who can change it"
			)
		);
		assert_eq!(
			linux_file_system_problem(0x6573_5546).as_deref(),
			Some(
				"is on a FUSE file system, where the permissions Atomic can see don't decide who can change it"
			)
		);
		// procfs, a file system Atomic doesn't know as a local disk, refused through the native check.
		let (folder, problem) = refusal(Path::new("/proc/out.img")).expect("refused");
		assert_eq!(folder, Path::new("/proc"));
		assert!(
			problem.starts_with("is on a file system Atomic doesn't know to be a local disk"),
			"expected unknown local-disk filesystem refusal"
		);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn a_folder_on_a_file_system_whose_permissions_this_mac_does_not_enforce_is_refused() {
		assert_eq!(macos_file_system_problem("apfs", true, false), None);
		assert_eq!(macos_file_system_problem("hfs", true, false), None);
		assert_eq!(
			macos_file_system_problem("smbfs", false, false).as_deref(),
			Some("is on a file system that isn't a local disk (smbfs)")
		);
		assert_eq!(
			macos_file_system_problem("msdos", true, false).as_deref(),
			Some("is on a file system that doesn't keep the permissions Atomic checks (msdos)")
		);
		assert!(
			macos_file_system_problem("apfs", true, true)
				.is_some_and(|problem| problem.starts_with("is on a volume that ignores ownership")),
			"an external APFS volume mounted to ignore ownership"
		);
		// devfs, refused through the native check.
		let (folder, problem) = refusal(Path::new("/dev/out.img")).expect("refused");
		assert_eq!(folder, Path::new("/dev"));
		assert!(problem.contains("(devfs)"), "expected devfs refusal message");
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn a_folder_on_a_volume_mounted_to_ignore_ownership_is_refused() {
		use std::process::Command;
		let scratch = Scratch::new("owners-off");
		let image = scratch.0.join("owners-off.dmg");
		let created = Command::new("hdiutil")
			.args(["create", "-size", "32m", "-fs", "APFS", "-volname", "ATOMICOWNERS"])
			.arg(&image)
			.output()
			.unwrap();
		assert!(created.status.success(), "{}", String::from_utf8_lossy(&created.stderr));
		let mount = scratch.folder("mnt", 0o700);
		// Finder's "Ignore ownership on this volume": every file reads as owned by whoever looks.
		let attached = Command::new("hdiutil")
			.args(["attach", "-nobrowse", "-owners", "off", "-mountpoint"])
			.arg(&mount)
			.arg(&image)
			.output()
			.unwrap();
		assert!(attached.status.success(), "{}", String::from_utf8_lossy(&attached.stderr));
		let refused = refusal(&mount.join("out.img"));
		let _ = Command::new("hdiutil").args(["detach", "-force"]).arg(&mount).output();
		let (folder, problem) = refused.expect("refused");
		assert_eq!(folder, std::fs::canonicalize(&scratch.0).unwrap().join("mnt"));
		assert!(
			problem.starts_with("is on a volume that ignores ownership"),
			"expected ignore-ownership volume refusal message"
		);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn overlay_mounts_are_read_as_the_shared_cases_say() {
		let cases = include_str!("../../../test/fixtures/overlay-mountinfo-vectors.txt");
		let mut checked = 0;
		let mut lines = cases.lines();
		while let Some(line) = lines.next() {
			let Some(name) = line.strip_prefix("case ") else {
				continue;
			};
			let (mut text, mut expected) = (String::new(), Vec::new());
			for body in lines.by_ref().take_while(|body| *body != "end") {
				if let Some(rest) = body.strip_prefix("line ") {
					text.push_str(rest);
					text.push('\n');
				} else if let Some(rest) = body.strip_prefix("mount ") {
					expected.push(rest.split('|').map(str::to_string).collect::<Vec<_>>());
				}
			}
			let found: Vec<Vec<String>> = overlay::mounts(&text)
				.into_iter()
				.map(|mount| {
					[mount.mount_point, mount.root]
						.into_iter()
						.chain(mount.layers)
						.map(|path| path.to_string_lossy().into_owned())
						.collect()
				})
				.collect();
			assert_eq!(found, expected, "{name}");
			checked += 1;
		}
		assert!(checked >= 8, "only {checked} cases");
	}

	/// An overlay mounted at `base/merged` from `base/lower` and `base/upper`, as mountinfo would list it.
	#[cfg(target_os = "linux")]
	fn overlay_at(base: &Path, lower: &Path) -> Vec<overlay::Mount> {
		overlay::mounts(&format!(
			"61 22 0:52 / {} rw - overlay overlay rw,lowerdir={},upperdir={},workdir={}\n",
			base.join("merged").display(),
			lower.display(),
			base.join("upper").display(),
			base.join("work").display()
		))
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn an_overlay_is_judged_by_its_visible_layer_folders_as_the_state_folder_check_does() {
		let scratch = Scratch::new("overlay");
		let base = std::fs::canonicalize(&scratch.0).unwrap();
		let lower = scratch.folder("lower", 0o755);
		scratch.folder("upper", 0o755);
		let mounts = overlay_at(&base, &lower);
		let merged_images = base.join("merged").join("images");
		let check = |itself| overlay::layer_problem(&merged_images, itself, &mounts, &[], &|_| false);

		// Private layer folders: accepted, also where the folder is missing from a layer.
		assert_eq!(check(true), None);

		// The folder's counterpart in a lower layer anyone can add to (sticky 1777): refused, naming that folder.
		let lower_images = scratch.folder("lower/images", 0o1777);
		assert_eq!(
			check(true),
			Some((lower_images.clone(), FolderProblem::OthersCanAddEntries { mode: 0o1777 }))
		);
		// For a folder above the output's folder, sticky is enough.
		assert_eq!(check(false), None);
		std::fs::remove_dir(&lower_images).unwrap();

		// Missing from the lower layer, whose folder above anyone can add to: refused at that folder.
		use std::os::unix::fs::PermissionsExt;
		std::fs::set_permissions(&lower, std::fs::Permissions::from_mode(0o1777)).unwrap();
		assert_eq!(
			check(false),
			Some((lower.clone(), FolderProblem::OthersCanAddEntries { mode: 0o1777 }))
		);

		// A layer folder other accounts can write, not sticky: refused, naming it.
		std::fs::set_permissions(&lower, std::fs::Permissions::from_mode(0o777)).unwrap();
		scratch.folder("lower/images", 0o755);
		assert_eq!(
			check(false),
			Some((lower.clone(), FolderProblem::OthersCanWrite { mode: 0o777 }))
		);
		std::fs::set_permissions(&lower, std::fs::Permissions::from_mode(0o755)).unwrap();

		// Layers that aren't visible here, as in a container, or named by a relative path: the merged folder's own
		// permissions are what can be checked.
		let hidden = overlay::mounts(&format!(
			"61 22 0:52 / {} rw - overlay overlay rw,lowerdir=l:{},upperdir={},workdir=/w\n",
			base.join("merged").display(),
			base.join("not-here").display(),
			base.join("also-not-here").display()
		));
		assert_eq!(overlay::layer_problem(&merged_images, true, &hidden, &[], &|_| false), None);

		// A path no overlay holds is none of this check's business.
		assert_eq!(
			overlay::layer_problem(&base.join("elsewhere"), true, &mounts, &[], &|_| false),
			None
		);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_layer_folder_whose_name_holds_a_colon_is_checked_under_its_full_name() {
		let scratch = Scratch::new("overlay-colon");
		let base = std::fs::canonicalize(&scratch.0).unwrap();
		let lower = scratch.folder("lo:w", 0o777);
		let mounts = overlay::mounts(&format!(
			"61 22 0:52 / {} rw - overlay overlay rw,lowerdir={}\\134:w,upperdir={},workdir=/w\n",
			base.join("merged").display(),
			base.join("lo").display(),
			base.join("upper").display()
		));
		assert_eq!(
			overlay::layer_problem(&base.join("merged"), false, &mounts, &[], &|_| false),
			Some((lower, FolderProblem::OthersCanWrite { mode: 0o777 }))
		);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn an_overlay_layer_refusal_names_the_layer_folder_and_its_fix() {
		let problem = FolderProblem::OverlayLayer {
			layer_folder: PathBuf::from("/var/lib/lower"),
			problem: Box::new(FolderProblem::OthersCanWrite { mode: 0o777 }),
		};
		let (text, fix) = problem.describe(Path::new("/merged"));
		assert_eq!(
			text,
			"is on an overlay whose layer folder '/var/lib/lower' behind it can be changed by other accounts (mode \
			 0777) and isn't sticky"
		);
		assert!(fix.starts_with("Fix it with: chmod o-w /var/lib/lower "), "{fix}");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn sibling_layers_on_one_nested_overlay_are_each_checked() {
		let scratch = Scratch::new("overlay-nested");
		let base = std::fs::canonicalize(&scratch.0).unwrap();
		// An overlay at base/m whose two lower layers, base/n/a and base/n/b, sit on another overlay at base/n made
		// from base/x: whoever can change base/x/b can change what base/m shows.
		scratch.folder("n/a", 0o755);
		scratch.folder("n/b", 0o755);
		scratch.folder("x/a", 0o755);
		let shared = scratch.folder("x/b", 0o777);
		let mounts = overlay::mounts(&format!(
			"61 22 0:52 / {m} rw - overlay overlay rw,lowerdir={n}/a:{n}/b,upperdir={u},workdir=/w\n\
			 62 22 0:53 / {n} rw - overlay overlay rw,lowerdir={x},upperdir={u2},workdir=/w2\n",
			m = base.join("m").display(),
			n = base.join("n").display(),
			x = base.join("x").display(),
			u = base.join("u").display(),
			u2 = base.join("u2").display(),
		));
		let nested = base.join("n");
		let on_overlay = |path: &Path| path.starts_with(&nested);
		assert_eq!(
			overlay::layer_problem(&base.join("m"), false, &mounts, &[], &on_overlay),
			Some((shared, FolderProblem::OthersCanWrite { mode: 0o777 }))
		);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_layer_named_through_a_link_is_checked_where_the_link_leads_and_on_the_way() {
		use std::os::unix::fs::PermissionsExt;
		let scratch = Scratch::new("overlay-link");
		let base = std::fs::canonicalize(&scratch.0).unwrap();
		let merged = base.join("merged");
		let mounts = |lower: &Path| {
			overlay::mounts(&format!(
				"61 22 0:52 / {} rw - overlay overlay rw,lowerdir={},upperdir={},workdir=/w\n",
				merged.display(),
				lower.display(),
				base.join("upper").display()
			))
		};
		// A link at the layer's root: the folder it leads to is the layer, and it is checked.
		let real_lower = scratch.folder("real-lower", 0o777);
		std::os::unix::fs::symlink(&real_lower, base.join("lower-link")).unwrap();
		assert_eq!(
			overlay::layer_problem(&merged, false, &mounts(&base.join("lower-link")), &[], &|_| false),
			Some((real_lower.clone(), FolderProblem::OthersCanWrite { mode: 0o777 }))
		);
		std::fs::set_permissions(&real_lower, std::fs::Permissions::from_mode(0o755)).unwrap();
		assert_eq!(
			overlay::layer_problem(&merged, false, &mounts(&base.join("lower-link")), &[], &|_| false),
			None
		);

		// A link on the way: the folders the path really goes through count, not only the ones it names.
		let actual = scratch.folder("actual", 0o777);
		scratch.folder("actual/lower", 0o755);
		std::os::unix::fs::symlink(&actual, base.join("via")).unwrap();
		assert_eq!(
			overlay::layer_problem(
				&merged,
				false,
				&mounts(&base.join("via").join("lower")),
				&[],
				&|_| false
			),
			Some((actual, FolderProblem::OthersCanWrite { mode: 0o777 }))
		);

		// A link that leads nowhere here, as a container's layer path would: not visible, so not checked.
		std::os::unix::fs::symlink(base.join("nowhere"), base.join("dangling")).unwrap();
		assert_eq!(
			overlay::layer_problem(&merged, false, &mounts(&base.join("dangling")), &[], &|_| false),
			None
		);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn the_no_added_entries_rule_carries_into_a_nested_overlay() {
		let scratch = Scratch::new("overlay-strict");
		let base = std::fs::canonicalize(&scratch.0).unwrap();
		// base/merged is an overlay whose lower layer base/n/l sits on another overlay at base/n made from base/x. The
		// output's folder, base/merged/images, shows base/x/l/images, which anyone can add entries to (sticky 1777).
		scratch.folder("n/l/images", 0o755);
		let shared = scratch.folder("x/l/images", 0o1777);
		let mounts = overlay::mounts(&format!(
			"61 22 0:52 / {m} rw - overlay overlay rw,lowerdir={n}/l,upperdir={u},workdir=/w\n\
			 62 22 0:53 / {n} rw - overlay overlay rw,lowerdir={x},upperdir={u2},workdir=/w2\n",
			m = base.join("merged").display(),
			n = base.join("n").display(),
			x = base.join("x").display(),
			u = base.join("u").display(),
			u2 = base.join("u2").display(),
		));
		let nested = base.join("n");
		let on_overlay = |path: &Path| path.starts_with(&nested);
		let images = base.join("merged").join("images");
		assert_eq!(
			overlay::layer_problem(&images, true, &mounts, &[], &on_overlay),
			Some((shared, FolderProblem::OthersCanAddEntries { mode: 0o1777 }))
		);
		// For a folder above the output's folder, sticky is enough, nested or not.
		assert_eq!(overlay::layer_problem(&images, false, &mounts, &[], &on_overlay), None);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn every_folder_a_layer_path_passes_through_its_links_is_checked() {
		use std::os::unix::fs::PermissionsExt;
		let scratch = Scratch::new("overlay-hops");
		let base = std::fs::canonicalize(&scratch.0).unwrap();
		let merged = base.join("merged");
		let mounts = |lower: &Path| {
			overlay::mounts(&format!(
				"61 22 0:52 / {} rw - overlay overlay rw,lowerdir={},upperdir={},workdir=/w\n",
				merged.display(),
				lower.display(),
				base.join("upper").display()
			))
		};
		let check =
			|lower: &Path| overlay::layer_problem(&merged, false, &mounts(lower), &[], &|_| false);
		let real = scratch.folder("real-lower", 0o755);

		// first -> second -> real-lower, every folder on the way private: accepted.
		std::os::unix::fs::symlink(base.join("second"), base.join("first")).unwrap();
		std::os::unix::fs::symlink(&real, base.join("second")).unwrap();
		assert_eq!(check(&base.join("first")), None);

		// Two separate links: l1 -> hop (anyone can write it), then hop/b/l2 -> real-lower. hop is on neither the path as
		// written nor its real path, only on the way the first link leads: refused there.
		let hop = scratch.folder("hop/b", 0o755);
		std::os::unix::fs::symlink(&real, hop.join("l2")).unwrap();
		std::fs::set_permissions(base.join("hop"), std::fs::Permissions::from_mode(0o777)).unwrap();
		std::os::unix::fs::symlink(base.join("hop"), base.join("l1")).unwrap();
		assert_eq!(
			check(&base.join("l1").join("b").join("l2")),
			Some((base.join("hop"), FolderProblem::OthersCanWrite { mode: 0o777 }))
		);
		std::fs::set_permissions(base.join("hop"), std::fs::Permissions::from_mode(0o755)).unwrap();
		assert_eq!(check(&base.join("l1").join("b").join("l2")), None);

		// A relative target that goes back up with ".." after a folder isn't followed.
		scratch.folder("sub", 0o755);
		std::os::unix::fs::symlink("sub/../real-lower", base.join("upward")).unwrap();
		match check(&base.join("upward")) {
			Some((at, FolderProblem::CantCheck(why))) => {
				assert_eq!(at, base.join("upward"));
				assert!(why.contains("goes back up"), "{why}");
			},
			other => panic!("{other:?}"),
		}
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn an_access_list_is_cleared_only_on_the_folder_that_was_made() {
		use std::ffi::CString;
		use std::os::unix::ffi::OsStrExt;
		use std::os::unix::fs::MetadataExt;

		use posix_acl::*;
		let scratch = Scratch::new("clear-acl");
		let folder = scratch.folder("made", 0o700);
		let mut acl = VERSION.to_le_bytes().to_vec();
		for (tag, perm, id) in [
			(0x01u16, 7u16, u32::MAX),
			(USER, 5, 65534),
			(GROUP_OBJ, 0, u32::MAX),
			(MASK, 5, u32::MAX),
			(0x20, 0, u32::MAX),
		] {
			acl.extend_from_slice(&tag.to_le_bytes());
			acl.extend_from_slice(&perm.to_le_bytes());
			acl.extend_from_slice(&id.to_le_bytes());
		}
		let c_path = CString::new(folder.as_os_str().as_bytes()).unwrap();
		// SAFETY: both strings are NUL-terminated and `acl` holds `acl.len()` bytes.
		if unsafe {
			libc::setxattr(
				c_path.as_ptr(),
				c"system.posix_acl_access".as_ptr(),
				acl.as_ptr().cast(),
				acl.len(),
				0,
			)
		} != 0
		{
			eprintln!("skipped: {} keeps no ACLs", folder.display());
			return;
		}
		// Another folder's identity: refused, and nothing is changed.
		assert!(make_folder_private(&folder, Some((0, 0))).is_err());
		assert!(read_xattr(&folder, "system.posix_acl_access").unwrap().is_some());
		// This folder's: cleared, and checked through the same descriptor.
		let st = std::fs::symlink_metadata(&folder).unwrap();
		make_folder_private(&folder, Some((st.dev(), st.ino()))).unwrap();
		assert!(read_xattr(&folder, "system.posix_acl_access").unwrap().is_none());
	}
}
