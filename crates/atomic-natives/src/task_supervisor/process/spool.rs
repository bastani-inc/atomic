//! Removes command output spools left behind by Atomic processes that have exited (#3313).
use std::{
	fs,
	path::{Path, PathBuf},
	sync::Once,
	time::{Duration, SystemTime, UNIX_EPOCH},
};
use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};

const SPOOL_PREFIX: &str = "atomic-command-";
/// A process started this long after a spool was last written cannot have written it.
const PID_REUSE_SLACK_SECS: u64 = 2;
/// How long a spool whose owner exited stays after its last write, so a session reopened after a crash can still show
/// the end of the output of a command the crash stopped, even when another Atomic process sweeps first.
const ENDED_OWNER_KEEP_SECS: u64 = 24 * 60 * 60;
/// The most bytes of such spools kept, newest first: a crashed command's output can be large.
const ENDED_OWNER_KEEP_BYTES: u64 = 64 * 1024 * 1024;

static SWEEP: Once = Once::new();

pub(super) fn sweep_orphaned_spools_once() {
	SWEEP.call_once(|| {
		let _ = std::thread::Builder::new()
			.name("spool-sweep".into())
			.spawn(|| sweep_orphaned_spools(&std::env::temp_dir(), std::process::id()));
	});
}

fn spool_owner_pid(name: &str) -> Option<u32> {
	let rest = name.strip_prefix(SPOOL_PREFIX)?;
	let digits = rest.split_once('-')?.0;
	if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
		return None;
	}
	digits.parse().ok()
}

/// Seconds since the epoch at which `pid` started, or `None` when no live process has that PID.
fn live_process_start(system: &mut System, pid: u32) -> Option<u64> {
	let pid = Pid::from_u32(pid);
	system.refresh_processes_specifics(
		ProcessesToUpdate::Some(&[pid]),
		false,
		ProcessRefreshKind::nothing(),
	);
	system
		.process(pid)
		.filter(|process| !matches!(process.status(), ProcessStatus::Zombie | ProcessStatus::Dead))
		.map(sysinfo::Process::start_time)
}

/// Whether a file `owner` owns with `mode` belongs to `account` and no other account can read or write it.
#[cfg(any(unix, test))]
fn private_to(owner: u32, mode: u32, account: u32) -> bool {
	owner == account && mode & 0o077 == 0
}

/// Whether the sweep may keep the spool `metadata` describes after its owner exited: only a private one of this account,
/// so keeping it exposes nothing. Without file owners, as on Windows, no notice shows a kept spool, so none is kept.
#[cfg(unix)]
fn keepable(metadata: &fs::Metadata, account: u32) -> bool {
	use std::os::unix::fs::MetadataExt;
	private_to(metadata.uid(), metadata.mode(), account)
}

#[cfg(not(unix))]
fn keepable(_metadata: &fs::Metadata, _account: u32) -> bool {
	false
}

fn spool_is_orphaned(owner_start: Option<u64>, last_written: u64) -> bool {
	match owner_start {
		None => true,
		Some(started) => started > last_written + PID_REUSE_SLACK_SECS,
	}
}

pub(super) fn sweep_orphaned_spools(directory: &Path, current_pid: u32) -> usize {
	sweep_spools_with(directory, current_pid, System::new())
}

/// Removes the spools in `directory` whose owner has exited, reading process
/// liveness from `system`. When the process table cannot be read, no owner can
/// be confirmed dead, so every spool is kept for a later sweep: removing one
/// could delete the output of a command that is still running. Of the spools
/// whose owner exited, the newest [`keepable`] ones written within
/// [`ENDED_OWNER_KEEP_SECS`] stay, up to [`ENDED_OWNER_KEEP_BYTES`] in all;
/// another account's spools never count against that.
fn sweep_spools_with(
	directory: &Path,
	current_pid: u32,
	system: Result<System, sysinfo::Error>,
) -> usize {
	let Ok(mut system) = system else {
		return 0;
	};
	let Ok(entries) = fs::read_dir(directory) else {
		return 0;
	};
	#[cfg(unix)]
	// SAFETY: geteuid has no preconditions and cannot fail.
	let account = unsafe { libc::geteuid() };
	#[cfg(not(unix))]
	let account = 0;
	let mut orphaned: Vec<(PathBuf, Duration, u64, bool)> = Vec::new();
	for entry in entries.flatten() {
		let name = entry.file_name();
		let Some(pid) = name.to_str().and_then(spool_owner_pid) else {
			continue;
		};
		if pid == current_pid {
			continue;
		}
		let Ok(metadata) = entry.metadata() else {
			continue;
		};
		if !metadata.is_file() {
			continue;
		}
		let last_written = metadata
			.modified()
			.ok()
			.and_then(|time| time.duration_since(UNIX_EPOCH).ok())
			.unwrap_or_default();
		if spool_is_orphaned(live_process_start(&mut system, pid), last_written.as_secs()) {
			orphaned.push((entry.path(), last_written, metadata.len(), keepable(&metadata, account)));
		}
	}
	let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
	// Newest first, to the nanosecond the file system records: files written within one second still rank by age.
	orphaned.sort_by_key(|&(_, last_written, _, _)| std::cmp::Reverse(last_written));
	let mut kept_bytes = 0u64;
	let mut removed = 0;
	for (path, last_written, length, keepable) in orphaned {
		if keepable
			&& now < last_written.saturating_add(Duration::from_secs(ENDED_OWNER_KEEP_SECS))
			&& kept_bytes.saturating_add(length) <= ENDED_OWNER_KEEP_BYTES
		{
			kept_bytes += length;
			continue;
		}
		if fs::remove_file(path).is_ok() {
			removed += 1;
		}
	}
	removed
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn owner_pid_is_parsed_only_from_spool_names() {
		assert_eq!(spool_owner_pid("atomic-command-4242-task-1.123-abc"), Some(4242));
		assert_eq!(spool_owner_pid("atomic-command-frozen.123-abc"), None);
		assert_eq!(spool_owner_pid("atomic-command--task"), None);
		assert_eq!(spool_owner_pid("other-4242-task"), None);
	}

	#[test]
	fn spool_of_a_reused_pid_is_orphaned_but_a_live_writer_is_not() {
		assert!(spool_is_orphaned(None, 100));
		assert!(spool_is_orphaned(Some(200), 100));
		assert!(!spool_is_orphaned(Some(100), 150));
		assert!(!spool_is_orphaned(Some(101), 100));
	}

	#[test]
	fn sweep_removes_dead_process_spools_and_keeps_live_ones() {
		let directory = scratch_directory("dead");
		let dead = directory.join(format!("{SPOOL_PREFIX}{}-task-0.1-ff", dead_pid()));
		let own = directory.join(format!("{SPOOL_PREFIX}{}-task-0.1-ff", std::process::id()));
		let unrelated = directory.join("atomic-command-frozen.1-ff");
		for path in [&dead, &own, &unrelated] {
			spool_last_written(path, 6, 48);
		}
		let removed = sweep_orphaned_spools(&directory, std::process::id());
		let dead_exists = dead.exists();
		let own_exists = own.exists();
		let unrelated_exists = unrelated.exists();
		fs::remove_dir_all(&directory).unwrap();
		assert_eq!(removed, 1);
		assert!(!dead_exists, "spool of an exited process was kept");
		assert!(own_exists, "sweep removed the current process's spool");
		assert!(unrelated_exists, "sweep removed a file it does not own");
	}

	fn dead_pid() -> u32 {
		let mut child = std::process::Command::new(if cfg!(windows) { "cmd" } else { "true" })
			.args(if cfg!(windows) { &["/C", "exit"][..] } else { &[][..] })
			.spawn()
			.unwrap();
		let pid = child.id();
		child.wait().unwrap();
		pid
	}

	fn scratch_directory(label: &str) -> std::path::PathBuf {
		let directory = std::env::temp_dir().join(format!(
			"atomic-spool-sweep-{label}-{}-{}",
			std::process::id(),
			SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
		));
		fs::create_dir_all(&directory).unwrap();
		directory
	}

	/// A spool as Atomic writes it: readable only by this account.
	fn spool_written_at(path: &Path, length: u64, at: SystemTime) {
		let mut options = fs::OpenOptions::new();
		options.write(true).create_new(true);
		#[cfg(unix)]
		std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
		let file = options.open(path).unwrap();
		file.set_len(length).unwrap();
		file.set_modified(at).unwrap();
	}

	fn spool_last_written(path: &Path, length: u64, hours_ago: u64) {
		spool_written_at(path, length, SystemTime::now() - Duration::from_secs(hours_ago * 60 * 60));
	}

	#[cfg(unix)]
	#[test]
	fn a_crashed_process_output_file_survives_another_process_sweep_for_a_day() {
		let directory = scratch_directory("crashed");
		let pid = dead_pid();
		let recent = directory.join(format!("{SPOOL_PREFIX}{pid}-task-1.1-ff"));
		let day_old = directory.join(format!("{SPOOL_PREFIX}{pid}-task-2.1-ff"));
		spool_last_written(&recent, 6, 0);
		spool_last_written(&day_old, 6, 25);
		let removed = sweep_orphaned_spools(&directory, std::process::id());
		let recent_exists = recent.exists();
		let day_old_exists = day_old.exists();
		fs::remove_dir_all(&directory).unwrap();
		assert!(recent_exists, "sweep removed the output file of a process that just ended");
		assert!(
			!day_old_exists,
			"sweep kept an ended process's output file last written over a day ago"
		);
		assert_eq!(removed, 1);
	}

	#[cfg(unix)]
	#[test]
	fn ended_processes_output_files_kept_for_the_day_stay_under_64_mib_newest_first() {
		let directory = scratch_directory("budget");
		let pid = dead_pid();
		let newest = directory.join(format!("{SPOOL_PREFIX}{pid}-task-1.1-ff"));
		let older = directory.join(format!("{SPOOL_PREFIX}{pid}-task-2.1-ff"));
		let oldest_small = directory.join(format!("{SPOOL_PREFIX}{pid}-task-3.1-ff"));
		spool_last_written(&newest, 40 << 20, 1);
		spool_last_written(&older, 40 << 20, 2);
		spool_last_written(&oldest_small, 4 << 10, 3);
		let removed = sweep_orphaned_spools(&directory, std::process::id());
		let kept = [newest.exists(), older.exists(), oldest_small.exists()];
		fs::remove_dir_all(&directory).unwrap();
		assert_eq!(kept, [true, false, true], "kept [newest 40 MiB, older 40 MiB, oldest 4 KiB]");
		assert_eq!(removed, 1);
	}

	#[cfg(unix)]
	#[test]
	fn of_two_output_files_written_within_one_second_the_later_one_is_kept_first() {
		let pid = dead_pid();
		let hour_ago = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() - 60 * 60;
		let earlier = UNIX_EPOCH + Duration::from_millis(hour_ago * 1000 + 100);
		let later = UNIX_EPOCH + Duration::from_millis(hour_ago * 1000 + 900);
		// The same two names in either age order, so the result can't come from the order the directory lists them in.
		for (first_at, second_at) in [(earlier, later), (later, earlier)] {
			let directory = scratch_directory("same-second");
			let first = directory.join(format!("{SPOOL_PREFIX}{pid}-task-1.1-ff"));
			let second = directory.join(format!("{SPOOL_PREFIX}{pid}-task-2.1-ff"));
			spool_written_at(&first, 40 << 20, first_at);
			spool_written_at(&second, 40 << 20, second_at);
			sweep_orphaned_spools(&directory, std::process::id());
			let kept = [first.exists(), second.exists()];
			fs::remove_dir_all(&directory).unwrap();
			assert_eq!(
				kept,
				[first_at == later, second_at == later],
				"kept [first, second] of 40 MiB each"
			);
		}
	}

	#[cfg(unix)]
	#[test]
	fn a_crashed_process_output_file_other_accounts_can_read_is_not_kept() {
		use std::os::unix::fs::PermissionsExt;
		let directory = scratch_directory("readable");
		let pid = dead_pid();
		let private = directory.join(format!("{SPOOL_PREFIX}{pid}-task-1.1-ff"));
		let readable = directory.join(format!("{SPOOL_PREFIX}{pid}-task-2.1-ff"));
		spool_last_written(&private, 6, 0);
		spool_last_written(&readable, 6, 0);
		fs::set_permissions(&readable, fs::Permissions::from_mode(0o644)).unwrap();
		let removed = sweep_orphaned_spools(&directory, std::process::id());
		let kept = [private.exists(), readable.exists()];
		fs::remove_dir_all(&directory).unwrap();
		assert_eq!(kept, [true, false], "kept [owner-only, readable by others]");
		assert_eq!(removed, 1);
	}

	#[test]
	fn only_a_spool_this_account_owns_and_no_other_account_can_read_is_kept() {
		assert!(private_to(1000, 0o100600, 1000));
		assert!(!private_to(1001, 0o100600, 1000), "another account's spool");
		assert!(!private_to(1000, 0o100640, 1000), "group can read");
		assert!(!private_to(1000, 0o100604, 1000), "anyone can read");
	}

	#[cfg(not(unix))]
	#[test]
	fn without_file_owners_a_crashed_process_output_file_is_removed_at_once() {
		let directory = scratch_directory("no-owners");
		let spool = directory.join(format!("{SPOOL_PREFIX}{}-task-1.1-ff", dead_pid()));
		spool_last_written(&spool, 6, 0);
		let removed = sweep_orphaned_spools(&directory, std::process::id());
		let exists = spool.exists();
		fs::remove_dir_all(&directory).unwrap();
		assert!(!exists, "kept an output file no notice can show here");
		assert_eq!(removed, 1);
	}

	#[test]
	fn sweep_keeps_every_spool_when_the_process_table_is_unavailable() {
		let directory = std::env::temp_dir().join(format!(
			"atomic-spool-sweep-unavailable-{}-{}",
			std::process::id(),
			SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
		));
		fs::create_dir_all(&directory).unwrap();
		// The sweep cannot check this owner, so it must not remove the spool.
		let unverifiable = directory.join(format!("{SPOOL_PREFIX}0-task-0.1-ff"));
		fs::write(&unverifiable, b"output").unwrap();
		let removed =
			sweep_spools_with(&directory, std::process::id(), Err(sysinfo::Error::Unsupported));
		let kept = unverifiable.exists();
		fs::remove_dir_all(&directory).unwrap();
		assert_eq!(removed, 0);
		assert!(kept, "sweep removed a spool whose owner it could not check");
	}
}
