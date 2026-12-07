#![cfg(target_os = "linux")]

use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use blockdiff::{
	ApplyOptions, BLOCK_SIZE, CaptureEngine, CreateOptions, CreateResult, EngineRequest, ViewResult,
	apply_diff, create_diff, probe_capabilities, sha256_file, view_path,
};

struct TestDir(PathBuf);

impl TestDir {
	fn new(root: &Path, name: &str) -> Self {
		let dir = root.join(format!(
			"blockdiff-linux-{name}-{}-{:x}",
			std::process::id(),
			std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
		));
		fs::create_dir_all(&dir).unwrap();
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
		Self(dir)
	}

	fn path(&self, name: &str) -> PathBuf {
		self.0.join(name)
	}
}

impl Drop for TestDir {
	fn drop(&mut self) {
		let _ = fs::remove_dir_all(&self.0);
	}
}

fn cow_roots() -> Vec<(&'static str, PathBuf)> {
	let mut roots = Vec::new();
	if let Ok(dir) = std::env::var("ATOMIC_BLOCKDIFF_XFS_DIR") {
		roots.push(("xfs", PathBuf::from(dir)));
	}
	if let Ok(dir) = std::env::var("ATOMIC_BLOCKDIFF_BTRFS_DIR") {
		roots.push(("btrfs", PathBuf::from(dir)));
	}
	roots
}

fn mount_fs_type(path: &Path) -> String {
	let path = fs::canonicalize(path).unwrap();
	let mounts = fs::read_to_string("/proc/self/mounts").unwrap();
	let mut best: Option<(usize, String)> = None;
	for line in mounts.lines() {
		let mut parts = line.split(' ');
		let (_, Some(mount_point), Some(fs_type)) = (parts.next(), parts.next(), parts.next()) else {
			continue;
		};
		let mount_point = mount_point.replace("\\040", " ");
		if path.starts_with(&mount_point)
			&& best.as_ref().is_none_or(|(len, _)| mount_point.len() >= *len)
		{
			best = Some((mount_point.len(), fs_type.to_string()));
		}
	}
	match best.unwrap().1.as_str() {
		"xfs" => "xfs",
		"btrfs" => "btrfs",
		"ext4" => "ext4",
		"tmpfs" => "tmpfs",
		"overlay" => "overlayfs",
		_ => "other",
	}
	.to_string()
}

fn patterned(len: usize, seed: u8) -> Vec<u8> {
	(0..len).map(|i| (i as u8).wrapping_mul(13).wrapping_add(seed)).collect()
}

fn write_synced(path: &Path, data: &[u8]) {
	let mut f = File::create(path).unwrap();
	f.write_all(data).unwrap();
	f.sync_all().unwrap();
}

fn reflink(src: &Path, dst: &Path) {
	let status = Command::new("cp").arg("--reflink=always").arg(src).arg(dst).status().unwrap();
	assert!(status.success(), "cp --reflink=always {} {}", src.display(), dst.display());
}

fn overwrite_block(path: &Path, block: u64, byte: u8) {
	let mut f = OpenOptions::new().write(true).open(path).unwrap();
	f.seek(SeekFrom::Start(block * BLOCK_SIZE)).unwrap();
	f.write_all(&[byte; BLOCK_SIZE as usize]).unwrap();
	f.sync_all().unwrap();
}

fn create(
	out: &Path,
	target: &Path,
	base: Option<&Path>,
	engine: EngineRequest,
) -> Result<CreateResult, blockdiff::BlockdiffError> {
	create_diff(&CreateOptions {
		bdiff_output: out,
		target_file: target,
		base_file: base,
		engine,
		base_block_hashes: None,
		base_size: None,
		verify: false,
		max_target_bytes: None,
		range_budget: None,
	})
}

fn apply_and_check(diff: &Path, out: &Path, base: Option<&Path>, expected: &Path) {
	apply_diff(&ApplyOptions {
		bdiff_input: diff,
		target_file: out,
		base_file: base,
		expected_base_sha256: None,
		allow_no_base: false,
		verify: true,
	})
	.unwrap();
	assert_eq!(sha256_file(out).unwrap(), sha256_file(expected).unwrap());
}

#[test]
fn probe_reports_the_filesystem_type_and_engine_of_each_test_directory() {
	let mut dirs = vec![std::env::temp_dir()];
	dirs.extend(cow_roots().into_iter().map(|(_, dir)| dir));
	for dir in dirs {
		let report = probe_capabilities(&dir).unwrap();
		let expected = mount_fs_type(&dir);
		assert_eq!(report.fs_type, expected, "{}", dir.display());
		assert_eq!(report.platform, "linux");
		if expected == "xfs" || expected == "btrfs" {
			assert_eq!(
				report.recommended_engine,
				CaptureEngine::MetadataOnly,
				"{}: {:?}",
				dir.display(),
				report.reason
			);
			assert!(report.block_map && report.range_clone && report.whole_file_clone, "{report:?}");
			assert_eq!(report.reason, None);
		} else {
			assert_eq!(report.recommended_engine, CaptureEngine::Content);
			assert!(report.reason.unwrap().contains(&format!("'{expected}'")));
		}
	}
}

#[test]
fn auto_uses_block_maps_only_when_target_and_base_share_extents() {
	for (name, root) in cow_roots() {
		let dir = TestDir::new(&root, "shared");
		let data = patterned(16 * BLOCK_SIZE as usize, 3);
		let base = dir.path("base");
		write_synced(&base, &data);

		let cloned = dir.path("cloned");
		reflink(&base, &cloned);
		overwrite_block(&cloned, 5, 0xee);
		let out = dir.path("cloned.bdiff");
		let made = create(&out, &cloned, Some(&base), EngineRequest::Auto).unwrap();
		assert_eq!(made.engine, CaptureEngine::MetadataOnly, "{name}: {:?}", made.fallback_reason);
		assert!(made.shared_extents_found, "{name}");
		assert_eq!(made.range_count, 1, "{name}");
		apply_and_check(&out, &dir.path("cloned.out"), Some(&base), &cloned);

		let copied = dir.path("copied");
		write_synced(&copied, &data);
		overwrite_block(&copied, 5, 0xee);
		let out = dir.path("copied.bdiff");
		let made = create(&out, &copied, Some(&base), EngineRequest::Auto).unwrap();
		assert_eq!(made.engine, CaptureEngine::Content, "{name}");
		assert!(
			made.fallback_reason.as_deref().unwrap_or("").contains("no shared CoW extents"),
			"{name}: {made:?}"
		);
		assert_eq!(made.range_count, 1, "{name}");
		apply_and_check(&out, &dir.path("copied.out"), Some(&base), &copied);
		let forced_out = dir.path("copied-meta.bdiff");
		let forced = create(&forced_out, &copied, Some(&base), EngineRequest::MetadataOnly).unwrap();
		assert_eq!(forced.engine, CaptureEngine::MetadataOnly, "{name}");
		assert!(!forced.shared_extents_found, "{name}");
		assert_eq!(
			forced.diff_data_bytes,
			16 * BLOCK_SIZE,
			"{name}: nothing is shared, so every block is carried"
		);
		apply_and_check(&forced_out, &dir.path("copied-meta.out"), Some(&base), &copied);

		let sparse_target = dir.path("sparse-target");
		File::create(&sparse_target).unwrap().set_len(16 * BLOCK_SIZE).unwrap();
		let out = dir.path("sparse.bdiff");
		let made = create(&out, &sparse_target, Some(&base), EngineRequest::Auto).unwrap();
		assert_eq!(
			made.engine,
			CaptureEngine::Content,
			"{name}: an all-hole target shares nothing with a written base"
		);
		apply_and_check(&out, &dir.path("sparse.out"), Some(&base), &sparse_target);
	}
}

#[test]
fn auto_keeps_block_maps_when_the_target_or_the_base_is_empty() {
	for (name, root) in cow_roots() {
		let dir = TestDir::new(&root, "empty");
		let written = dir.path("written");
		write_synced(&written, &patterned(16 * BLOCK_SIZE as usize, 7));
		let empty = dir.path("empty");
		write_synced(&empty, &[]);
		// Auto's fallback to content diffing for files that share no extent applies only when both files have a size above
		// zero, so an empty target or an empty base keeps the block maps.
		for (label, target, base) in
			[("empty-target", &empty, &written), ("empty-base", &written, &empty)]
		{
			let out = dir.path(&format!("{label}.bdiff"));
			let made = create(&out, target, Some(base), EngineRequest::Auto).unwrap();
			assert_eq!(
				made.engine,
				CaptureEngine::MetadataOnly,
				"{name} {label}: {:?}",
				made.fallback_reason
			);
			assert_eq!(made.fallback_reason, None, "{name} {label}");
			apply_and_check(&out, &dir.path(&format!("{label}.out")), Some(base), target);
		}
	}
}

#[test]
fn view_lists_shared_extents_of_a_reflinked_copy() {
	for (name, root) in cow_roots() {
		let dir = TestDir::new(&root, "view");
		let original = dir.path("original");
		write_synced(&original, &patterned(8 * BLOCK_SIZE as usize, 1));
		let plain = view_path(&original).unwrap();
		let copy = dir.path("copy");
		reflink(&original, &copy);
		let shared = view_path(&copy).unwrap();
		match (plain, shared) {
			(
				ViewResult::Extents { extents: plain, total_bytes, .. },
				ViewResult::Extents { extents: shared, .. },
			) => {
				assert_eq!(total_bytes, 8 * BLOCK_SIZE, "{name}");
				assert!(!plain.is_empty() && !shared.is_empty(), "{name}");
				assert!(
					shared.iter().all(|e| e.shared && e.flags.split('|').any(|f| f == "SHARED")),
					"{name}: {shared:?}"
				);
				assert!(
					shared.last().unwrap().flags.split('|').any(|f| f == "LAST"),
					"{name}: {shared:?}"
				);
				let after = view_path(&original).unwrap();
				let ViewResult::Extents { extents: after, .. } = after else { unreachable!() };
				assert!(
					after.iter().all(|e| e.shared),
					"{name}: the source shares its extents after the clone"
				);
				assert!(
					plain.iter().all(|e| !e.shared && !e.flags.contains("SHARED")),
					"{name}: {plain:?}"
				);
			},
			other => panic!("{name}: expected extent views, got {other:?}"),
		}
	}
}

#[test]
fn block_maps_refuse_small_inline_files_and_auto_still_produces_a_correct_diff() {
	let Ok(root) = std::env::var("ATOMIC_BLOCKDIFF_BTRFS_DIR") else {
		return;
	};
	let dir = TestDir::new(Path::new(&root), "inline");
	let base = dir.path("base");
	write_synced(&base, b"small inline base");
	let target = dir.path("target");
	reflink(&base, &target);
	let mut f = OpenOptions::new().append(true).open(&target).unwrap();
	f.write_all(b" + appended").unwrap();
	f.sync_all().unwrap();
	drop(f);

	let ViewResult::Extents { extents, .. } = view_path(&target).unwrap() else {
		panic!("expected extents")
	};
	assert!(extents.iter().any(|e| e.flags.split('|').any(|f| f == "DATA_INLINE")), "{extents:?}");

	let refused = create(&dir.path("meta.bdiff"), &target, Some(&base), EngineRequest::MetadataOnly)
		.unwrap_err();
	assert_eq!(refused.code(), "UNSAFE_FILE_STATE", "{refused}");
	let out = dir.path("auto.bdiff");
	let made = create(&out, &target, Some(&base), EngineRequest::Auto).unwrap();
	assert_eq!(made.engine, CaptureEngine::Content);
	apply_and_check(&out, &dir.path("auto.out"), Some(&base), &target);
}

#[test]
fn apply_works_when_base_and_output_are_on_different_filesystems() {
	let tmp = TestDir::new(&std::env::temp_dir(), "xdev");
	for (name, root) in cow_roots() {
		let dir = TestDir::new(&root, "xdev");
		let data = patterned(300 * 1024 + 7, 5);
		let mut changed = data.clone();
		changed[100_000] ^= 0x5a;
		let base_here = dir.path("base");
		let base_there = tmp.path(&format!("base-{name}"));
		let target = dir.path("target");
		write_synced(&base_here, &data);
		write_synced(&base_there, &data);
		write_synced(&target, &changed);
		let diff = dir.path("t.bdiff");
		create(&diff, &target, Some(&base_here), EngineRequest::Content).unwrap();
		apply_and_check(&diff, &dir.path("from-other-fs"), Some(&base_there), &target);
		apply_and_check(
			&diff,
			&tmp.path(&format!("onto-other-fs-{name}")),
			Some(&base_here),
			&target,
		);
	}
}

#[test]
fn auto_prefers_content_when_target_and_base_share_extents_only_with_other_files() {
	for (name, root) in cow_roots() {
		let dir = TestDir::new(&root, "unrelated");
		let data = patterned(16 * BLOCK_SIZE as usize, 3);
		let base = dir.path("base");
		write_synced(&base, &data);
		reflink(&base, &dir.path("base-sibling"));
		let target = dir.path("target");
		write_synced(&target, &data);
		overwrite_block(&target, 5, 0xee);
		reflink(&target, &dir.path("target-sibling"));
		let out = dir.path("t.bdiff");
		let made = create(&out, &target, Some(&base), EngineRequest::Auto).unwrap();
		assert_eq!(made.engine, CaptureEngine::Content, "{name}: {made:?}");
		assert_eq!(made.diff_data_bytes, BLOCK_SIZE, "{name}: only the changed block is carried");
		apply_and_check(&out, &dir.path("t.out"), Some(&base), &target);
	}
}

#[test]
fn block_maps_cover_fragmented_files_with_more_extents_than_one_query_returns() {
	for (name, root) in cow_roots() {
		let dir = TestDir::new(&root, "fragmented");
		let blocks = 1200u64;
		let base = dir.path("base");
		write_synced(&base, &patterned((blocks * BLOCK_SIZE) as usize, 7));
		let target = dir.path("target");
		reflink(&base, &target);
		let mut f = OpenOptions::new().write(true).open(&target).unwrap();
		for block in (0..blocks).step_by(2) {
			f.seek(SeekFrom::Start(block * BLOCK_SIZE)).unwrap();
			f.write_all(&[(block % 251) as u8 ^ 0x5a; BLOCK_SIZE as usize]).unwrap();
		}
		f.sync_all().unwrap();
		drop(f);

		let ViewResult::Extents { extents, total_bytes, .. } = view_path(&target).unwrap() else {
			panic!("{name}: expected extents")
		};
		assert!(extents.len() > 600, "{name}: only {} extents", extents.len());
		assert_eq!(total_bytes, blocks * BLOCK_SIZE, "{name}");
		assert!(extents.last().unwrap().flags.split('|').any(|f| f == "LAST"), "{name}");

		let out = dir.path("t.bdiff");
		let made = create(&out, &target, Some(&base), EngineRequest::MetadataOnly).unwrap();
		assert_eq!(made.engine, CaptureEngine::MetadataOnly, "{name}");
		assert_eq!(made.diff_data_bytes, (blocks / 2) * BLOCK_SIZE, "{name}");
		assert_eq!(made.range_count as u64, blocks / 2, "{name}");
		apply_and_check(&out, &dir.path("t.out"), Some(&base), &target);
	}
}

#[test]
fn extent_views_on_a_memory_file_system_are_refused_as_unsupported() {
	let shm = Path::new("/dev/shm");
	if !shm.is_dir() || mount_fs_type(shm) != "tmpfs" {
		return;
	}
	let dir = TestDir::new(shm, "shm-view");
	let file = dir.path("plain");
	write_synced(&file, &patterned(3 * BLOCK_SIZE as usize, 2));
	let err = view_path(&file).unwrap_err();
	assert_eq!(err.code(), "UNSUPPORTED", "{err}");
	assert!(err.to_string().contains("FIEMAP is not supported"), "{err}");
}
