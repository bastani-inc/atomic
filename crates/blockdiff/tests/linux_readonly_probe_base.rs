#![cfg(target_os = "linux")]

use std::fs::{self, File};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use blockdiff::{
	ApplyOptions, BLOCK_SIZE, CaptureEngine, CreateOptions, EngineRequest, apply_diff, create_diff,
	sha256_file,
};

fn unique(root: &Path, name: &str) -> PathBuf {
	let dir = root.join(format!(
		"blockdiff-ro-{name}-{}-{:x}",
		std::process::id(),
		std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
	));
	fs::create_dir_all(&dir).unwrap();
	// Private, whatever the umask: output folders other members of its group can write are refused.
	#[cfg(unix)]
	std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
	dir
}

fn write_synced(path: &Path, data: &[u8]) {
	let mut f = File::create(path).unwrap();
	f.write_all(data).unwrap();
	f.sync_all().unwrap();
}

#[test]
fn block_maps_are_probed_beside_the_base_when_the_target_and_output_directories_are_unusable() {
	let Ok(xfs) = std::env::var("ATOMIC_BLOCKDIFF_XFS_DIR") else {
		return;
	};
	let root = unique(Path::new(&xfs), "case");
	let ro = root.join("ro");
	fs::create_dir_all(&ro).unwrap();
	// Private, whatever the umask: output folders other members of its group can write are refused.
	#[cfg(unix)]
	std::fs::set_permissions(&ro, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
	let base = ro.join("base");
	let data: Vec<u8> = (0..16 * BLOCK_SIZE as usize).map(|i| (i % 251) as u8).collect();
	write_synced(&base, &data);
	let target = ro.join("target");
	assert!(
		Command::new("cp")
			.arg("--reflink=always")
			.arg(&base)
			.arg(&target)
			.status()
			.unwrap()
			.success()
	);
	{
		use std::io::{Seek, SeekFrom};
		let mut f = fs::OpenOptions::new().write(true).open(&target).unwrap();
		f.seek(SeekFrom::Start(3 * BLOCK_SIZE)).unwrap();
		f.write_all(&[0xcc; BLOCK_SIZE as usize]).unwrap();
		f.sync_all().unwrap();
	}
	fs::set_permissions(&ro, fs::Permissions::from_mode(0o555)).unwrap();
	if File::create(ro.join("writable-check")).is_ok() {
		let _ = fs::remove_file(ro.join("writable-check"));
		fs::set_permissions(&ro, fs::Permissions::from_mode(0o755)).unwrap();
		let _ = fs::remove_dir_all(&root);
		return;
	}

	let writable_base_dir = root.join("bases");
	fs::create_dir_all(&writable_base_dir).unwrap();
	// Private, whatever the umask: output folders other members of its group can write are refused.
	#[cfg(unix)]
	std::fs::set_permissions(
		&writable_base_dir,
		std::os::unix::fs::PermissionsExt::from_mode(0o700),
	)
	.unwrap();
	let movable_base = writable_base_dir.join("base");
	assert!(
		Command::new("cp")
			.arg("--reflink=always")
			.arg(&base)
			.arg(&movable_base)
			.status()
			.unwrap()
			.success()
	);
	let out_dir = unique(&std::env::temp_dir(), "elsewhere");
	let beside_output = out_dir.join("a.bdiff");
	let made = create_diff(&CreateOptions {
		bdiff_output: &beside_output,
		target_file: &target,
		base_file: Some(&movable_base),
		engine: EngineRequest::Auto,
		base_block_hashes: None,
		base_size: None,
		verify: false,
		max_target_bytes: None,
		range_budget: None,
	})
	.unwrap();
	assert_eq!(made.engine, CaptureEngine::MetadataOnly, "{made:?}");
	assert_eq!(made.diff_data_bytes, BLOCK_SIZE);

	let restored = out_dir.join("restored");
	apply_diff(&ApplyOptions {
		bdiff_input: &beside_output,
		target_file: &restored,
		base_file: Some(&base),
		expected_base_sha256: None,
		allow_no_base: false,
		verify: true,
	})
	.unwrap();
	assert_eq!(sha256_file(&restored).unwrap(), sha256_file(&target).unwrap());

	fs::set_permissions(&ro, fs::Permissions::from_mode(0o755)).unwrap();
	let _ = fs::remove_dir_all(&root);
	let _ = fs::remove_dir_all(&out_dir);
}
