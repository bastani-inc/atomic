//! Which folders an output may be written in.
//!
//! Every output is made under a temporary name in its folder and published (renamed or linked into place), reopened
//! or removed by name. Those steps resolve the folder's path again, so the folder and every folder above it must be
//! ones no other account can change: then nobody else can rename, replace or remove the temporary file, the output, or
//! any folder on the way between the check and the last step, and no `dirfd`/`*at` pinning is needed. The rule, for
//! the folder itself and each folder above it on its real path (links resolved first):
//!
//! - it is owned by this account or by root;
//! - other accounts can't write it, or it is sticky (only an entry's owner, the folder's owner or root can then rename
//!   or remove an entry, `inode(7)`), as `/tmp` is;
//! - the other members of its group can't write it, or it is sticky, or its group is this account's own private group
//!   (the same rule as the state-folder check in `private-state.ts`, with shared cases in
//!   `test/fixtures/user-private-group-vectors.txt`);
//! - no access control entry lets another account change it: on Linux a named user or group entry of the access ACL
//!   (and, for the folder itself, the default ACL) that can write; on macOS an allow entry giving another account a
//!   right to add, delete, change the ACL or take ownership (entries that only pass to new folders don't count for a
//!   folder above).
//!
//! Windows relies on the exclusive create and the checks of the file opened; the folder is used as given there.

use std::path::{Path, PathBuf};

use crate::error::BlockdiffError;

/// The real path of the folder the output `final_path` is written in, after checking it and every folder above it
/// (see the module docs). Every later step uses this path, so it never goes through a link another account could
/// change.
#[cfg(unix)]
pub(crate) fn checked_output_folder(final_path: &Path) -> Result<PathBuf, BlockdiffError> {
	use std::os::unix::fs::MetadataExt;

	let parent = crate::atomic_file::parent_dir_of(final_path);
	let folder = std::fs::canonicalize(parent).map_err(|err| {
		BlockdiffError::io(format!("Failed to find the folder '{}'", parent.display()), err)
	})?;
	// SAFETY: `geteuid` has no preconditions.
	let me = unsafe { libc::geteuid() };
	let mut groups = PrivateGroups::default();
	for (depth, current) in folder.ancestors().enumerate() {
		let itself = depth == 0;
		let st = std::fs::symlink_metadata(current).map_err(|err| {
			BlockdiffError::io(format!("Failed to check the folder '{}'", current.display()), err)
		})?;
		let acl = read_acl(current, itself).map_err(|err| {
			unsafe_folder(
				current,
				final_path,
				format!("has an access control list Atomic couldn't read ({err})"),
				None,
			)
		})?;
		let facts = FolderFacts { mode: st.mode(), owner: st.uid(), group: st.gid(), acl };
		if let Some(problem) = folder_problem(&facts, me, &mut |gid| groups.is_private(me, gid)) {
			let (text, fix) = problem.describe(current);
			return Err(unsafe_folder(current, final_path, text, fix));
		}
	}
	Ok(folder)
}

#[cfg(not(unix))]
pub(crate) fn checked_output_folder(final_path: &Path) -> Result<PathBuf, BlockdiffError> {
	Ok(crate::atomic_file::parent_dir_of(final_path).to_path_buf())
}

#[cfg(unix)]
fn unsafe_folder(
	folder: &Path,
	output: &Path,
	problem: String,
	fix: Option<String>,
) -> BlockdiffError {
	BlockdiffError::UnsafeOutputFolder {
		folder: folder.to_path_buf(),
		output: output.to_path_buf(),
		problem,
		fix,
	}
}

#[cfg(unix)]
/// What decides whether another account can change a folder.
#[derive(Debug, Clone)]
pub(crate) struct FolderFacts {
	pub mode: u32,
	pub owner: u32,
	pub group: u32,
	pub acl: Acl,
}

#[cfg(unix)]
/// The access control entries of a folder that matter here.
#[derive(Debug, Clone, Default)]
pub(crate) struct Acl {
	/// Linux: whether the owning group can write (the access ACL's group entry under its mask), when the folder has an
	/// access ACL; the permission bits then show the mask, not the group's rights.
	pub group_can_write: Option<bool>,
	/// Entries that let an account other than the owner change the folder.
	pub grants: Vec<AclGrant>,
}

#[cfg(unix)]
/// One access control entry letting `who` change the folder.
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

#[cfg(unix)]
/// Why another account could change a folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FolderProblem {
	OwnedByAnother { owner: u32 },
	OthersCanWrite { mode: u32 },
	GroupCanWrite { mode: u32, group: u32 },
	AclGrant(AclGrant),
}

#[cfg(unix)]
/// The first reason another account could change a folder with `facts`, for the account `me`; `private_group` says
/// whether a group is `me`'s own private group.
pub(crate) fn folder_problem(
	facts: &FolderFacts,
	me: u32,
	private_group: &mut dyn FnMut(u32) -> bool,
) -> Option<FolderProblem> {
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
		if group_can_write && !private_group(facts.group) {
			return Some(FolderProblem::GroupCanWrite { mode, group: facts.group });
		}
	}
	facts
		.acl
		.grants
		.iter()
		.find(|grant| match grant.who {
			AclAccount::User(uid) => uid != me && uid != 0,
			AclAccount::Group(gid) => !private_group(gid),
			AclAccount::Unknown => true,
		})
		.cloned()
		.map(FolderProblem::AclGrant)
}

#[cfg(unix)]
impl FolderProblem {
	/// What is wrong with `folder`, and the command that fixes it when one does.
	pub(crate) fn describe(&self, folder: &Path) -> (String, Option<String>) {
		let quoted = crate::error::shell_word(&folder.to_string_lossy());
		match self {
			Self::OwnedByAnother { owner } => (
				format!(
					"is owned by another account (uid {owner}), which can rename or replace anything in it"
				),
				None,
			),
			Self::OthersCanWrite { mode } => (
				format!("can be changed by other accounts (mode {mode:04o}) and isn't sticky"),
				Some(format!("chmod o-w {quoted} (or chmod +t {quoted} to keep it shared)")),
			),
			Self::GroupCanWrite { mode, group } => (
				format!(
					"can be changed by the other members of its group (gid {group}, mode {mode:04o}) and isn't sticky"
				),
				Some(format!("chmod g-w {quoted} (or chmod +t {quoted} to keep it shared)")),
			),
			Self::AclGrant(grant) => {
				let who = match grant.who {
					AclAccount::User(uid) => format!("user {uid}"),
					AclAccount::Group(gid) => format!("group {gid}"),
					AclAccount::Unknown => "an account this Mac can't name".to_string(),
				};
				(
					format!("has an access control entry giving {who} {}", grant.rights),
					Some(format!("{} {quoted}", grant.remove)),
				)
			},
		}
	}
}

#[cfg(unix)]
/// Answers, per run, whether a group is this account's own private group, from `/etc/passwd` and `/etc/group`.
#[derive(Default)]
struct PrivateGroups {
	files: Option<Option<(String, String)>>,
}

#[cfg(unix)]
impl PrivateGroups {
	fn is_private(&mut self, me: u32, gid: u32) -> bool {
		let files = self.files.get_or_insert_with(|| {
			Some((
				std::fs::read_to_string("/etc/passwd").ok()?,
				std::fs::read_to_string("/etc/group").ok()?,
			))
		});
		files.as_ref().is_some_and(|(passwd, group)| is_user_private_group(passwd, group, me, gid))
	}
}

#[cfg(unix)]
fn decimal(field: &str) -> Option<u32> {
	if field.is_empty() || !field.bytes().all(|byte| byte.is_ascii_digit()) {
		return None;
	}
	field.parse().ok()
}

#[cfg(unix)]
/// Whether `gid` is `uid`'s own private group, as on Debian and Ubuntu: `uid`'s primary group in `passwd`, listed in
/// `group` with no members, and no other account's primary group. The same rule as `isUserPrivateGroupIn` in
/// `private-state.ts`; `test/fixtures/user-private-group-vectors.txt` holds the cases both are tested on.
pub(crate) fn is_user_private_group(passwd: &str, group: &str, uid: u32, gid: u32) -> bool {
	let accounts: Vec<Vec<&str>> = passwd
		.lines()
		.map(|line| line.split(':').collect::<Vec<_>>())
		.filter(|f| f.len() >= 4)
		.collect();
	let Some(own) = accounts.iter().find(|fields| decimal(fields[2]) == Some(uid)) else {
		return false;
	};
	if decimal(own[3]) != Some(gid) {
		return false;
	}
	let Some(listed) = group
		.lines()
		.map(|line| line.split(':').collect::<Vec<_>>())
		.find(|fields| fields.len() >= 4 && decimal(fields[2]) == Some(gid))
	else {
		return false;
	};
	listed[3].trim().is_empty()
		&& !accounts
			.iter()
			.any(|fields| decimal(fields[2]) != Some(uid) && decimal(fields[3]) == Some(gid))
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

	fn problem(facts: &FolderFacts, private: bool) -> Option<FolderProblem> {
		folder_problem(facts, ME, &mut |_| private)
	}

	#[test]
	fn the_user_private_group_rule_matches_the_shared_cases() {
		let cases = include_str!("../../../test/fixtures/user-private-group-vectors.txt");
		let mut checked = 0;
		let mut lines = cases.lines();
		while let Some(line) = lines.next() {
			let Some(header) = line.strip_prefix("case ") else {
				continue;
			};
			let fields: Vec<&str> = header.split(' ').collect();
			let value = |key: &str| {
				fields
					.iter()
					.find_map(|field| field.strip_prefix(key))
					.unwrap_or_else(|| panic!("{header}: {key}"))
			};
			let (uid, gid) = (value("uid=").parse().unwrap(), value("gid=").parse().unwrap());
			let expect = value("expect=") == "true";
			let (mut passwd, mut group) = (String::new(), String::new());
			for body in lines.by_ref().take_while(|body| *body != "end") {
				if let Some(rest) = body.strip_prefix("passwd ") {
					passwd.push_str(rest);
					passwd.push('\n');
				} else if let Some(rest) = body.strip_prefix("group ") {
					group.push_str(rest);
					group.push('\n');
				}
			}
			assert_eq!(is_user_private_group(&passwd, &group, uid, gid), expect, "{}", fields[0]);
			checked += 1;
		}
		assert!(checked >= 10, "only {checked} cases");
	}

	#[test]
	fn a_folder_is_refused_when_another_account_owns_it_even_if_sticky() {
		assert_eq!(problem(&facts(0o41777, 0), false), None, "/tmp");
		assert_eq!(problem(&facts(0o40755, ME), false), None);
		assert_eq!(
			problem(&facts(0o41777, 1001), false),
			Some(FolderProblem::OwnedByAnother { owner: 1001 })
		);
		assert_eq!(
			problem(&facts(0o40755, 1001), false),
			Some(FolderProblem::OwnedByAnother { owner: 1001 })
		);
	}

	#[test]
	fn a_folder_others_or_other_group_members_can_write_must_be_sticky() {
		assert_eq!(
			problem(&facts(0o40777, ME), false),
			Some(FolderProblem::OthersCanWrite { mode: 0o777 })
		);
		assert_eq!(
			problem(&facts(0o40775, ME), false),
			Some(FolderProblem::GroupCanWrite { mode: 0o775, group: ME })
		);
		assert_eq!(problem(&facts(0o40775, ME), true), None, "the account's own private group");
		assert_eq!(problem(&facts(0o41775, ME), false), None, "sticky");
		assert_eq!(problem(&facts(0o41777, ME), false), None, "sticky");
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
		assert_eq!(problem(&with(vec![other.clone()]), false), Some(FolderProblem::AclGrant(other)));
		assert_eq!(
			problem(&with(vec![grant(AclAccount::User(ME)), grant(AclAccount::User(0))]), false),
			None
		);
		let group = grant(AclAccount::Group(1002));
		assert_eq!(
			problem(&with(vec![group.clone()]), false),
			Some(FolderProblem::AclGrant(group.clone()))
		);
		assert_eq!(problem(&with(vec![group]), true), None, "the account's own private group");
		let unknown = grant(AclAccount::Unknown);
		assert_eq!(
			problem(&with(vec![unknown.clone()]), true),
			Some(FolderProblem::AclGrant(unknown))
		);
		// With an access ACL, the group bits show its mask: the owning group's own entry decides.
		assert_eq!(problem(&with(vec![]), false), None);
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

		fn folder(&self, name: &str, mode: u32) -> PathBuf {
			use std::os::unix::fs::PermissionsExt;
			let path = self.0.join(name);
			std::fs::create_dir_all(&path).unwrap();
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
		for folder in [PathBuf::from("/tmp"), home, PathBuf::from(env!("CARGO_MANIFEST_DIR"))] {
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
	fn a_group_writable_folder_is_accepted_only_for_this_accounts_private_group() {
		use std::os::unix::fs::MetadataExt;
		let scratch = Scratch::new("group");
		let folder = scratch.folder("project", 0o775);
		let gid = std::fs::metadata(&folder).unwrap().gid();
		// SAFETY: `geteuid` has no preconditions.
		let me = unsafe { libc::geteuid() };
		let private = PrivateGroups::default().is_private(me, gid);
		let refused = refusal(&folder.join("out.img"));
		if private || me == 0 {
			assert_eq!(refused, None);
		} else {
			let (at, problem) = refused.expect("a group with other members can write it");
			assert_eq!(at, std::fs::canonicalize(&folder).unwrap());
			assert!(problem.contains("can be changed by the other members of its group"), "{problem}");
		}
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
}
