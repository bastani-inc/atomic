use std::fs::{self, File, FileTimes};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, SystemTime};

use blockdiff::{CreateOptions, EngineRequest, create_diff};

fn unique_dir(name: &str) -> PathBuf {
	let dir = std::env::temp_dir().join(format!(
		"blockdiff-reap-{name}-{}-{:x}",
		std::process::id(),
		SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos()
	));
	fs::create_dir_all(&dir).unwrap();
	// Private, whatever the umask: output folders other members of its group can write are refused.
	#[cfg(unix)]
	std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
	dir
}

fn exited_pid() -> u32 {
	let mut child = if cfg!(windows) {
		Command::new("cmd").args(["/C", "exit 0"]).spawn().unwrap()
	} else {
		Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap()
	};
	let pid = child.id();
	child.wait().unwrap();
	pid
}

fn sleeping_child() -> Child {
	if cfg!(windows) {
		Command::new("cmd").args(["/C", "ping -n 60 127.0.0.1 >NUL"]).spawn().unwrap()
	} else {
		Command::new("sh").args(["-c", "sleep 60"]).spawn().unwrap()
	}
}

fn leftover(dir: &Path, name: &str, age: Duration) -> PathBuf {
	let path = dir.join(name);
	let file = File::create(&path).unwrap();
	let when = SystemTime::now() - age;
	file.set_times(FileTimes::new().set_modified(when).set_accessed(when)).unwrap();
	path
}

fn trigger_cleanup(dir: &Path) {
	let target = dir.join("target.bin");
	fs::write(&target, vec![7u8; 8192]).unwrap();
	create_diff(&CreateOptions {
		bdiff_output: &dir.join("out.bdiff"),
		target_file: &target,
		base_file: None,
		engine: EngineRequest::Content,
		base_block_hashes: None,
		base_size: None,
		verify: false,
		max_target_bytes: None,
		range_budget: None,
	})
	.unwrap();
}

#[test]
fn leftover_temporary_files_are_removed_only_when_their_writer_is_gone_or_they_are_stale() {
	let dir = unique_dir("leftovers");
	let dead = exited_pid();
	let mut live = sleeping_child();
	let live_pid = live.id();
	let me = std::process::id();
	let hour = Duration::from_secs(3600);
	let fresh = Duration::ZERO;

	let dead_fresh = leftover(&dir, &format!(".blockdiff-apply-{dead}-1-ab.tmp"), fresh);
	let dead_old = leftover(&dir, &format!(".blockdiff-create-{dead}-2-cd.tmp"), hour);
	let live_fresh = leftover(&dir, &format!(".blockdiff-apply-{live_pid}-3-ef.tmp"), fresh);
	let live_old = leftover(&dir, &format!(".blockdiff-apply-{live_pid}-4-0a.tmp"), hour);
	let live_old_locked = leftover(&dir, &format!(".blockdiff-apply-{live_pid}-5-0b.tmp"), hour);
	let held = File::options().read(true).write(true).open(&live_old_locked).unwrap();
	held.lock().unwrap();
	let mine_old = leftover(&dir, &format!(".blockdiff-apply-{me}-6-0c.tmp"), hour);
	let pid_zero = leftover(&dir, ".blockdiff-apply-0-7-0d.tmp", hour);
	let no_tag = leftover(&dir, &format!(".blockdiff--{dead}-8-0e.tmp"), hour);
	let not_a_pid = leftover(&dir, ".blockdiff-apply-abc-9-0f.tmp", hour);
	let other_suffix = leftover(&dir, &format!(".blockdiff-apply-{dead}-10-1a.part"), hour);

	trigger_cleanup(&dir);

	assert!(!dead_fresh.exists(), "a leftover from an exited writer is removed");
	assert!(!dead_old.exists(), "an old leftover from an exited writer is removed");
	assert!(live_fresh.exists(), "a fresh file of a running writer is kept");
	assert!(!live_old.exists(), "an old unlocked file is removed even if its pid is reused");
	assert!(live_old_locked.exists(), "a file another handle still locks is kept");
	assert!(mine_old.exists(), "files of the current process are never touched");
	assert!(pid_zero.exists() && no_tag.exists() && not_a_pid.exists() && other_suffix.exists());

	drop(held);
	let _ = live.kill();
	let _ = live.wait();
	let _ = fs::remove_dir_all(&dir);
}
