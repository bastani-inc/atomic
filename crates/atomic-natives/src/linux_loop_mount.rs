//! Verified Linux loop-device attachment and XFS mount by pinned file descriptors.
//!
//! When a Linux release save detaches a worktree image and then needs to mount it again after a
//! failed detach, diff, upload, or publication:
//! - The image is opened once with `O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC` and checked
//!   against `(expectedDevice, expectedInode)` before any loop ioctl.
//! - If exactly one existing compatible whole-image RW autoclear loop device already backs that
//!   file (for example when another mount namespace still holds the worktree after `umount`),
//!   that verified descriptor is reused directly without allocating a second loop device.
//! - Otherwise a validated `/dev/loop-control` character device (or a verified visible `/dev/loopN`
//!   node in selected-device containers) allocates a free loop device and binds the pinned image
//!   descriptor atomically via `LOOP_CONFIGURE` with `LO_FLAGS_AUTOCLEAR`, `offset = 0`,
//!   `sizelimit = 0`, and read-write access. Kernels older than 5.8 fall back to `LOOP_SET_FD` +
//!   `LOOP_SET_STATUS64` (noting that the two-call legacy fallback has an unarmed window if the
//!   process is abruptly killed between those two ioctls; on `LOOP_SET_STATUS64` failure,
//!   `LOOP_CLR_FD` and `LOOP_GET_STATUS64` are checked and reported truthfully).
//! - `mount(2)` consumes BOTH the verified loop block-device descriptor (`/proc/self/fd/<lfd>`)
//!   and the pinned mount-point directory descriptor (`/proc/self/fd/<dir_fd>`), so neither path
//!   is re-resolved by name for `mount(2)`. Live post-mount readback confirms `st_dev == loop_rdev`,
//!   live `mnt_id != before_mnt_id`, byte-exact `/proc/self/mountinfo` `(mnt_id, major:minor,
//!   target, xfs)` match (tolerant of unrelated non-UTF-8 mount paths), and unchanged
//!   `LOOP_GET_STATUS64` while `lfd` remains open.

use napi_derive::napi;

/// Input options for [`mount_linux_loop_verified`].
#[napi(object)]
pub struct MountLinuxLoopOptions {
	/// Path to the worktree XFS disk image file.
	pub image_path: String,
	/// Path to the existing mount-point directory (must not be a symlink).
	pub mount_point: String,
	/// Expected backing file `st_dev` as an unsigned decimal integer.
	pub expected_device: String,
	/// Expected backing file `st_ino` as an unsigned decimal integer.
	pub expected_inode: String,
}

/// Structured outcome of [`mount_linux_loop_verified`].
#[napi(object)]
pub struct MountLinuxLoopOutcome {
	/// `true` only when the verified file descriptor was attached (or an existing compatible
	/// whole-image RW autoclear loop backing it was pinned and reused) with zero conflicting loops,
	/// mounted onto `mountPoint` via pinned block-device and directory descriptors, and confirmed
	/// by live `st_dev`, kernel `mnt_id`, and `/proc/self/mountinfo`.
	pub mounted: bool,
	/// POSIX error code name when `mounted` is `false` (for example `ESTALE`, `ELOOP`, `EFTYPE`,
	/// `ENOENT`, `ENODEV`, `EEXIST`, `EBUSY`, `EACCES`, `EPERM`, `ENOSYS`, `EINVAL`, `EIO`).
	pub code: Option<String>,
	/// Pipeline stage where a failure occurred (`open_image`, `open_mount_point`, `scan`,
	/// `loop_control`, `configure`, `verify`, `mount`, `post_mount_changed`, `unsupported`).
	pub stage: Option<String>,
	/// Human-readable diagnostic when `mounted` is `false`.
	pub message: Option<String>,
	/// Loop block device path (`/dev/loopN`) when mounted or identified in a diagnostic.
	pub loop_device: Option<String>,
	/// `true` when the caller may fall back to direct `mount -o loop` plus post-mount verification
	/// (for example off Linux or in a privileged environment with no `/dev/loop-control` and no
	/// usable visible `/dev/loopN` node).
	pub fallback_eligible: bool,
}

/// Attaches a verified Linux worktree disk image by pinned file descriptor (`LOOP_CONFIGURE` with
/// `LO_FLAGS_AUTOCLEAR`, `offset = 0`, `sizelimit = 0`, read-write; or reuses a single verified
/// compatible whole-image RW autoclear loop already holding it) and mounts it read-write as XFS
/// on a worker thread. Returns `code: "ENOSYS"` and `fallbackEligible: true` off Linux.
#[napi(js_name = "mountLinuxLoopVerified")]
pub async fn mount_linux_loop_verified(
	options: MountLinuxLoopOptions,
) -> napi::Result<MountLinuxLoopOutcome> {
	#[cfg(target_os = "linux")]
	{
		if options.image_path.is_empty() || options.image_path.as_bytes().contains(&0) {
			return Err(napi::Error::new(
				napi::Status::InvalidArg,
				"imagePath must be a non-empty path without NUL bytes",
			));
		}
		if options.mount_point.is_empty() || options.mount_point.as_bytes().contains(&0) {
			return Err(napi::Error::new(
				napi::Status::InvalidArg,
				"mountPoint must be a non-empty path without NUL bytes",
			));
		}
		let expected_device = options.expected_device.parse::<u64>().map_err(|_| {
			napi::Error::new(
				napi::Status::InvalidArg,
				"expectedDevice must be an unsigned decimal integer",
			)
		})?;
		let expected_inode = options.expected_inode.parse::<u64>().map_err(|_| {
			napi::Error::new(
				napi::Status::InvalidArg,
				"expectedInode must be an unsigned decimal integer",
			)
		})?;
		if expected_device == 0 || expected_inode == 0 {
			return Err(napi::Error::new(
				napi::Status::InvalidArg,
				"expectedDevice and expectedInode must be non-zero",
			));
		}
		napi::tokio::task::spawn_blocking(move || {
			linux::mount_verified(
				&options.image_path,
				&options.mount_point,
				expected_device,
				expected_inode,
			)
		})
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = options;
		Ok(MountLinuxLoopOutcome {
			mounted: false,
			code: Some("ENOSYS".to_string()),
			stage: Some("unsupported".to_string()),
			message: Some("mountLinuxLoopVerified is only supported on Linux".to_string()),
			loop_device: None,
			fallback_eligible: true,
		})
	}
}

#[cfg(target_os = "linux")]
mod linux {
	use std::ffi::{CString, OsStr};
	use std::fs;
	use std::io;
	use std::mem::{offset_of, size_of};
	use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
	use std::os::unix::ffi::OsStrExt;
	use std::path::Path;

	use super::MountLinuxLoopOutcome;

	// Linux loop ioctl constants (`<linux/loop.h>`).
	const LOOP_SET_FD: libc::Ioctl = 0x4C00 as libc::Ioctl;
	const LOOP_CLR_FD: libc::Ioctl = 0x4C01 as libc::Ioctl;
	const LOOP_SET_STATUS64: libc::Ioctl = 0x4C04 as libc::Ioctl;
	const LOOP_GET_STATUS64: libc::Ioctl = 0x4C05 as libc::Ioctl;
	const LOOP_CONFIGURE: libc::Ioctl = 0x4C0A as libc::Ioctl;
	const LOOP_CTL_GET_FREE: libc::Ioctl = 0x4C82 as libc::Ioctl;

	const LO_FLAGS_READ_ONLY: u32 = 1;
	const LO_FLAGS_AUTOCLEAR: u32 = 4;
	const LOOP_MAJOR: u32 = 7;
	// `<linux/major.h>` (`MISC_MAJOR`) and `<linux/miscdevice.h>` (`LOOP_CTRL_MINOR`).
	const MISC_MAJOR: u32 = 10;
	const LOOP_CTRL_MINOR: u32 = 237;
	const MAX_ALLOC_ATTEMPTS: usize = 32;

	#[repr(C)]
	#[derive(Clone, Copy)]
	pub(super) struct LoopInfo64 {
		pub lo_device: u64,
		pub lo_inode: u64,
		pub lo_rdev: u64,
		pub lo_offset: u64,
		pub lo_sizelimit: u64,
		pub lo_number: u32,
		pub lo_encrypt_type: u32,
		pub lo_encrypt_key_size: u32,
		pub lo_flags: u32,
		pub lo_file_name: [u8; 64],
		pub lo_crypt_name: [u8; 64],
		pub lo_encrypt_key: [u8; 32],
		pub lo_init: [u64; 2],
	}

	impl Default for LoopInfo64 {
		fn default() -> Self {
			// SAFETY: `LoopInfo64` is plain C data; all zeroes is a valid representation.
			unsafe { std::mem::zeroed() }
		}
	}

	#[repr(C)]
	#[derive(Clone, Copy)]
	pub(super) struct LoopConfig {
		pub fd: u32,
		pub block_size: u32,
		pub info: LoopInfo64,
		pub __reserved: [u64; 8],
	}

	// Compile-time ABI layout checks against Linux UAPI `<linux/loop.h>`.
	const _: () = {
		assert!(size_of::<LoopInfo64>() == 232);
		assert!(offset_of!(LoopInfo64, lo_device) == 0);
		assert!(offset_of!(LoopInfo64, lo_inode) == 8);
		assert!(offset_of!(LoopInfo64, lo_offset) == 24);
		assert!(offset_of!(LoopInfo64, lo_sizelimit) == 32);
		assert!(offset_of!(LoopInfo64, lo_flags) == 52);
		assert!(offset_of!(LoopInfo64, lo_file_name) == 56);
		assert!(size_of::<LoopConfig>() == 304);
		assert!(offset_of!(LoopConfig, fd) == 0);
		assert!(offset_of!(LoopConfig, info) == 8);
	};

	fn fail(
		stage: &str,
		code: &str,
		message: impl Into<String>,
		loop_device: Option<String>,
		fallback_eligible: bool,
	) -> MountLinuxLoopOutcome {
		MountLinuxLoopOutcome {
			mounted: false,
			code: Some(code.to_string()),
			stage: Some(stage.to_string()),
			message: Some(message.into()),
			loop_device,
			fallback_eligible,
		}
	}

	fn ok(loop_device: String) -> MountLinuxLoopOutcome {
		MountLinuxLoopOutcome {
			mounted: true,
			code: None,
			stage: None,
			message: None,
			loop_device: Some(loop_device),
			fallback_eligible: false,
		}
	}

	pub(super) fn errno_name(errno: Option<i32>) -> &'static str {
		match errno {
			Some(libc::EACCES) => "EACCES",
			Some(libc::EBUSY) => "EBUSY",
			Some(libc::EEXIST) => "EEXIST",
			Some(libc::EFAULT) => "EFAULT",
			Some(libc::EINVAL) => "EINVAL",
			Some(libc::EIO) => "EIO",
			Some(libc::EISDIR) => "EISDIR",
			Some(libc::ELOOP) => "ELOOP",
			Some(libc::ENODEV) => "ENODEV",
			Some(libc::ENOENT) => "ENOENT",
			Some(libc::ENOMEM) => "ENOMEM",
			Some(libc::ENOSPC) => "ENOSPC",
			Some(libc::ENOSYS) => "ENOSYS",
			Some(libc::ENOTDIR) => "ENOTDIR",
			Some(libc::ENOTTY) => "ENOTTY",
			Some(libc::ENXIO) => "ENXIO",
			Some(libc::EOPNOTSUPP) => "EOPNOTSUPP",
			Some(libc::EPERM) => "EPERM",
			Some(libc::EROFS) => "EROFS",
			Some(libc::ESTALE) => "ESTALE",
			Some(libc::EUCLEAN) => "EUCLEAN",
			_ => "EIO",
		}
	}

	pub(super) fn basename_bytes(path: &[u8]) -> &[u8] {
		let trimmed = if path.len() > 1 {
			let mut end = path.len();
			while end > 1 && path[end - 1] == b'/' {
				end -= 1;
			}
			&path[..end]
		} else {
			path
		};
		match trimmed.iter().rposition(|&b| b == b'/') {
			Some(pos) => &trimmed[pos + 1..],
			None => trimmed,
		}
	}

	/// Decides whether an active host loop device whose `/dev/loopN` node is genuinely absent
	/// (`ENOENT` in a selected-device container) could hold `image_basename`. Strips only a single
	/// trailing `\n` so significant filename whitespace is preserved, and checks both the raw path
	/// and a kernel-appended ` (deleted)` suffix.
	pub(super) fn hidden_backing_file_blocks_image(
		raw_backing: &[u8],
		image_basename: &[u8],
	) -> bool {
		let line = raw_backing.strip_suffix(b"\n").unwrap_or(raw_backing);
		if line.is_empty() {
			return true;
		}
		let without_deleted = line.strip_suffix(b" (deleted)").unwrap_or(line);
		basename_bytes(line) == image_basename || basename_bytes(without_deleted) == image_basename
	}

	pub(super) fn parse_sysfs_dev_with_major(raw: &str, expected_major: u32) -> Option<(u32, u32)> {
		let trimmed = raw.trim();
		let (maj, min) = trimmed.split_once(':')?;
		let major = maj.parse::<u32>().ok()?;
		let minor = min.parse::<u32>().ok()?;
		if major != expected_major {
			return None;
		}
		Some((major, minor))
	}

	pub(super) fn parse_sysfs_loop_dev(raw: &str) -> Option<(u32, u32)> {
		parse_sysfs_dev_with_major(raw, LOOP_MAJOR)
	}

	pub(super) fn verify_loop_control_stat(
		st_mode: libc::mode_t,
		st_rdev: libc::dev_t,
		sysfs_dev_text: Option<&str>,
	) -> Result<(), String> {
		if (st_mode & libc::S_IFMT) != libc::S_IFCHR {
			return Err("/dev/loop-control is not a character device".to_string());
		}
		let expected_rdev = match sysfs_dev_text {
			Some(text) => {
				let (maj, min) = parse_sysfs_dev_with_major(text, MISC_MAJOR).ok_or_else(|| {
					"unexpected device number in /sys/class/misc/loop-control/dev".to_string()
				})?;
				libc::makedev(maj, min)
			},
			None => libc::makedev(MISC_MAJOR, LOOP_CTRL_MINOR),
		};
		if st_rdev != expected_rdev {
			return Err(format!(
				"/dev/loop-control device number {}:{} does not match expected {}:{}",
				libc::major(st_rdev),
				libc::minor(st_rdev),
				libc::major(expected_rdev),
				libc::minor(expected_rdev),
			));
		}
		Ok(())
	}

	/// Strips trailing slashes (preserving `"/"`) so `O_NOFOLLOW` always rejects a final-component
	/// symlink instead of letting Linux's trailing-slash resolution follow it.
	pub(super) fn strip_trailing_slashes(path: &str) -> &str {
		let trimmed = path.trim_end_matches('/');
		if trimmed.is_empty() { "/" } else { trimmed }
	}

	pub(super) fn parse_loop_number(name: &str) -> Option<u32> {
		let digits = name.strip_prefix("loop")?;
		if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
			return None;
		}
		digits.parse::<u32>().ok()
	}

	pub(super) fn copy_truncated_loop_name(path: &str) -> [u8; 64] {
		let mut out = [0u8; 64];
		let bytes = path.as_bytes();
		let len = bytes.len().min(63);
		out[..len].copy_from_slice(&bytes[..len]);
		out
	}

	pub(super) fn same_dev_and_ino(dev_a: u64, ino_a: u64, dev_b: u64, ino_b: u64) -> bool {
		if ino_a != ino_b || ino_a == 0 {
			return false;
		}
		let a_maj = libc::major(dev_a as libc::dev_t);
		let a_min = libc::minor(dev_a as libc::dev_t);
		let b_maj = libc::major(dev_b as libc::dev_t);
		let b_min = libc::minor(dev_b as libc::dev_t);
		a_maj == b_maj && a_min == b_min && (a_maj != 0 || a_min != 0)
	}

	pub(super) fn loop_info_matches_backing(
		info: &LoopInfo64,
		expected_dev: u64,
		expected_ino: u64,
	) -> bool {
		same_dev_and_ino(info.lo_device, info.lo_inode, expected_dev, expected_ino)
	}

	pub(super) fn loop_info_matches_expected_rw_autoclear(
		info: &LoopInfo64,
		expected_dev: u64,
		expected_ino: u64,
	) -> bool {
		loop_info_matches_backing(info, expected_dev, expected_ino)
			&& info.lo_offset == 0
			&& info.lo_sizelimit == 0
			&& (info.lo_flags & LO_FLAGS_READ_ONLY) == 0
			&& (info.lo_flags & LO_FLAGS_AUTOCLEAR) != 0
	}

	pub(super) fn parse_fdinfo_mnt_id(fdinfo: &str) -> Option<String> {
		for line in fdinfo.lines() {
			if let Some(rest) = line.strip_prefix("mnt_id:") {
				let id = rest.trim_matches(|c| c == ' ' || c == '\t');
				if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) {
					return Some(id.to_string());
				}
			}
		}
		None
	}

	pub(super) fn unescape_mountinfo_field(bytes: &[u8]) -> Vec<u8> {
		let mut out = Vec::with_capacity(bytes.len());
		let mut i = 0;
		while i < bytes.len() {
			if bytes[i] == b'\\'
				&& i + 3 < bytes.len()
				&& (b'0'..=b'7').contains(&bytes[i + 1])
				&& (b'0'..=b'7').contains(&bytes[i + 2])
				&& (b'0'..=b'7').contains(&bytes[i + 3])
			{
				let val =
					((bytes[i + 1] - b'0') << 6) | ((bytes[i + 2] - b'0') << 3) | (bytes[i + 3] - b'0');
				out.push(val);
				i += 4;
			} else {
				out.push(bytes[i]);
				i += 1;
			}
		}
		out
	}

	fn split_once_bytes<'a>(haystack: &'a [u8], needle: &[u8]) -> Option<(&'a [u8], &'a [u8])> {
		haystack
			.windows(needle.len())
			.position(|w| w == needle)
			.map(|pos| (&haystack[..pos], &haystack[pos + needle.len()..]))
	}

	/// Confirms that raw `/proc/self/mountinfo` bytes contain an exact row with mount ID `mnt_id`,
	/// kernel block device `expected_maj_min` (`"{major}:{minor}"`), unescaped mount point
	/// `target_path`, read-write VFS & superblock mount options (`rw`), and filesystem type `"xfs"`.
	/// Operates directly on bytes so unrelated non-UTF-8 mount paths elsewhere in
	/// `/proc/self/mountinfo` never cause false failures, and does not rely on row ordering or the
	/// spelling of the mount source string.
	pub(super) fn mountinfo_has_verified_loop_mount(
		mountinfo: &[u8],
		mnt_id: &str,
		expected_maj_min: &str,
		target_path: &[u8],
	) -> bool {
		let mnt_id_bytes = mnt_id.as_bytes();
		let dev_bytes = expected_maj_min.as_bytes();
		for raw_line in mountinfo.split(|&b| b == b'\n') {
			let line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
			let Some((left, right)) = split_once_bytes(line, b" - ") else {
				continue;
			};
			let mut left_fields = left.split(|&b| b == b' ');
			// fields: [0]=mnt_id [1]=parent [2]=maj:min [3]=root [4]=mount_point [5]=vfs_opts
			let Some(id) = left_fields.next() else {
				continue;
			};
			if id != mnt_id_bytes {
				continue;
			}
			let _parent = left_fields.next();
			let Some(dev) = left_fields.next() else {
				continue;
			};
			if dev != dev_bytes {
				continue;
			}
			let _root = left_fields.next();
			let Some(raw_target) = left_fields.next() else {
				continue;
			};
			if unescape_mountinfo_field(raw_target) != target_path {
				continue;
			}
			let Some(vfs_opts) = left_fields.next() else {
				continue;
			};
			if !vfs_opts.split(|&b| b == b',').any(|opt| opt == b"rw") {
				continue;
			}
			let mut right_fields = right.split(|&b| b == b' ');
			let Some(fstype) = right_fields.next() else {
				continue;
			};
			let _source = right_fields.next();
			let Some(super_opts) = right_fields.next() else {
				continue;
			};
			if fstype == b"xfs" && super_opts.split(|&b| b == b',').any(|opt| opt == b"rw") {
				return true;
			}
		}
		false
	}

	fn open_fd(path: &str, flags: libc::c_int) -> io::Result<OwnedFd> {
		let c_path = CString::new(path)
			.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL byte"))?;
		loop {
			// SAFETY: `c_path` is NUL-terminated and outlives the call; `flags` never includes `O_CREAT`.
			let fd = unsafe { libc::open(c_path.as_ptr(), flags) };
			if fd >= 0 {
				// SAFETY: `fd` is a newly opened, valid file descriptor owned by this function.
				return Ok(unsafe { OwnedFd::from_raw_fd(fd) });
			}
			let err = io::Error::last_os_error();
			if err.kind() != io::ErrorKind::Interrupted {
				return Err(err);
			}
		}
	}

	fn fstat_fd(fd: &OwnedFd) -> io::Result<libc::stat> {
		// SAFETY: `libc::stat` is plain C data.
		let mut st: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: `fd` is open and `st` is writable for the duration of the call.
		if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(st)
	}

	fn ioctl_get_status64(lfd: &OwnedFd) -> io::Result<LoopInfo64> {
		let mut info = LoopInfo64::default();
		loop {
			// SAFETY: `lfd` is an open loop block device fd and `info` is a valid writable `LoopInfo64`.
			let rc = unsafe { libc::ioctl(lfd.as_raw_fd(), LOOP_GET_STATUS64, &mut info) };
			if rc == 0 {
				return Ok(info);
			}
			let err = io::Error::last_os_error();
			if err.kind() != io::ErrorKind::Interrupted {
				return Err(err);
			}
		}
	}

	fn clear_loop_fd_retrying(lfd: &OwnedFd) -> io::Result<()> {
		let mut last_err = io::Error::from_raw_os_error(libc::EINTR);
		for _ in 0..8 {
			// SAFETY: `lfd` is an open loop block device fd; `LOOP_CLR_FD` takes 0.
			let rc = unsafe { libc::ioctl(lfd.as_raw_fd(), LOOP_CLR_FD, 0 as libc::c_int) };
			if rc == 0 {
				return Ok(());
			}
			let err = io::Error::last_os_error();
			if err.raw_os_error() == Some(libc::ENXIO) {
				return Ok(());
			}
			if err.kind() != io::ErrorKind::Interrupted {
				return Err(err);
			}
			last_err = err;
		}
		Err(last_err)
	}

	fn read_mnt_id_of_fd(fd: &OwnedFd) -> io::Result<Option<String>> {
		let text = fs::read_to_string(format!("/proc/self/fdinfo/{}", fd.as_raw_fd()))?;
		Ok(parse_fdinfo_mnt_id(&text))
	}

	fn read_sysfs_loop_rdev(loop_name: &str) -> Result<Option<libc::dev_t>, io::Error> {
		let path = format!("/sys/block/{loop_name}/dev");
		match fs::read_to_string(&path) {
			Ok(text) => match parse_sysfs_loop_dev(&text) {
				Some((maj, min)) => Ok(Some(libc::makedev(maj, min))),
				None => Err(io::Error::other(format!("unexpected device number in {path}"))),
			},
			Err(err) if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ENODEV)) => Ok(None),
			Err(err) => Err(err),
		}
	}

	/// Confirms from sysfs under `sys_block_root` that `loop_name` is genuinely unbound:
	/// `loop/backing_file` is absent (`ENOENT`/`ENODEV`) AND `size` is absent (`ENOENT`/`ENODEV`)
	/// or `"0"`. Used whenever a visible loop returns `ENXIO` (which can occur mid-rundown) or
	/// when checking absent container nodes.
	pub(super) fn is_sysfs_loop_unbound_at(sys_block_root: &Path, loop_name: &str) -> bool {
		let loop_dir = sys_block_root.join(loop_name);
		match fs::read(loop_dir.join("loop").join("backing_file")) {
			Err(err) if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ENODEV)) => {},
			_ => return false,
		}
		match fs::read_to_string(loop_dir.join("size")) {
			Ok(size) => size.trim() == "0",
			Err(err) => matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ENODEV)),
		}
	}

	fn is_sysfs_loop_unbound(loop_name: &str) -> bool {
		is_sysfs_loop_unbound_at(Path::new("/sys/block"), loop_name)
	}

	/// Verifies that an open `/dev/loopN` descriptor is a real block device whose `st_rdev`
	/// matches `/sys/block/loopN/dev` (major 7).
	fn verify_loop_fd_matches_sysfs(
		lfd: &OwnedFd,
		loop_name: &str,
	) -> Result<libc::dev_t, io::Error> {
		let st = fstat_fd(lfd)?;
		if (st.st_mode & libc::S_IFMT) != libc::S_IFBLK {
			return Err(io::Error::other(format!("/dev/{loop_name} is not a block device")));
		}
		let expected_rdev = read_sysfs_loop_rdev(loop_name)?
			.ok_or_else(|| io::Error::from_raw_os_error(libc::ENODEV))?;
		if st.st_rdev != expected_rdev {
			return Err(io::Error::other(format!(
				"/dev/{loop_name} device number does not match /sys/block/{loop_name}/dev"
			)));
		}
		Ok(st.st_rdev)
	}

	enum PreScanMatch {
		/// No existing loop device backs `(expected_dev, expected_ino)`.
		None,
		/// Exactly one compatible whole-image RW autoclear loop device already backs
		/// `(expected_dev, expected_ino)` and is held open via its verified `O_RDWR` descriptor
		/// (for example when another mount namespace still holds the worktree after `umount`).
		SingleReusable { lfd: OwnedFd, loop_num: u32, rdev: libc::dev_t },
	}

	const SCAN_TRANSIENT_RETRIES: usize = 5;
	const SCAN_TRANSIENT_PAUSE_MS: u64 = 50;

	enum ScanError {
		Transient(&'static str, String),
		Hard(&'static str, String),
	}

	/// Scans `/sys/block/loop*` (excluding `skip_loop`).
	/// - When `allow_single_reuse` is `true` (pre-attach scan), returns `SingleReusable` if
	///   EXACTLY ONE compatible whole-image RW autoclear loop device already backs the image, and
	///   refuses with `EEXIST` on any incompatible (RO/offset/sizelimit/no-autoclear) or duplicate
	///   matching loop.
	/// - When `allow_single_reuse` is `false` (post-configure / pre-mount scan), refuses ANY other
	///   matching loop device with `EEXIST`.
	/// - Restricts the selected-device container basename exception strictly to genuinely absent
	///   `/dev/loopN` nodes (`open` -> `ENOENT`). Any visible node returning `ENXIO`/`ENODEV` on
	///   `open` or `LOOP_GET_STATUS64` must be confirmed unbound in sysfs (`backing_file` missing
	///   AND `size == 0`) or fails closed with `EBUSY`.
	fn scan_loops_for_image(
		expected_dev: u64,
		expected_ino: u64,
		image_basename: &[u8],
		skip_loop: Option<&str>,
		allow_single_reuse: bool,
	) -> Result<PreScanMatch, (&'static str, String)> {
		for attempt in 0..SCAN_TRANSIENT_RETRIES {
			match scan_loops_for_image_once(
				expected_dev,
				expected_ino,
				image_basename,
				skip_loop,
				allow_single_reuse,
			) {
				Ok(matched) => return Ok(matched),
				Err(ScanError::Hard(code, msg)) => return Err((code, msg)),
				Err(ScanError::Transient(code, msg)) => {
					if attempt + 1 >= SCAN_TRANSIENT_RETRIES {
						return Err((code, msg));
					}
					std::thread::sleep(std::time::Duration::from_millis(SCAN_TRANSIENT_PAUSE_MS));
				},
			}
		}
		Err(("EBUSY", "loop device scan remained transient after retries".to_string()))
	}

	fn scan_loops_for_image_once(
		expected_dev: u64,
		expected_ino: u64,
		image_basename: &[u8],
		skip_loop: Option<&str>,
		allow_single_reuse: bool,
	) -> Result<PreScanMatch, ScanError> {
		let entries = fs::read_dir("/sys/block").map_err(|err| {
			ScanError::Hard(
				errno_name(err.raw_os_error()),
				format!("failed to read /sys/block: {err}"),
			)
		})?;
		let mut reusable: Option<(OwnedFd, u32, libc::dev_t)> = None;

		for entry_res in entries {
			let entry = match entry_res {
				Ok(e) => e,
				Err(err) => {
					return Err(ScanError::Hard(
						errno_name(err.raw_os_error()),
						format!("failed reading /sys/block entry: {err}"),
					));
				},
			};
			let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
				continue;
			};
			let Some(loop_num) = parse_loop_number(&name) else {
				continue;
			};
			if skip_loop == Some(name.as_str()) {
				continue;
			}
			let expected_rdev = match read_sysfs_loop_rdev(&name) {
				Ok(Some(rdev)) => rdev,
				Ok(None) => continue,
				Err(err) => {
					return Err(ScanError::Hard(
						errno_name(err.raw_os_error()),
						format!("cannot verify /sys/block/{name}/dev: {err}"),
					));
				},
			};
			let dev_path = format!("/dev/{name}");
			match open_fd(
				&dev_path,
				libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
			) {
				Ok(lfd) => {
					let st = fstat_fd(&lfd).map_err(|err| {
						ScanError::Hard(
							errno_name(err.raw_os_error()),
							format!("fstat {dev_path} failed: {err}"),
						)
					})?;
					if (st.st_mode & libc::S_IFMT) != libc::S_IFBLK || st.st_rdev != expected_rdev {
						return Err(ScanError::Hard(
							"EIO",
							format!("{dev_path} does not match kernel loop device /sys/block/{name}/dev"),
						));
					}
					match ioctl_get_status64(&lfd) {
						Ok(info) => {
							if loop_info_matches_backing(&info, expected_dev, expected_ino) {
								if !allow_single_reuse {
									return Err(ScanError::Hard(
										"EEXIST",
										format!("loop device {dev_path} already backs this image"),
									));
								}
								if !loop_info_matches_expected_rw_autoclear(
									&info,
									expected_dev,
									expected_ino,
								) {
									return Err(ScanError::Hard(
										"EEXIST",
										format!(
											"existing loop device {dev_path} for this image is not a compatible whole-image read-write autoclear attachment"
										),
									));
								}
								if reusable.is_some() {
									return Err(ScanError::Hard(
										"EEXIST",
										format!(
											"multiple loop devices (including {dev_path}) already back this image"
										),
									));
								}
								// Open an `O_RDWR` descriptor to reuse and pin this exact loop device.
								let rw_lfd = open_fd(
									&dev_path,
									libc::O_RDWR | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
								)
								.map_err(|err| {
									ScanError::Hard(
										errno_name(err.raw_os_error()),
										format!("cannot open {dev_path} read-write to reuse it: {err}"),
									)
								})?;
								let rw_rdev =
									verify_loop_fd_matches_sysfs(&rw_lfd, &name).map_err(|err| {
										ScanError::Hard(
											errno_name(err.raw_os_error()),
											format!("cannot verify {dev_path} for reuse: {err}"),
										)
									})?;
								let rw_info = ioctl_get_status64(&rw_lfd).map_err(|err| {
									ScanError::Hard(
										errno_name(err.raw_os_error()),
										format!("LOOP_GET_STATUS64 on {dev_path} failed during reuse: {err}"),
									)
								})?;
								if !loop_info_matches_expected_rw_autoclear(
									&rw_info,
									expected_dev,
									expected_ino,
								) {
									return Err(ScanError::Hard(
										"EEXIST",
										format!(
											"existing loop device {dev_path} changed before it could be reused"
										),
									));
								}
								reusable = Some((rw_lfd, loop_num, rw_rdev));
							}
						},
						Err(err) if matches!(err.raw_os_error(), Some(libc::ENXIO | libc::ENODEV)) => {
							// `ENXIO`/`ENODEV` also occur during kernel loop rundown; confirm sysfs
							// shows neither a backing record nor a non-zero size before skipping.
							if !is_sysfs_loop_unbound(&name) {
								return Err(ScanError::Transient(
									"EBUSY",
									format!(
										"loop device {dev_path} returned {} while still showing active sysfs state",
										errno_name(err.raw_os_error())
									),
								));
							}
						},
						Err(err) => {
							return Err(ScanError::Hard(
								errno_name(err.raw_os_error()),
								format!("LOOP_GET_STATUS64 on {dev_path} failed: {err}"),
							));
						},
					}
				},
				Err(err) if matches!(err.raw_os_error(), Some(libc::ENXIO | libc::ENODEV)) => {
					// Visible `/dev/loopN` exists but returned `ENXIO`/`ENODEV` (for example in
					// rundown): never apply the node-less basename exception; require sysfs unbound.
					if !is_sysfs_loop_unbound(&name) {
						return Err(ScanError::Transient(
							"EBUSY",
							format!(
								"visible loop device {dev_path} returned {} while still showing active sysfs state",
								errno_name(err.raw_os_error())
							),
						));
					}
				},
				Err(err) if err.raw_os_error() == Some(libc::ENOENT) => {
					// Genuinely absent `/dev/loopN` (selected-device container): allow skipping only
					// if sysfs confirms the host loop is unbound or names a different backing basename.
					let backing_path = format!("/sys/block/{name}/loop/backing_file");
					match fs::read(&backing_path) {
						Ok(raw) => {
							if hidden_backing_file_blocks_image(&raw, image_basename) {
								return Err(ScanError::Hard(
									"EBUSY",
									format!(
										"host loop device {name} has no /dev node and cannot be ruled out for this image"
									),
								));
							}
						},
						Err(read_err)
							if matches!(read_err.raw_os_error(), Some(libc::ENOENT | libc::ENODEV)) =>
						{
							if !is_sysfs_loop_unbound(&name) {
								return Err(ScanError::Transient(
									"EBUSY",
									format!(
										"host loop device {name} is active without a /dev node and cannot be ruled out"
									),
								));
							}
						},
						Err(read_err) => {
							return Err(ScanError::Hard(
								errno_name(read_err.raw_os_error()),
								format!("cannot read {backing_path}: {read_err}"),
							));
						},
					}
				},
				Err(err) => {
					return Err(ScanError::Hard(
						errno_name(err.raw_os_error()),
						format!("cannot open {dev_path} to inspect loop devices: {err}"),
					));
				},
			}
		}

		Ok(match reusable {
			Some((lfd, loop_num, rdev)) => PreScanMatch::SingleReusable { lfd, loop_num, rdev },
			None => PreScanMatch::None,
		})
	}

	enum AcquireError {
		FallbackEligible(&'static str, String),
		Hard(&'static str, String),
	}

	fn verify_loop_control_fd(ctrl_fd: &OwnedFd) -> Result<(), String> {
		let st = fstat_fd(ctrl_fd).map_err(|err| format!("fstat /dev/loop-control failed: {err}"))?;
		let sysfs_dev = match fs::read_to_string("/sys/class/misc/loop-control/dev") {
			Ok(text) => Some(text),
			Err(err) if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ENODEV)) => None,
			Err(err) => {
				return Err(format!("cannot read /sys/class/misc/loop-control/dev: {err}"));
			},
		};
		verify_loop_control_stat(st.st_mode, st.st_rdev, sysfs_dev.as_deref())
	}

	fn acquire_free_loop_device() -> Result<(OwnedFd, u32, libc::dev_t), AcquireError> {
		match open_fd("/dev/loop-control", libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC) {
			Ok(ctrl_fd) => {
				if let Err(msg) = verify_loop_control_fd(&ctrl_fd) {
					return Err(AcquireError::Hard("EIO", msg));
				}
				let num = loop {
					// SAFETY: `ctrl_fd` is a verified `/dev/loop-control` char device fd; `LOOP_CTL_GET_FREE` takes no args.
					let rc = unsafe { libc::ioctl(ctrl_fd.as_raw_fd(), LOOP_CTL_GET_FREE) };
					if rc >= 0 {
						break Ok(rc as u32);
					}
					let err = io::Error::last_os_error();
					if err.kind() != io::ErrorKind::Interrupted {
						break Err(err);
					}
				};
				match num {
					Ok(loop_num) => {
						let loop_name = format!("loop{loop_num}");
						let dev_path = format!("/dev/{loop_name}");
						match open_fd(
							&dev_path,
							libc::O_RDWR | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
						) {
							Ok(lfd) => match verify_loop_fd_matches_sysfs(&lfd, &loop_name) {
								Ok(rdev) => return Ok((lfd, loop_num, rdev)),
								Err(err) => {
									return Err(AcquireError::Hard(
										errno_name(err.raw_os_error()),
										format!("failed to verify {dev_path}: {err}"),
									));
								},
							},
							Err(err) if err.raw_os_error() == Some(libc::ENOENT) => {
								// Selected-device container: host's lowest free loop isn't mapped into `/dev`.
							},
							Err(err) => {
								return Err(AcquireError::Hard(
									errno_name(err.raw_os_error()),
									format!("cannot open {dev_path}: {err}"),
								));
							},
						}
					},
					Err(err) if matches!(err.raw_os_error(), Some(libc::ENOSYS | libc::ENOTTY)) => {
						return Err(AcquireError::FallbackEligible(
							"ENOSYS",
							format!("LOOP_CTL_GET_FREE unsupported: {err}"),
						));
					},
					Err(err) => {
						return Err(AcquireError::Hard(
							errno_name(err.raw_os_error()),
							format!("LOOP_CTL_GET_FREE failed: {err}"),
						));
					},
				}
			},
			Err(err)
				if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ENODEV | libc::ENXIO)) =>
			{
				// Fall through to scanning visible `/dev/loopN` nodes.
			},
			Err(err) => {
				return Err(AcquireError::Hard(
					errno_name(err.raw_os_error()),
					format!("cannot open /dev/loop-control: {err}"),
				));
			},
		}

		// Visible `/dev/loopN` scan for containers with selected loop nodes or no `/dev/loop-control`.
		let mut visible_nums: Vec<u32> = Vec::new();
		if let Ok(entries) = fs::read_dir("/dev") {
			for entry in entries.flatten() {
				if let Some(name) = entry.file_name().to_str()
					&& let Some(num) = parse_loop_number(name)
				{
					visible_nums.push(num);
				}
			}
		}
		visible_nums.sort_unstable();

		let mut found_usable_node = false;
		let mut last_perm_err: Option<io::Error> = None;
		for num in visible_nums {
			let loop_name = format!("loop{num}");
			let dev_path = format!("/dev/{loop_name}");
			let lfd = match open_fd(
				&dev_path,
				libc::O_RDWR | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
			) {
				Ok(fd) => fd,
				Err(err) if matches!(err.raw_os_error(), Some(libc::EACCES | libc::EPERM)) => {
					last_perm_err = Some(err);
					continue;
				},
				Err(_) => continue,
			};
			let Ok(rdev) = verify_loop_fd_matches_sysfs(&lfd, &loop_name) else {
				continue;
			};
			found_usable_node = true;
			match ioctl_get_status64(&lfd) {
				Err(err)
					if err.raw_os_error() == Some(libc::ENXIO) && is_sysfs_loop_unbound(&loop_name) =>
				{
					return Ok((lfd, num, rdev));
				},
				_ => continue,
			}
		}

		if found_usable_node {
			return Err(AcquireError::Hard(
				"EBUSY",
				"every visible loop device is currently in use".to_string(),
			));
		}
		if let Some(err) = last_perm_err {
			return Err(AcquireError::Hard(
				errno_name(err.raw_os_error()),
				format!("cannot open visible loop device: {err}"),
			));
		}
		Err(AcquireError::FallbackEligible(
			"ENODEV",
			"no /dev/loop-control or usable visible /dev/loopN device is available".to_string(),
		))
	}

	/// RAII handle for a pinned loop block device fd.
	/// When `owns_attachment` is `true` (a fresh attachment we created), dropping before `disarm()`
	/// issues `LOOP_CLR_FD` before closing `lfd`. When `owns_attachment` is `false` (reusing a
	/// verified loop still held by another mount namespace), dropping only closes our fd and never
	/// detaches the shared device.
	struct ConfiguredLoopGuard {
		lfd: OwnedFd,
		owns_attachment: bool,
		disarmed: bool,
	}

	impl ConfiguredLoopGuard {
		fn owned(lfd: OwnedFd) -> Self {
			Self { lfd, owns_attachment: true, disarmed: false }
		}

		fn borrowed(lfd: OwnedFd) -> Self {
			Self { lfd, owns_attachment: false, disarmed: true }
		}

		fn fd(&self) -> &OwnedFd {
			&self.lfd
		}

		fn disarm(&mut self) {
			self.disarmed = true;
		}
	}

	impl Drop for ConfiguredLoopGuard {
		fn drop(&mut self) {
			if self.owns_attachment && !self.disarmed {
				let _ = clear_loop_fd_retrying(&self.lfd);
			}
		}
	}

	enum ConfigureAttempt {
		Configured(ConfiguredLoopGuard),
		Busy,
		FallbackEligible(&'static str, String),
		Hard(&'static str, String),
	}

	pub(super) trait LoopConfigureOps {
		fn loop_configure(&mut self, cfg: &LoopConfig) -> io::Result<()>;
		fn loop_set_fd(&mut self, img_fd: libc::c_int) -> io::Result<()>;
		fn loop_set_status64(&mut self, info: &LoopInfo64) -> io::Result<()>;
		fn loop_clr_fd(&mut self) -> io::Result<()>;
		fn loop_get_status64(&mut self) -> io::Result<LoopInfo64>;
		fn is_sysfs_unbound(&mut self) -> bool;
	}

	struct KernelLoopOps<'a> {
		lfd: &'a OwnedFd,
		loop_name: &'a str,
	}

	impl LoopConfigureOps for KernelLoopOps<'_> {
		fn loop_configure(&mut self, cfg: &LoopConfig) -> io::Result<()> {
			loop {
				// SAFETY: `self.lfd` is an open loop block device fd and `cfg` is initialized.
				let rc = unsafe { libc::ioctl(self.lfd.as_raw_fd(), LOOP_CONFIGURE, cfg) };
				if rc == 0 {
					return Ok(());
				}
				let err = io::Error::last_os_error();
				if err.kind() != io::ErrorKind::Interrupted {
					return Err(err);
				}
			}
		}

		fn loop_set_fd(&mut self, img_fd: libc::c_int) -> io::Result<()> {
			loop {
				// SAFETY: `self.lfd` is an open loop block device fd; `LOOP_SET_FD` takes `img_fd`
				// as an unsigned long value in the variadic ioctl slot.
				let rc =
					unsafe { libc::ioctl(self.lfd.as_raw_fd(), LOOP_SET_FD, img_fd as libc::c_ulong) };
				if rc == 0 {
					return Ok(());
				}
				let err = io::Error::last_os_error();
				if err.kind() != io::ErrorKind::Interrupted {
					return Err(err);
				}
			}
		}

		fn loop_set_status64(&mut self, info: &LoopInfo64) -> io::Result<()> {
			let mut eagain_retries = 0usize;
			loop {
				// SAFETY: `self.lfd` is an open loop block device fd and `info` is valid.
				let rc = unsafe { libc::ioctl(self.lfd.as_raw_fd(), LOOP_SET_STATUS64, info) };
				if rc == 0 {
					return Ok(());
				}
				let err = io::Error::last_os_error();
				if err.kind() == io::ErrorKind::Interrupted {
					continue;
				}
				// On kernels < 5.8, udev/blkid probing the new loop can briefly cause EAGAIN.
				if err.raw_os_error() == Some(libc::EAGAIN) && eagain_retries < 10 {
					eagain_retries += 1;
					std::thread::sleep(std::time::Duration::from_millis(20));
					continue;
				}
				return Err(err);
			}
		}

		fn loop_clr_fd(&mut self) -> io::Result<()> {
			clear_loop_fd_retrying(self.lfd)
		}

		fn loop_get_status64(&mut self) -> io::Result<LoopInfo64> {
			ioctl_get_status64(self.lfd)
		}

		fn is_sysfs_unbound(&mut self) -> bool {
			is_sysfs_loop_unbound(self.loop_name)
		}
	}

	#[derive(Debug, PartialEq, Eq)]
	pub(super) enum ConfigureOutcome {
		Configured,
		Busy,
		FallbackEligible(&'static str, String),
		Hard(&'static str, String),
	}

	/// Runs `LOOP_CONFIGURE` (Linux >= 5.8, arming `LO_FLAGS_AUTOCLEAR` atomically), falling back
	/// to `LOOP_SET_FD` + `LOOP_SET_STATUS64` on older kernels (`EINVAL | ENOTTY | ENOSYS`).
	///
	/// Note on the legacy `< 5.8` two-ioctl path: `LOOP_SET_FD` attaches without `LO_FLAGS_AUTOCLEAR`
	/// until `LOOP_SET_STATUS64` succeeds, so an abrupt kill between those two ioctls can leave a
	/// non-autoclear mapping on pre-5.8 kernels. When `LOOP_SET_STATUS64` returns an error, we run
	/// `LOOP_CLR_FD`, confirm detachment via `LOOP_GET_STATUS64`, and report cleanup failure
	/// truthfully with the device name rather than claiming the loop was cleared.
	pub(super) fn configure_loop_with_ops<O: LoopConfigureOps>(
		ops: &mut O,
		img_fd: libc::c_int,
		image_path: &str,
		loop_dev_path: &str,
		expected_dev: u64,
		expected_ino: u64,
	) -> ConfigureOutcome {
		let info = LoopInfo64 {
			lo_offset: 0,
			lo_sizelimit: 0,
			lo_flags: LO_FLAGS_AUTOCLEAR,
			lo_file_name: copy_truncated_loop_name(image_path),
			..LoopInfo64::default()
		};
		let cfg = LoopConfig { fd: img_fd as u32, block_size: 0, info, __reserved: [0u64; 8] };

		match ops.loop_configure(&cfg) {
			Ok(()) => return ConfigureOutcome::Configured,
			Err(err) if err.raw_os_error() == Some(libc::EBUSY) => return ConfigureOutcome::Busy,
			Err(err)
				if matches!(err.raw_os_error(), Some(libc::EINVAL | libc::ENOTTY | libc::ENOSYS)) => {},
			Err(err) => {
				return ConfigureOutcome::Hard(
					errno_name(err.raw_os_error()),
					format!("LOOP_CONFIGURE failed on {loop_dev_path}: {err}"),
				);
			},
		}

		match ops.loop_set_fd(img_fd) {
			Ok(()) => {},
			Err(err) if err.raw_os_error() == Some(libc::EBUSY) => return ConfigureOutcome::Busy,
			Err(err) if matches!(err.raw_os_error(), Some(libc::ENOSYS | libc::ENOTTY)) => {
				return ConfigureOutcome::FallbackEligible(
					"ENOSYS",
					format!("LOOP_SET_FD unsupported on {loop_dev_path}: {err}"),
				);
			},
			Err(err) => {
				return ConfigureOutcome::Hard(
					errno_name(err.raw_os_error()),
					format!("LOOP_SET_FD failed on {loop_dev_path}: {err}"),
				);
			},
		}

		match ops.loop_set_status64(&info) {
			Ok(()) => ConfigureOutcome::Configured,
			Err(err) => {
				let code = errno_name(err.raw_os_error());
				let clr_res = ops.loop_clr_fd();
				let confirmed_clear = match &clr_res {
					Ok(()) => match ops.loop_get_status64() {
						Err(st_err) if st_err.raw_os_error() == Some(libc::ENXIO) => {
							if ops.is_sysfs_unbound() {
								Ok(())
							} else {
								Err("LOOP_CLR_FD was requested and LOOP_GET_STATUS64 returned ENXIO, but sysfs still reports active state so release is not yet confirmed".to_string())
							}
						},
						Ok(st_info)
							if st_info.lo_inode != 0
								&& (libc::major(st_info.lo_device as libc::dev_t) != 0
									|| libc::minor(st_info.lo_device as libc::dev_t) != 0)
								&& !loop_info_matches_backing(&st_info, expected_dev, expected_ino) =>
						{
							Ok(())
						},
						Ok(_) => Err(
							"loop device still reports this backing file or an unverified zeroed status"
								.to_string(),
						),
						Err(st_err) => {
							Err(format!("could not verify release via LOOP_GET_STATUS64: {st_err}"))
						},
					},
					Err(clr_err) => Err(format!("LOOP_CLR_FD failed: {clr_err}")),
				};
				match confirmed_clear {
					Ok(()) => ConfigureOutcome::Hard(
						code,
						format!("LOOP_SET_STATUS64 failed on {loop_dev_path} (loop cleared): {err}"),
					),
					Err(cleanup_detail) => ConfigureOutcome::Hard(
						code,
						format!(
							"LOOP_SET_STATUS64 failed on {loop_dev_path} ({err}) and releasing {loop_dev_path} could not be confirmed ({cleanup_detail}); {loop_dev_path} may still be attached"
						),
					),
				}
			},
		}
	}

	fn configure_loop_from_fd(
		lfd: OwnedFd,
		img_fd: &OwnedFd,
		image_path: &str,
		loop_name: &str,
		loop_dev_path: &str,
		expected_dev: u64,
		expected_ino: u64,
	) -> ConfigureAttempt {
		let outcome = {
			let mut ops = KernelLoopOps { lfd: &lfd, loop_name };
			configure_loop_with_ops(
				&mut ops,
				img_fd.as_raw_fd(),
				image_path,
				loop_dev_path,
				expected_dev,
				expected_ino,
			)
		};
		match outcome {
			ConfigureOutcome::Configured => {
				ConfigureAttempt::Configured(ConfiguredLoopGuard::owned(lfd))
			},
			ConfigureOutcome::Busy => ConfigureAttempt::Busy,
			ConfigureOutcome::FallbackEligible(code, msg) => {
				ConfigureAttempt::FallbackEligible(code, msg)
			},
			ConfigureOutcome::Hard(code, msg) => ConfigureAttempt::Hard(code, msg),
		}
	}

	pub(super) fn mount_verified(
		image_path: &str,
		mount_point: &str,
		expected_dev: u64,
		expected_ino: u64,
	) -> MountLinuxLoopOutcome {
		// Step 1: Open and pin `image_path` without following symlinks or blocking on FIFOs.
		let img_fd = match open_fd(
			image_path,
			libc::O_RDWR | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
		) {
			Ok(fd) => fd,
			Err(err) => {
				return fail(
					"open_image",
					errno_name(err.raw_os_error()),
					format!("cannot open image '{image_path}': {err}"),
					None,
					false,
				);
			},
		};
		let img_st = match fstat_fd(&img_fd) {
			Ok(st) => st,
			Err(err) => {
				return fail(
					"open_image",
					errno_name(err.raw_os_error()),
					format!("cannot stat open image '{image_path}': {err}"),
					None,
					false,
				);
			},
		};
		if (img_st.st_mode & libc::S_IFMT) != libc::S_IFREG {
			return fail(
				"open_image",
				"EFTYPE",
				format!("'{image_path}' is not a regular file"),
				None,
				false,
			);
		}
		if !same_dev_and_ino(img_st.st_dev, img_st.st_ino, expected_dev, expected_ino) {
			return fail(
				"open_image",
				"ESTALE",
				format!("'{image_path}' does not match the expected image identity"),
				None,
				false,
			);
		}
		// Keep `img_fd` open for the full duration of this function so the inode stays pinned.
		let image_basename = basename_bytes(OsStr::new(image_path).as_bytes());
		let mount_point_clean = strip_trailing_slashes(mount_point);

		// Step 2: Open and pin `mount_point` (`O_DIRECTORY | O_NOFOLLOW`) before touching loop devices.
		let dir_fd = match open_fd(
			mount_point_clean,
			libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
		) {
			Ok(fd) => fd,
			Err(err) => {
				return fail(
					"open_mount_point",
					errno_name(err.raw_os_error()),
					format!("cannot open mount point '{mount_point}': {err}"),
					None,
					false,
				);
			},
		};
		let before_mnt_id = match read_mnt_id_of_fd(&dir_fd) {
			Ok(Some(id)) => id,
			Ok(None) => {
				return fail(
					"open_mount_point",
					"EIO",
					format!("could not read kernel mount ID for '{mount_point}'"),
					None,
					false,
				);
			},
			Err(err) => {
				return fail(
					"open_mount_point",
					errno_name(err.raw_os_error()),
					format!("cannot read /proc/self/fdinfo for '{mount_point}': {err}"),
					None,
					false,
				);
			},
		};
		let expected_target_os = match fs::read_link(format!("/proc/self/fd/{}", dir_fd.as_raw_fd()))
		{
			Ok(path) => path,
			Err(err) => {
				return fail(
					"open_mount_point",
					errno_name(err.raw_os_error()),
					format!("cannot resolve open mount point '{mount_point}': {err}"),
					None,
					false,
				);
			},
		};
		let expected_target_bytes = expected_target_os.as_os_str().as_bytes();
		if expected_target_bytes.is_empty() || expected_target_bytes.ends_with(b" (deleted)") {
			return fail(
				"open_mount_point",
				"ENOENT",
				format!("mount point '{mount_point}' was removed before mounting"),
				None,
				false,
			);
		}

		// Step 3: Pre-attach scan. Reuse a single verified whole-image RW autoclear loop if the
		// original loop remained held (for example in another mount namespace), and refuse
		// incompatible, duplicate, or unverified holders.
		let pre_scan =
			match scan_loops_for_image(expected_dev, expected_ino, image_basename, None, true) {
				Ok(matched) => matched,
				Err((code, msg)) => return fail("scan", code, msg, None, false),
			};

		// Step 4: Either reuse the single verified pinned loop descriptor, or allocate and
		// configure a fresh loop device from the pinned `img_fd`.
		let (mut guard, loop_num, loop_rdev) = match pre_scan {
			PreScanMatch::SingleReusable { lfd, loop_num, rdev } => {
				(ConfiguredLoopGuard::borrowed(lfd), loop_num, rdev)
			},
			PreScanMatch::None => {
				let mut configured: Option<(ConfiguredLoopGuard, u32, libc::dev_t)> = None;
				for _ in 0..MAX_ALLOC_ATTEMPTS {
					let (lfd, loop_num, rdev) = match acquire_free_loop_device() {
						Ok(found) => found,
						Err(AcquireError::FallbackEligible(code, msg)) => {
							return fail("loop_control", code, msg, None, true);
						},
						Err(AcquireError::Hard(code, msg)) => {
							return fail("loop_control", code, msg, None, false);
						},
					};
					let candidate_name = format!("loop{loop_num}");
					let candidate_path = format!("/dev/{candidate_name}");
					match configure_loop_from_fd(
						lfd,
						&img_fd,
						image_path,
						&candidate_name,
						&candidate_path,
						expected_dev,
						expected_ino,
					) {
						ConfigureAttempt::Configured(guard) => {
							configured = Some((guard, loop_num, rdev));
							break;
						},
						ConfigureAttempt::Busy => continue,
						ConfigureAttempt::FallbackEligible(code, msg) => {
							return fail("configure", code, msg, Some(candidate_path), true);
						},
						ConfigureAttempt::Hard(code, msg) => {
							return fail("configure", code, msg, Some(candidate_path), false);
						},
					}
				}
				let Some(found) = configured else {
					return fail(
						"loop_control",
						"EBUSY",
						"could not acquire a free loop device after repeated contention",
						None,
						false,
					);
				};
				found
			},
		};
		let loop_name = format!("loop{loop_num}");
		let loop_dev_path = format!("/dev/{loop_name}");
		let loop_maj_min = format!("{}:{}", libc::major(loop_rdev), libc::minor(loop_rdev));

		// Step 5: Verify held loop status + zero duplicate loops BEFORE calling `mount(2)`.
		let actual = match ioctl_get_status64(guard.fd()) {
			Ok(info) => info,
			Err(err) => {
				return fail(
					"verify",
					errno_name(err.raw_os_error()),
					format!("LOOP_GET_STATUS64 failed on {loop_dev_path}: {err}"),
					Some(loop_dev_path),
					false,
				);
			},
		};
		if !loop_info_matches_expected_rw_autoclear(&actual, expected_dev, expected_ino) {
			return fail(
				"verify",
				"ESTALE",
				format!(
					"loop device {loop_dev_path} did not confirm expected RW autoclear whole-image identity"
				),
				Some(loop_dev_path),
				false,
			);
		}
		if let Err((code, msg)) =
			scan_loops_for_image(expected_dev, expected_ino, image_basename, Some(&loop_name), false)
		{
			return fail("verify", code, msg, Some(loop_dev_path), false);
		}

		// Step 6: Mount the verified loop descriptor (`/proc/self/fd/<lfd>`) onto the pinned
		// mount-point descriptor (`/proc/self/fd/<dir_fd>`) so `mount(2)` re-resolves neither path.
		let proc_source = format!("/proc/self/fd/{}", guard.fd().as_raw_fd());
		let c_source = match CString::new(proc_source.as_str()) {
			Ok(s) => s,
			Err(_) => {
				return fail(
					"mount",
					"EINVAL",
					"invalid loop source descriptor",
					Some(loop_dev_path),
					false,
				);
			},
		};
		let proc_target = format!("/proc/self/fd/{}", dir_fd.as_raw_fd());
		let c_target = match CString::new(proc_target.as_str()) {
			Ok(s) => s,
			Err(_) => {
				return fail(
					"mount",
					"EINVAL",
					"invalid mount target descriptor",
					Some(loop_dev_path),
					false,
				);
			},
		};
		let c_fstype = c"xfs";
		let c_data = c"nouuid";
		let mount_flags: libc::c_ulong =
			(libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOATIME) as libc::c_ulong;

		// SAFETY: All C strings are NUL-terminated and live across `libc::mount`.
		let rc = unsafe {
			libc::mount(
				c_source.as_ptr(),
				c_target.as_ptr(),
				c_fstype.as_ptr(),
				mount_flags,
				c_data.as_ptr().cast(),
			)
		};
		if rc != 0 {
			let err = io::Error::last_os_error();
			// Dropping `guard` clears and closes `lfd` if we allocated it (and leaves borrowed loops alone).
			return fail(
				"mount",
				errno_name(err.raw_os_error()),
				format!("mount({loop_dev_path}, '{mount_point}', xfs): {err}"),
				Some(loop_dev_path),
				false,
			);
		}

		// `mount(2)` succeeded, so the XFS superblock now holds the loop with `LO_FLAGS_AUTOCLEAR`
		// armed. Disarm `LOOP_CLR_FD` on drop and never call blind `umount(mount_point)` if a
		// concurrent mount change happened.
		guard.disarm();

		// Step 7: Post-mount live verification while `lfd` is still open.
		let mounted_fd = match open_fd(
			mount_point_clean,
			libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
		) {
			Ok(fd) => fd,
			Err(err) => {
				return fail(
					"post_mount_changed",
					errno_name(err.raw_os_error()),
					format!(
						"the mount point changed after mount and could not be reopened to verify it ({err}), so Atomic did not unmount it"
					),
					Some(loop_dev_path),
					false,
				);
			},
		};
		let mounted_st = match fstat_fd(&mounted_fd) {
			Ok(st) => st,
			Err(err) => {
				return fail(
					"post_mount_changed",
					errno_name(err.raw_os_error()),
					format!(
						"could not stat the mounted worktree after mount ({err}), so Atomic did not unmount it"
					),
					Some(loop_dev_path),
					false,
				);
			},
		};
		let mounted_mnt_id = match read_mnt_id_of_fd(&mounted_fd) {
			Ok(Some(id)) => id,
			_ => {
				return fail(
					"post_mount_changed",
					"EIO",
					"could not read the live mount ID after mount, so Atomic did not unmount it",
					Some(loop_dev_path),
					false,
				);
			},
		};
		let mounted_target_os =
			fs::read_link(format!("/proc/self/fd/{}", mounted_fd.as_raw_fd())).ok();
		// Read raw bytes so an unrelated non-UTF-8 mount path elsewhere on the host cannot fail parsing.
		let mountinfo = fs::read("/proc/self/mountinfo").ok();
		let still_our_loop = ioctl_get_status64(guard.fd()).ok().is_some_and(|info| {
			loop_info_matches_expected_rw_autoclear(&info, expected_dev, expected_ino)
		});

		let live_matches = (mounted_st.st_mode & libc::S_IFMT) == libc::S_IFDIR
			&& mounted_st.st_dev == loop_rdev
			&& mounted_mnt_id != before_mnt_id
			&& mounted_target_os
				.as_ref()
				.is_some_and(|p| p.as_os_str().as_bytes() == expected_target_bytes)
			&& mountinfo.as_deref().is_some_and(|table| {
				mountinfo_has_verified_loop_mount(
					table,
					&mounted_mnt_id,
					&loop_maj_min,
					expected_target_bytes,
				)
			})
			&& still_our_loop;

		drop(mounted_fd);
		drop(dir_fd);
		drop(guard);
		drop(img_fd);

		if !live_matches {
			return fail(
				"post_mount_changed",
				"EIO",
				"the mount point changed during recovery mount, so Atomic did not unmount it",
				Some(loop_dev_path),
				false,
			);
		}

		ok(loop_dev_path)
	}

	#[cfg(test)]
	mod tests {
		use std::os::unix::fs::{MetadataExt, symlink};

		use super::*;

		#[test]
		fn parses_sysfs_loop_dev_and_loop_names() {
			assert_eq!(parse_sysfs_loop_dev("7:0\n"), Some((7, 0)));
			assert_eq!(parse_sysfs_loop_dev("7:128"), Some((7, 128)));
			assert_eq!(parse_sysfs_loop_dev("8:0\n"), None);
			assert_eq!(parse_sysfs_loop_dev("not-a-dev"), None);
			assert_eq!(parse_loop_number("loop0"), Some(0));
			assert_eq!(parse_loop_number("loop42"), Some(42));
			assert_eq!(parse_loop_number("loop"), None);
			assert_eq!(parse_loop_number("loop0p1"), None);
			assert_eq!(parse_loop_number("sda"), None);
		}

		#[test]
		fn validates_loop_control_character_device_type_and_dev_number() {
			let good_rdev = libc::makedev(MISC_MAJOR, LOOP_CTRL_MINOR);
			assert!(
				verify_loop_control_stat(libc::S_IFCHR | 0o660, good_rdev, Some("10:237\n")).is_ok()
			);
			assert!(verify_loop_control_stat(libc::S_IFCHR | 0o660, good_rdev, None).is_ok());
			// Regular file or block device at /dev/loop-control -> rejected.
			assert!(
				verify_loop_control_stat(libc::S_IFREG | 0o600, good_rdev, Some("10:237\n")).is_err()
			);
			assert!(
				verify_loop_control_stat(libc::S_IFBLK | 0o660, good_rdev, Some("10:237\n")).is_err()
			);
			// Wrong minor / wrong major -> rejected.
			assert!(
				verify_loop_control_stat(
					libc::S_IFCHR | 0o660,
					libc::makedev(MISC_MAJOR, 1),
					Some("10:237\n")
				)
				.is_err()
			);
			assert!(
				verify_loop_control_stat(libc::S_IFCHR | 0o660, libc::makedev(1, 3), None).is_err()
			);
			// Non-misc major in sysfs -> rejected.
			assert!(
				verify_loop_control_stat(libc::S_IFCHR | 0o660, good_rdev, Some("7:237\n")).is_err()
			);
		}

		#[test]
		fn hidden_backing_file_preserves_whitespace_and_deleted_suffix() {
			assert!(!hidden_backing_file_blocks_image(b"/host/other/snap.img\n", b"worktree.img"));
			assert!(hidden_backing_file_blocks_image(b"/host/other/worktree.img\n", b"worktree.img"));
			assert!(hidden_backing_file_blocks_image(
				b"/host/other/worktree.img (deleted)\n",
				b"worktree.img"
			));
			assert!(hidden_backing_file_blocks_image(
				b"/host/other/worktree.img (deleted)\n",
				b"worktree.img (deleted)"
			));
			assert!(hidden_backing_file_blocks_image(
				b"/host/other/worktree.img \n",
				b"worktree.img "
			));
			assert!(!hidden_backing_file_blocks_image(
				b"/host/other/worktree.img \n",
				b"worktree.img"
			));
			assert!(hidden_backing_file_blocks_image(b"\n", b"worktree.img"));
			assert!(hidden_backing_file_blocks_image(b"", b"worktree.img"));
		}

		#[test]
		fn sysfs_unbound_check_rejects_transitional_rundown_loops() {
			let dir = std::env::temp_dir()
				.join(format!("atomic-linux-loop-unbound-test-{}", std::process::id()));
			let _ = fs::remove_dir_all(&dir);
			fs::create_dir_all(dir.join("loop0/loop")).unwrap();
			// Missing backing_file + size "0" -> genuinely unbound.
			fs::write(dir.join("loop0/size"), "0\n").unwrap();
			assert!(is_sysfs_loop_unbound_at(&dir, "loop0"));

			// Missing backing_file + non-zero size (mid-rundown/configure) -> NOT unbound!
			fs::write(dir.join("loop0/size"), "65536\n").unwrap();
			assert!(!is_sysfs_loop_unbound_at(&dir, "loop0"));

			// Present backing_file + size "0" (transitional) -> NOT unbound!
			fs::write(dir.join("loop0/size"), "0\n").unwrap();
			fs::write(dir.join("loop0/loop/backing_file"), "/tmp/worktree.img\n").unwrap();
			assert!(!is_sysfs_loop_unbound_at(&dir, "loop0"));

			// Entire loop0 gone from sysfs -> unbound.
			fs::remove_dir_all(dir.join("loop0")).unwrap();
			assert!(is_sysfs_loop_unbound_at(&dir, "loop0"));
			let _ = fs::remove_dir_all(&dir);
		}

		#[test]
		fn verifies_loop_info_geometry_flags_and_identity() {
			let dev = libc::makedev(259, 300) as u64;
			let ino = 987_654_321u64;
			let good = LoopInfo64 {
				lo_device: dev,
				lo_inode: ino,
				lo_offset: 0,
				lo_sizelimit: 0,
				lo_flags: LO_FLAGS_AUTOCLEAR,
				..LoopInfo64::default()
			};
			assert!(loop_info_matches_expected_rw_autoclear(&good, dev, ino));
			assert!(!loop_info_matches_expected_rw_autoclear(
				&LoopInfo64 { lo_flags: 0, ..good },
				dev,
				ino
			));
			assert!(!loop_info_matches_expected_rw_autoclear(
				&LoopInfo64 { lo_flags: LO_FLAGS_AUTOCLEAR | LO_FLAGS_READ_ONLY, ..good },
				dev,
				ino
			));
			assert!(!loop_info_matches_expected_rw_autoclear(
				&LoopInfo64 { lo_offset: 4096, ..good },
				dev,
				ino
			));
			assert!(!loop_info_matches_expected_rw_autoclear(
				&LoopInfo64 { lo_sizelimit: 1_048_576, ..good },
				dev,
				ino
			));
			assert!(!loop_info_matches_expected_rw_autoclear(
				&LoopInfo64 { lo_inode: ino + 1, ..good },
				dev,
				ino
			));
		}

		#[test]
		fn parses_fdinfo_and_matches_byte_mountinfo_with_non_utf8_and_reversed_rows() {
			assert_eq!(
				parse_fdinfo_mnt_id("pos:\t0\nflags:\t02004000\nmnt_id:\t400\n"),
				Some("400".into())
			);
			assert_eq!(parse_fdinfo_mnt_id("pos:\t0\n"), None);

			// Includes:
			// 1. An unrelated row with raw invalid UTF-8 bytes in its mount path.
			// 2. Reversed stack order: topmost mount 400 (7:3, source /proc/self/fd/5) BEFORE lower 500 (7:9).
			let mut table = Vec::new();
			table.extend_from_slice(b"21 1 8:1 / / rw - ext4 /dev/sda1 rw\n");
			table.extend_from_slice(b"99 21 8:2 / /mnt/nonutf8-\xff\xfe-dir rw - ext4 /dev/sdb1 rw\n");
			table.extend_from_slice(
				b"400 500 7:3 / /tmp/my\\040wt rw,nosuid,nodev,noatime - xfs /proc/self/fd/5 rw,nouuid\n",
			);
			table.extend_from_slice(b"500 21 7:9 / /tmp/my\\040wt rw - xfs /dev/loop9 rw\n");
			table.extend_from_slice(
				b"600 21 7:4 / /tmp/ro\\040wt ro,nosuid,nodev - xfs /proc/self/fd/6 ro,nouuid\n",
			);
			assert!(mountinfo_has_verified_loop_mount(&table, "400", "7:3", b"/tmp/my wt"));
			assert!(!mountinfo_has_verified_loop_mount(&table, "400", "7:9", b"/tmp/my wt"));
			assert!(!mountinfo_has_verified_loop_mount(&table, "500", "7:3", b"/tmp/my wt"));
			assert!(!mountinfo_has_verified_loop_mount(&table, "400", "7:3", b"/tmp/other"));
			assert!(!mountinfo_has_verified_loop_mount(&table, "600", "7:4", b"/tmp/ro wt"));
		}

		#[test]
		fn refuses_stale_identity_symlinks_fifos_and_missing_paths_before_loop_ioctls() {
			let dir = std::env::temp_dir()
				.join(format!("atomic-linux-loop-mount-test-{}", std::process::id()));
			let _ = fs::remove_dir_all(&dir);
			fs::create_dir_all(&dir).unwrap();
			let img = dir.join("worktree.img");
			let mnt = dir.join("wt");
			fs::write(&img, b"xfs-placeholder").unwrap();
			fs::create_dir(&mnt).unwrap();
			let meta = fs::metadata(&img).unwrap();

			// Wrong inode -> ESTALE at open_image before touching /dev/loop-control.
			let stale = mount_verified(
				img.to_str().unwrap(),
				mnt.to_str().unwrap(),
				meta.dev(),
				meta.ino().wrapping_add(1),
			);
			assert!(!stale.mounted);
			assert_eq!(stale.stage.as_deref(), Some("open_image"));
			assert_eq!(stale.code.as_deref(), Some("ESTALE"));
			assert!(!stale.fallback_eligible);

			// Symlink at image path -> ELOOP at open_image.
			let link = dir.join("link.img");
			symlink(&img, &link).unwrap();
			let sym =
				mount_verified(link.to_str().unwrap(), mnt.to_str().unwrap(), meta.dev(), meta.ino());
			assert!(!sym.mounted);
			assert_eq!(sym.stage.as_deref(), Some("open_image"));
			assert_eq!(sym.code.as_deref(), Some("ELOOP"));
			assert!(!sym.fallback_eligible);

			// Named pipe at image path -> ENXIO or EFTYPE immediately (never blocks on O_NONBLOCK).
			let pipe = dir.join("fifo.img");
			let c_pipe = CString::new(pipe.as_os_str().as_bytes()).unwrap();
			// SAFETY: `c_pipe` is NUL-terminated.
			assert_eq!(unsafe { libc::mkfifo(c_pipe.as_ptr(), 0o600) }, 0);
			let fifo_res =
				mount_verified(pipe.to_str().unwrap(), mnt.to_str().unwrap(), meta.dev(), meta.ino());
			assert!(!fifo_res.mounted);
			assert_eq!(fifo_res.stage.as_deref(), Some("open_image"));
			assert!(
				matches!(fifo_res.code.as_deref(), Some("ENXIO" | "EFTYPE")),
				"expected ENXIO or EFTYPE for O_RDWR|O_NONBLOCK FIFO, got {:?}",
				fifo_res.code
			);
			assert!(!fifo_res.fallback_eligible);

			// Directory at image path -> EISDIR at open_image.
			let dir_res =
				mount_verified(mnt.to_str().unwrap(), mnt.to_str().unwrap(), meta.dev(), meta.ino());
			assert!(!dir_res.mounted);
			assert_eq!(dir_res.stage.as_deref(), Some("open_image"));
			assert_eq!(dir_res.code.as_deref(), Some("EISDIR"));
			assert!(!dir_res.fallback_eligible);

			// Symlink at mount point (including trailing slash!) -> refused before touching loop devices.
			let mnt_link = dir.join("wt-link");
			symlink(&mnt, &mnt_link).unwrap();
			for candidate in
				[mnt_link.to_str().unwrap().to_string(), format!("{}/", mnt_link.to_str().unwrap())]
			{
				let mnt_sym_res =
					mount_verified(img.to_str().unwrap(), &candidate, meta.dev(), meta.ino());
				assert!(!mnt_sym_res.mounted);
				assert_eq!(mnt_sym_res.stage.as_deref(), Some("open_mount_point"));
				assert!(
					matches!(mnt_sym_res.code.as_deref(), Some("ELOOP" | "ENOTDIR")),
					"expected ELOOP or ENOTDIR for symlink mount point '{candidate}', got {:?}",
					mnt_sym_res.code
				);
				assert!(!mnt_sym_res.fallback_eligible);
			}

			// Regular file at mount point -> ENOTDIR at open_mount_point.
			let mnt_file_res =
				mount_verified(img.to_str().unwrap(), img.to_str().unwrap(), meta.dev(), meta.ino());
			assert!(!mnt_file_res.mounted);
			assert_eq!(mnt_file_res.stage.as_deref(), Some("open_mount_point"));
			assert_eq!(mnt_file_res.code.as_deref(), Some("ENOTDIR"));
			assert!(!mnt_file_res.fallback_eligible);

			let _ = fs::remove_dir_all(&dir);
		}

		#[test]
		fn kernel_pre_5_8_fallback_checks_and_reports_loop_clr_fd_truthfully() {
			let dev = libc::makedev(9, 0) as u64;
			let ino = 1001u64;
			struct FakeOps {
				configure_err: Option<i32>,
				set_fd_err: Option<i32>,
				set_status_err: Option<i32>,
				clr_fd_err: Option<i32>,
				post_clr_status: Result<LoopInfo64, i32>,
				sysfs_unbound: bool,
				cleared: usize,
				configured_flags: Option<u32>,
				set_status_flags: Option<u32>,
			}
			impl LoopConfigureOps for FakeOps {
				fn loop_configure(&mut self, cfg: &LoopConfig) -> io::Result<()> {
					self.configured_flags = Some(cfg.info.lo_flags);
					match self.configure_err {
						Some(e) => Err(io::Error::from_raw_os_error(e)),
						None => Ok(()),
					}
				}
				fn loop_set_fd(&mut self, _img_fd: libc::c_int) -> io::Result<()> {
					match self.set_fd_err {
						Some(e) => Err(io::Error::from_raw_os_error(e)),
						None => Ok(()),
					}
				}
				fn loop_set_status64(&mut self, info: &LoopInfo64) -> io::Result<()> {
					self.set_status_flags = Some(info.lo_flags);
					match self.set_status_err {
						Some(e) => Err(io::Error::from_raw_os_error(e)),
						None => Ok(()),
					}
				}
				fn loop_clr_fd(&mut self) -> io::Result<()> {
					self.cleared += 1;
					match self.clr_fd_err {
						Some(e) => Err(io::Error::from_raw_os_error(e)),
						None => Ok(()),
					}
				}
				fn loop_get_status64(&mut self) -> io::Result<LoopInfo64> {
					match self.post_clr_status {
						Ok(info) => Ok(info),
						Err(e) => Err(io::Error::from_raw_os_error(e)),
					}
				}
				fn is_sysfs_unbound(&mut self) -> bool {
					self.sysfs_unbound
				}
			}

			// 1. Modern kernel: LOOP_CONFIGURE succeeds with LO_FLAGS_AUTOCLEAR.
			let mut modern = FakeOps {
				configure_err: None,
				set_fd_err: None,
				set_status_err: None,
				clr_fd_err: None,
				post_clr_status: Err(libc::ENXIO),
				sysfs_unbound: true,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert_eq!(
				configure_loop_with_ops(
					&mut modern,
					9,
					"/worktrees/a/worktree.img",
					"/dev/loop4",
					dev,
					ino
				),
				ConfigureOutcome::Configured
			);
			assert_eq!(modern.configured_flags, Some(LO_FLAGS_AUTOCLEAR));
			assert_eq!(modern.set_status_flags, None);
			assert_eq!(modern.cleared, 0);

			// 2. Kernel <5.8 (ENOTTY on LOOP_CONFIGURE): falls back to LOOP_SET_FD + LOOP_SET_STATUS64.
			let mut old_ok = FakeOps {
				configure_err: Some(libc::ENOTTY),
				set_fd_err: None,
				set_status_err: None,
				clr_fd_err: None,
				post_clr_status: Err(libc::ENXIO),
				sysfs_unbound: true,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert_eq!(
				configure_loop_with_ops(
					&mut old_ok,
					9,
					"/worktrees/a/worktree.img",
					"/dev/loop4",
					dev,
					ino
				),
				ConfigureOutcome::Configured
			);
			assert_eq!(old_ok.set_status_flags, Some(LO_FLAGS_AUTOCLEAR));
			assert_eq!(old_ok.cleared, 0);

			// 3. Kernel <5.8 where LOOP_SET_STATUS64 fails AND LOOP_CLR_FD + ENXIO + sysfs confirm clear.
			let mut old_fail_cleared = FakeOps {
				configure_err: Some(libc::EINVAL),
				set_fd_err: None,
				set_status_err: Some(libc::EIO),
				clr_fd_err: None,
				post_clr_status: Err(libc::ENXIO),
				sysfs_unbound: true,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			match configure_loop_with_ops(
				&mut old_fail_cleared,
				9,
				"/worktrees/a/worktree.img",
				"/dev/loop4",
				dev,
				ino,
			) {
				ConfigureOutcome::Hard("EIO", msg) => {
					assert!(msg.contains("(loop cleared)"), "expected confirmed clear, got: {msg}");
				},
				other => panic!("unexpected outcome: {other:?}"),
			}
			assert_eq!(old_fail_cleared.cleared, 1);

			// 3b. Kernel <5.8 where LOOP_CLR_FD returns Ok and LOOP_GET_STATUS64 returns ENXIO, but sysfs
			// still shows active state (mid-rundown) -> MUST NOT claim "(loop cleared)" on ENXIO alone!
			let mut old_fail_enxio_active = FakeOps {
				configure_err: Some(libc::EINVAL),
				set_fd_err: None,
				set_status_err: Some(libc::EIO),
				clr_fd_err: None,
				post_clr_status: Err(libc::ENXIO),
				sysfs_unbound: false,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			match configure_loop_with_ops(
				&mut old_fail_enxio_active,
				9,
				"/worktrees/a/worktree.img",
				"/dev/loop4",
				dev,
				ino,
			) {
				ConfigureOutcome::Hard("EIO", msg) => {
					assert!(
						!msg.contains("(loop cleared)"),
						"must not claim cleared on ENXIO alone: {msg}"
					);
					assert!(msg.contains("/dev/loop4"));
					assert!(msg.contains("not yet confirmed"));
				},
				other => panic!("unexpected outcome: {other:?}"),
			}
			assert_eq!(old_fail_enxio_active.cleared, 1);

			// 4. Kernel <5.8 where LOOP_SET_STATUS64 fails AND LOOP_CLR_FD fails (EBUSY) ->
			// MUST NOT claim "(loop cleared)"; must name /dev/loop4 and say may still be attached!
			let mut old_fail_unclear = FakeOps {
				configure_err: Some(libc::EINVAL),
				set_fd_err: None,
				set_status_err: Some(libc::EIO),
				clr_fd_err: Some(libc::EBUSY),
				post_clr_status: Err(libc::ENXIO),
				sysfs_unbound: false,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			match configure_loop_with_ops(
				&mut old_fail_unclear,
				9,
				"/worktrees/a/worktree.img",
				"/dev/loop4",
				dev,
				ino,
			) {
				ConfigureOutcome::Hard("EIO", msg) => {
					assert!(!msg.contains("(loop cleared)"), "must not falsely claim cleared: {msg}");
					assert!(msg.contains("/dev/loop4"), "must name device: {msg}");
					assert!(msg.contains("may still be attached"), "must warn still attached: {msg}");
				},
				other => panic!("unexpected outcome: {other:?}"),
			}
			assert_eq!(old_fail_unclear.cleared, 1);

			// 5. Kernel <5.8 where LOOP_CLR_FD returned Ok, but LOOP_GET_STATUS64 still reports our backing ->
			// MUST NOT claim "(loop cleared)"!
			let mut old_fail_still_bound = FakeOps {
				configure_err: Some(libc::EINVAL),
				set_fd_err: None,
				set_status_err: Some(libc::EIO),
				clr_fd_err: None,
				post_clr_status: Ok(LoopInfo64 {
					lo_device: dev,
					lo_inode: ino,
					..LoopInfo64::default()
				}),
				sysfs_unbound: false,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			match configure_loop_with_ops(
				&mut old_fail_still_bound,
				9,
				"/worktrees/a/worktree.img",
				"/dev/loop4",
				dev,
				ino,
			) {
				ConfigureOutcome::Hard("EIO", msg) => {
					assert!(!msg.contains("(loop cleared)"), "must not falsely claim cleared: {msg}");
					assert!(msg.contains("/dev/loop4"));
					assert!(msg.contains("may still be attached"));
				},
				other => panic!("unexpected outcome: {other:?}"),
			}

			// 5b. Kernel <5.8 where LOOP_CLR_FD returned Ok, but LOOP_GET_STATUS64 returned zeroed/malformed
			// status (lo_device=0, lo_inode=0) -> MUST NOT accept as rebound or claim "(loop cleared)"!
			let mut old_fail_zero_status = FakeOps {
				configure_err: Some(libc::EINVAL),
				set_fd_err: None,
				set_status_err: Some(libc::EIO),
				clr_fd_err: None,
				post_clr_status: Ok(LoopInfo64::default()),
				sysfs_unbound: false,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			match configure_loop_with_ops(
				&mut old_fail_zero_status,
				9,
				"/worktrees/a/worktree.img",
				"/dev/loop4",
				dev,
				ino,
			) {
				ConfigureOutcome::Hard("EIO", msg) => {
					assert!(!msg.contains("(loop cleared)"), "must not accept zeroed status: {msg}");
					assert!(msg.contains("/dev/loop4"));
					assert!(msg.contains("may still be attached"));
				},
				other => panic!("unexpected outcome: {other:?}"),
			}

			// 6. LOOP_SET_FD returns EBUSY -> retries loop allocation without calling LOOP_CLR_FD.
			let mut old_busy = FakeOps {
				configure_err: Some(libc::ENOTTY),
				set_fd_err: Some(libc::EBUSY),
				set_status_err: None,
				clr_fd_err: None,
				post_clr_status: Err(libc::ENXIO),
				sysfs_unbound: true,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert_eq!(
				configure_loop_with_ops(
					&mut old_busy,
					9,
					"/worktrees/a/worktree.img",
					"/dev/loop4",
					dev,
					ino
				),
				ConfigureOutcome::Busy
			);
			assert_eq!(old_busy.cleared, 0);

			// 7. LOOP_SET_FD unsupported (ENOSYS) -> fallbackEligible so caller runs direct mount -o loop.
			let mut unsup = FakeOps {
				configure_err: Some(libc::ENOSYS),
				set_fd_err: Some(libc::ENOSYS),
				set_status_err: None,
				clr_fd_err: None,
				post_clr_status: Err(libc::ENXIO),
				sysfs_unbound: true,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert!(matches!(
				configure_loop_with_ops(
					&mut unsup,
					9,
					"/worktrees/a/worktree.img",
					"/dev/loop4",
					dev,
					ino
				),
				ConfigureOutcome::FallbackEligible("ENOSYS", _)
			));
		}
	}
}
