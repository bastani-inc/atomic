//! Which folders an output may be written in.
//!
//! Every output is made in a private staging folder inside its folder, then published (renamed or linked into place)
//! or removed by name. Those steps resolve the folder's path again, so the folder and every folder above it must be
//! ones no other account can change. The path is resolved once (`canonicalize`), then checked one folder at a time
//! from `/` down to the output's folder. Each must be:
//!
//! - a real folder (not a link or another kind of file);
//! - on a local file system whose permissions this machine enforces (on Linux a known local `statfs` type, as the
//!   TypeScript state-folder check accepts; on macOS an APFS or HFS+ volume marked local), not a network or userspace
//!   one, where a server or daemon decides who can write;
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
	let acl = match read_acl(path, itself) {
		Ok(acl) => acl,
		Err(err) => return Ok(Err(FolderProblem::UnreadableAcl(err.to_string()))),
	};
	Ok(Ok(FolderFacts { mode: st.mode(), owner: st.uid(), group: st.gid(), acl }))
}

/// Why the permissions this machine shows can't tell who may change the folder at `path`, or `None` when they can.
#[cfg(target_os = "linux")]
fn foreign_file_system(path: &Path) -> std::io::Result<Option<String>> {
	use std::ffi::CString;
	use std::os::unix::ffi::OsStrExt;

	let c_path = CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
	// SAFETY: `statfs` is plain data, so all zeroes is a valid value for the call to fill in.
	let mut info: libc::statfs = unsafe { std::mem::zeroed() };
	// SAFETY: the path is NUL-terminated and `info` is a valid, writable `statfs` that outlives the call.
	if unsafe { libc::statfs(c_path.as_ptr(), &mut info) } != 0 {
		return Err(std::io::Error::last_os_error());
	}
	Ok(linux_file_system_problem(info.f_type as u32).or_else(|| {
		// ZFS built with NFSv4 ACLs keeps access rules its permission bits don't describe.
		let nfs4 = info.f_type as u32 == linux_fs::ZFS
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
	Ok(macos_file_system_problem(&name, info.f_flags & (libc::MNT_LOCAL as u32) != 0))
}

#[cfg(target_os = "macos")]
fn macos_file_system_problem(name: &str, local: bool) -> Option<String> {
	if !local {
		return Some(format!("is on a file system that isn't a local disk ({name})"));
	}
	(name != "apfs" && name != "hfs").then(|| {
		format!("is on a file system that doesn't keep the permissions Atomic checks ({name})")
	})
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn foreign_file_system(_path: &Path) -> std::io::Result<Option<String>> {
	Ok(None)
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
	ForeignFileSystem(String),
	UnreadableAcl(String),
	OwnedByAnother { owner: u32 },
	OthersCanWrite { mode: u32 },
	GroupCanWrite { mode: u32, group: u32 },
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
			"{problem}"
		);
		let message =
			crate::atomic_file::TempOutput::create_named_next_to(&own.join("out.img"), "apply")
				.err()
				.expect("refused")
				.to_string();
		assert!(
			message.contains(&format!("Fix it with: chmod o-w {}", folder.display())),
			"{message}"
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
		assert!(problem.starts_with("is group-writable and not sticky"), "{problem}");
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
		assert!(problem.contains("has an access control entry giving user 65534 write"), "{problem}");
		let message =
			crate::atomic_file::TempOutput::create_named_next_to(&folder.join("out.img"), "apply")
				.err()
				.expect("refused")
				.to_string();
		assert!(
			message.contains(&format!("Fix it with: setfacl -x u:65534 {}", at.display())),
			"{message}"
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
		assert!(problem.contains("has an access control entry giving user "), "{problem}");
		assert!(problem.ends_with("add_file,delete_child"), "{problem}");
		let message =
			crate::atomic_file::TempOutput::create_named_next_to(&folder.join("out.img"), "apply")
				.err()
				.expect("refused")
				.to_string();
		assert!(message.contains(&format!("Fix it with: chmod -a# 0 {}", at.display())), "{message}");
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
					assert!(problem.starts_with("is not a folder"), "{replacement}: {problem}");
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
			"{problem}"
		);
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn a_folder_on_a_file_system_whose_permissions_this_mac_does_not_enforce_is_refused() {
		assert_eq!(macos_file_system_problem("apfs", true), None);
		assert_eq!(macos_file_system_problem("hfs", true), None);
		assert_eq!(
			macos_file_system_problem("smbfs", false).as_deref(),
			Some("is on a file system that isn't a local disk (smbfs)")
		);
		assert_eq!(
			macos_file_system_problem("msdos", true).as_deref(),
			Some("is on a file system that doesn't keep the permissions Atomic checks (msdos)")
		);
		// devfs, refused through the native check.
		let (folder, problem) = refusal(Path::new("/dev/out.img")).expect("refused");
		assert_eq!(folder, Path::new("/dev"));
		assert!(problem.contains("(devfs)"), "{problem}");
	}
}
