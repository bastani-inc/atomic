//! Verified Linux loop-device attachment and XFS mount by pinned file descriptor.
//!
//! When a Linux release save detaches a worktree image and then needs to mount it again after a
//! failed diff, upload, or publication, attaching the loop device from an already-verified file
//! descriptor (`LOOP_CONFIGURE` with `LO_FLAGS_AUTOCLEAR`, `offset = 0`, `sizelimit = 0`, RW; or
//! `LOOP_SET_FD` + `LOOP_SET_STATUS64` on kernels older than 5.8) avoids reopening the image path
//! inside `mount -o loop`. The mount target is also pinned via `O_DIRECTORY | O_NOFOLLOW` and
//! mounted through `/proc/self/fd/<dir_fd>`, then confirmed via live `st_dev`, kernel `mnt_id`,
//! and `/proc/self/mountinfo` while the loop descriptor remains open.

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
	/// `true` only when the verified file descriptor was attached with `LO_FLAGS_AUTOCLEAR`
	/// (`offset = 0`, `sizelimit = 0`, read-write), verified with zero duplicate loops, mounted
	/// onto `mountPoint`, and confirmed by live `st_dev`, kernel `mnt_id`, and `/proc/self/mountinfo`.
	pub mounted: bool,
	/// POSIX error code name when `mounted` is `false` (for example `ESTALE`, `ELOOP`, `EFTYPE`,
	/// `ENOENT`, `ENODEV`, `EEXIST`, `EBUSY`, `EACCES`, `EPERM`, `ENOSYS`, `EINVAL`, `EIO`).
	pub code: Option<String>,
	/// Pipeline stage where a failure occurred (`open_image`, `scan`, `open_mount_point`,
	/// `loop_control`, `configure`, `verify`, `mount`, `post_mount_changed`, `unsupported`).
	pub stage: Option<String>,
	/// Human-readable diagnostic when `mounted` is `false`.
	pub message: Option<String>,
	/// Loop block device path (`/dev/loopN`) when mounted or identified during a post-mount check.
	pub loop_device: Option<String>,
	/// `true` when the caller may fall back to direct `mount -o loop` plus post-mount verification
	/// (for example off Linux or in a privileged environment with no `/dev/loop-control` and no
	/// usable visible `/dev/loopN` node).
	pub fallback_eligible: bool,
}

/// Attaches a verified Linux worktree disk image by pinned file descriptor (`LOOP_CONFIGURE` with
/// `LO_FLAGS_AUTOCLEAR`, `offset = 0`, `sizelimit = 0`, read-write) and mounts it read-write as XFS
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

	/// Decides whether an active host loop device whose `/dev/loopN` node is absent (as in a
	/// selected-device container) could hold `image_basename`. Strips only a single trailing `\n`
	/// so significant filename whitespace is preserved, and checks both the raw path and a
	/// kernel-appended ` (deleted)` suffix.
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

	pub(super) fn parse_sysfs_loop_dev(raw: &str) -> Option<(u32, u32)> {
		let trimmed = raw.trim();
		let (maj, min) = trimmed.split_once(':')?;
		let major = maj.parse::<u32>().ok()?;
		let minor = min.parse::<u32>().ok()?;
		if major != LOOP_MAJOR {
			return None;
		}
		Some((major, minor))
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

	pub(super) fn unescape_mountinfo_field(field: &str) -> Vec<u8> {
		let bytes = field.as_bytes();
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

	/// Confirms that `/proc/self/mountinfo` contains an exact row with mount ID `mnt_id`,
	/// unescaped mount point `target_path`, filesystem type `"xfs"`, and source `loop_dev_path`.
	/// Does not depend on mountinfo row ordering.
	pub(super) fn mountinfo_has_verified_loop_mount(
		mountinfo: &str,
		mnt_id: &str,
		target_path: &[u8],
		loop_dev_path: &[u8],
	) -> bool {
		for line in mountinfo.lines() {
			let Some((left, right)) = line.split_once(" - ") else {
				continue;
			};
			let mut left_fields = left.split(' ');
			let Some(id) = left_fields.next() else {
				continue;
			};
			if id != mnt_id {
				continue;
			}
			// fields: [0]=mnt_id [1]=parent [2]=maj:min [3]=root [4]=mount_point
			let Some(raw_target) = left_fields.nth(3) else {
				continue;
			};
			if unescape_mountinfo_field(raw_target) != target_path {
				continue;
			}
			let mut right_fields = right.split(' ');
			let Some(fstype) = right_fields.next() else {
				continue;
			};
			let Some(raw_source) = right_fields.next() else {
				continue;
			};
			if fstype == "xfs" && unescape_mountinfo_field(raw_source) == loop_dev_path {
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

	fn lstat_path(path: &str) -> io::Result<libc::stat> {
		let c_path = CString::new(path)
			.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL byte"))?;
		// SAFETY: `libc::stat` is plain C data.
		let mut st: libc::stat = unsafe { std::mem::zeroed() };
		// SAFETY: `c_path` is NUL-terminated and `st` is writable.
		if unsafe { libc::lstat(c_path.as_ptr(), &mut st) } != 0 {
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

	fn clear_loop_fd_retrying(lfd: &OwnedFd) {
		for _ in 0..8 {
			// SAFETY: `lfd` is an open loop block device fd; `LOOP_CLR_FD` takes 0.
			let rc = unsafe { libc::ioctl(lfd.as_raw_fd(), LOOP_CLR_FD, 0 as libc::c_int) };
			if rc == 0 {
				return;
			}
			let err = io::Error::last_os_error();
			if err.kind() != io::ErrorKind::Interrupted {
				return;
			}
		}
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

	/// Scans `/sys/block/loop*` (excluding `skip_loop`) to confirm no other loop device currently
	/// backs `(expected_dev, expected_ino)`. In selected-device containers where another host loop's
	/// `/dev/loopN` node is missing (`ENOENT`), fails closed unless sysfs proves it is unbound or
	/// names a different backing-file basename.
	fn scan_other_loops_for_image(
		expected_dev: u64,
		expected_ino: u64,
		image_basename: &[u8],
		skip_loop: Option<&str>,
	) -> Result<(), (&'static str, String)> {
		let entries = fs::read_dir("/sys/block").map_err(|err| {
			(errno_name(err.raw_os_error()), format!("failed to read /sys/block: {err}"))
		})?;
		for entry_res in entries {
			let entry = match entry_res {
				Ok(e) => e,
				Err(err) => {
					return Err((
						errno_name(err.raw_os_error()),
						format!("failed reading /sys/block entry: {err}"),
					));
				},
			};
			let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
				continue;
			};
			if parse_loop_number(&name).is_none() || skip_loop == Some(name.as_str()) {
				continue;
			}
			let expected_rdev = match read_sysfs_loop_rdev(&name) {
				Ok(Some(rdev)) => rdev,
				Ok(None) => continue,
				Err(err) => {
					return Err((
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
						(errno_name(err.raw_os_error()), format!("fstat {dev_path} failed: {err}"))
					})?;
					if (st.st_mode & libc::S_IFMT) != libc::S_IFBLK || st.st_rdev != expected_rdev {
						return Err((
							"EIO",
							format!("{dev_path} does not match kernel loop device /sys/block/{name}/dev"),
						));
					}
					match ioctl_get_status64(&lfd) {
						Ok(info) => {
							if loop_info_matches_backing(&info, expected_dev, expected_ino) {
								return Err((
									"EEXIST",
									format!("loop device {dev_path} already backs this image"),
								));
							}
						},
						Err(err) if err.raw_os_error() == Some(libc::ENXIO) => continue,
						Err(err) => {
							return Err((
								errno_name(err.raw_os_error()),
								format!("LOOP_GET_STATUS64 on {dev_path} failed: {err}"),
							));
						},
					}
				},
				Err(err) if matches!(err.raw_os_error(), Some(libc::ENOENT | libc::ENXIO)) => {
					let backing_path = format!("/sys/block/{name}/loop/backing_file");
					match fs::read(&backing_path) {
						Ok(raw) => {
							if hidden_backing_file_blocks_image(&raw, image_basename) {
								return Err((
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
							let size_path = format!("/sys/block/{name}/size");
							match fs::read_to_string(&size_path) {
								Ok(size) if size.trim() == "0" => continue,
								Err(size_err)
									if matches!(
										size_err.raw_os_error(),
										Some(libc::ENOENT | libc::ENODEV)
									) =>
								{
									continue;
								},
								_ => {
									return Err((
										"EBUSY",
										format!(
											"host loop device {name} is active without a /dev node and cannot be ruled out"
										),
									));
								},
							}
						},
						Err(read_err) => {
							return Err((
								errno_name(read_err.raw_os_error()),
								format!("cannot read {backing_path}: {read_err}"),
							));
						},
					}
				},
				Err(err) => {
					return Err((
						errno_name(err.raw_os_error()),
						format!("cannot open {dev_path} to inspect loop devices: {err}"),
					));
				},
			}
		}
		Ok(())
	}

	enum AcquireError {
		FallbackEligible(&'static str, String),
		Hard(&'static str, String),
	}

	fn acquire_free_loop_device() -> Result<(OwnedFd, u32, libc::dev_t), AcquireError> {
		match open_fd("/dev/loop-control", libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC) {
			Ok(ctrl_fd) => {
				let num = loop {
					// SAFETY: `ctrl_fd` is an open `/dev/loop-control` fd; `LOOP_CTL_GET_FREE` takes no args.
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
				Err(err) if err.raw_os_error() == Some(libc::ENXIO) => return Ok((lfd, num, rdev)),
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

	/// RAII guard for a loop device we attached: if dropped before `disarm()`, issues `LOOP_CLR_FD`
	/// before closing `lfd` so even an error on the kernel `< 5.8` path never leaks a loop device.
	struct ConfiguredLoopGuard {
		lfd: OwnedFd,
		disarmed: bool,
	}

	impl ConfiguredLoopGuard {
		fn new(lfd: OwnedFd) -> Self {
			Self { lfd, disarmed: false }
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
			if !self.disarmed {
				clear_loop_fd_retrying(&self.lfd);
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
		fn loop_clr_fd(&mut self);
	}

	struct KernelLoopOps<'a> {
		lfd: &'a OwnedFd,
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
				// SAFETY: `self.lfd` is an open loop block device fd; `LOOP_SET_FD` takes `img_fd` by value.
				let rc = unsafe { libc::ioctl(self.lfd.as_raw_fd(), LOOP_SET_FD, img_fd) };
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
			loop {
				// SAFETY: `self.lfd` is an open loop block device fd and `info` is valid.
				let rc = unsafe { libc::ioctl(self.lfd.as_raw_fd(), LOOP_SET_STATUS64, info) };
				if rc == 0 {
					return Ok(());
				}
				let err = io::Error::last_os_error();
				if err.kind() != io::ErrorKind::Interrupted {
					return Err(err);
				}
			}
		}

		fn loop_clr_fd(&mut self) {
			clear_loop_fd_retrying(self.lfd);
		}
	}

	#[derive(Debug, PartialEq, Eq)]
	pub(super) enum ConfigureOutcome {
		Configured,
		Busy,
		FallbackEligible(&'static str, String),
		Hard(&'static str, String),
	}

	/// Runs `LOOP_CONFIGURE`, falling back to `LOOP_SET_FD` + `LOOP_SET_STATUS64` on kernels older
	/// than 5.8 (`EINVAL | ENOTTY | ENOSYS`). Calls `LOOP_CLR_FD` synchronously if
	/// `LOOP_SET_STATUS64` fails so a loop device is never left attached without `LO_FLAGS_AUTOCLEAR`.
	pub(super) fn configure_loop_with_ops<O: LoopConfigureOps>(
		ops: &mut O,
		img_fd: libc::c_int,
		image_path: &str,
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
					format!("LOOP_CONFIGURE failed: {err}"),
				);
			},
		}

		match ops.loop_set_fd(img_fd) {
			Ok(()) => {},
			Err(err) if err.raw_os_error() == Some(libc::EBUSY) => return ConfigureOutcome::Busy,
			Err(err) if matches!(err.raw_os_error(), Some(libc::ENOSYS | libc::ENOTTY)) => {
				return ConfigureOutcome::FallbackEligible(
					"ENOSYS",
					format!("LOOP_SET_FD unsupported: {err}"),
				);
			},
			Err(err) => {
				return ConfigureOutcome::Hard(
					errno_name(err.raw_os_error()),
					format!("LOOP_SET_FD failed: {err}"),
				);
			},
		}

		match ops.loop_set_status64(&info) {
			Ok(()) => ConfigureOutcome::Configured,
			Err(err) => {
				ops.loop_clr_fd();
				ConfigureOutcome::Hard(
					errno_name(err.raw_os_error()),
					format!("LOOP_SET_STATUS64 failed (loop cleared): {err}"),
				)
			},
		}
	}

	fn configure_loop_from_fd(lfd: OwnedFd, img_fd: &OwnedFd, image_path: &str) -> ConfigureAttempt {
		let outcome = {
			let mut ops = KernelLoopOps { lfd: &lfd };
			configure_loop_with_ops(&mut ops, img_fd.as_raw_fd(), image_path)
		};
		match outcome {
			ConfigureOutcome::Configured => {
				ConfigureAttempt::Configured(ConfiguredLoopGuard::new(lfd))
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

		// Step 3: Pre-attach scan ensuring no existing loop device already backs this image.
		if let Err((code, msg)) =
			scan_other_loops_for_image(expected_dev, expected_ino, image_basename, None)
		{
			return fail("scan", code, msg, None, false);
		}

		// Step 4: Acquire a free loop device and configure it from the pinned `img_fd`.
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
			match configure_loop_from_fd(lfd, &img_fd, image_path) {
				ConfigureAttempt::Configured(guard) => {
					configured = Some((guard, loop_num, rdev));
					break;
				},
				ConfigureAttempt::Busy => continue,
				ConfigureAttempt::FallbackEligible(code, msg) => {
					return fail("configure", code, msg, None, true);
				},
				ConfigureAttempt::Hard(code, msg) => {
					return fail("configure", code, msg, None, false);
				},
			}
		}
		let Some((mut guard, loop_num, loop_rdev)) = configured else {
			return fail(
				"loop_control",
				"EBUSY",
				"could not acquire a free loop device after repeated contention",
				None,
				false,
			);
		};
		let loop_name = format!("loop{loop_num}");
		let loop_dev_path = format!("/dev/{loop_name}");

		// Step 5: Verify configured loop status + zero duplicate loops BEFORE calling `mount(2)`.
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
					"configured {loop_dev_path} did not confirm expected RW autoclear whole-image identity"
				),
				Some(loop_dev_path),
				false,
			);
		}
		if let Err((code, msg)) =
			scan_other_loops_for_image(expected_dev, expected_ino, image_basename, Some(&loop_name))
		{
			return fail("verify", code, msg, Some(loop_dev_path), false);
		}
		match lstat_path(&loop_dev_path) {
			Ok(st) if (st.st_mode & libc::S_IFMT) == libc::S_IFBLK && st.st_rdev == loop_rdev => {},
			Ok(_) => {
				return fail(
					"verify",
					"EIO",
					format!("{loop_dev_path} changed before mount"),
					Some(loop_dev_path),
					false,
				);
			},
			Err(err) => {
				return fail(
					"verify",
					errno_name(err.raw_os_error()),
					format!("lstat {loop_dev_path} failed before mount: {err}"),
					Some(loop_dev_path),
					false,
				);
			},
		}

		// Step 6: Mount the verified loop device onto `/proc/self/fd/<dir_fd>` while holding `lfd`.
		let c_source = match CString::new(loop_dev_path.as_str()) {
			Ok(s) => s,
			Err(_) => {
				return fail("mount", "EINVAL", "invalid loop device path", Some(loop_dev_path), false);
			},
		};
		let proc_target = format!("/proc/self/fd/{}", dir_fd.as_raw_fd());
		let c_target = match CString::new(proc_target.as_str()) {
			Ok(s) => s,
			Err(_) => {
				return fail(
					"mount",
					"EINVAL",
					"invalid mount target path",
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
			// Dropping `guard` clears and closes `lfd`; `LO_FLAGS_AUTOCLEAR` ensures no loop leaks.
			return fail(
				"mount",
				errno_name(err.raw_os_error()),
				format!("mount({loop_dev_path}, '{mount_point}', xfs): {err}"),
				Some(loop_dev_path),
				false,
			);
		}

		// `mount(2)` succeeded, so the XFS superblock now holds the loop with `LO_FLAGS_AUTOCLEAR`
		// armed. Disarm `LOOP_CLR_FD` on drop so we never disturb an active mount, and never call
		// blind `umount(mount_point)` if a concurrent mount change happened.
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
		let mountinfo = fs::read_to_string("/proc/self/mountinfo").ok();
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
					expected_target_bytes,
					loop_dev_path.as_bytes(),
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
		fn parses_fdinfo_and_matches_mountinfo_independent_of_row_order() {
			assert_eq!(
				parse_fdinfo_mnt_id("pos:\t0\nflags:\t02004000\nmnt_id:\t400\n"),
				Some("400".into())
			);
			assert_eq!(parse_fdinfo_mnt_id("pos:\t0\n"), None);

			// Reversed stack order: topmost mount 400 appears BEFORE lower mount 500.
			let table = "\
21 1 8:1 / / rw - ext4 /dev/sda1 rw\n\
400 500 7:3 / /tmp/my\\040wt rw,nosuid,nodev,noatime - xfs /dev/loop3 rw,nouuid\n\
500 21 7:9 / /tmp/my\\040wt rw - xfs /dev/loop9 rw\n";
			assert!(mountinfo_has_verified_loop_mount(table, "400", b"/tmp/my wt", b"/dev/loop3"));
			assert!(!mountinfo_has_verified_loop_mount(table, "400", b"/tmp/my wt", b"/dev/loop9"));
			assert!(!mountinfo_has_verified_loop_mount(table, "500", b"/tmp/my wt", b"/dev/loop3"));
			assert!(!mountinfo_has_verified_loop_mount(table, "400", b"/tmp/other", b"/dev/loop3"));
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

			// Named pipe at image path -> EFTYPE immediately (never blocks on O_NONBLOCK).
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
		fn kernel_pre_5_8_fallback_clears_loop_fd_when_set_status64_fails() {
			struct FakeOps {
				configure_err: Option<i32>,
				set_fd_err: Option<i32>,
				set_status_err: Option<i32>,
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
				fn loop_clr_fd(&mut self) {
					self.cleared += 1;
				}
			}

			// 1. Modern kernel: LOOP_CONFIGURE succeeds with LO_FLAGS_AUTOCLEAR.
			let mut modern = FakeOps {
				configure_err: None,
				set_fd_err: None,
				set_status_err: None,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert_eq!(
				configure_loop_with_ops(&mut modern, 9, "/worktrees/a/worktree.img"),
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
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert_eq!(
				configure_loop_with_ops(&mut old_ok, 9, "/worktrees/a/worktree.img"),
				ConfigureOutcome::Configured
			);
			assert_eq!(old_ok.set_status_flags, Some(LO_FLAGS_AUTOCLEAR));
			assert_eq!(old_ok.cleared, 0);

			// 3. Kernel <5.8 where LOOP_SET_STATUS64 fails: MUST immediately run LOOP_CLR_FD.
			let mut old_fail = FakeOps {
				configure_err: Some(libc::EINVAL),
				set_fd_err: None,
				set_status_err: Some(libc::EIO),
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert!(matches!(
				configure_loop_with_ops(&mut old_fail, 9, "/worktrees/a/worktree.img"),
				ConfigureOutcome::Hard("EIO", _)
			));
			assert_eq!(old_fail.cleared, 1, "LOOP_CLR_FD must run on LOOP_SET_STATUS64 failure");

			// 4. LOOP_SET_FD returns EBUSY -> retries loop allocation without clearing someone else's loop.
			let mut old_busy = FakeOps {
				configure_err: Some(libc::ENOTTY),
				set_fd_err: Some(libc::EBUSY),
				set_status_err: None,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert_eq!(
				configure_loop_with_ops(&mut old_busy, 9, "/worktrees/a/worktree.img"),
				ConfigureOutcome::Busy
			);
			assert_eq!(old_busy.cleared, 0);

			// 5. LOOP_SET_FD unsupported (ENOSYS) -> fallbackEligible so caller runs direct mount -o loop.
			let mut unsup = FakeOps {
				configure_err: Some(libc::ENOSYS),
				set_fd_err: Some(libc::ENOSYS),
				set_status_err: None,
				cleared: 0,
				configured_flags: None,
				set_status_flags: None,
			};
			assert!(matches!(
				configure_loop_with_ops(&mut unsup, 9, "/worktrees/a/worktree.img"),
				ConfigureOutcome::FallbackEligible("ENOSYS", _)
			));
		}
	}
}
