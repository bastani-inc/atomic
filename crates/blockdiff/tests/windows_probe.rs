#![cfg(windows)]

use std::fs;
use std::path::Path;
use std::process::Command;

use blockdiff::{CaptureEngine, probe_capabilities, view_path};

fn volume_facts(dir: &Path) -> (String, u64) {
	let script = format!(
		"$v = Get-Volume -FilePath '{}'; \"$($v.FileSystemType)|$($v.AllocationUnitSize)\"",
		dir.display()
	);
	let out = Command::new("powershell").args(["-NoProfile", "-Command", &script]).output().unwrap();
	let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
	let (fs_type, unit) =
		text.split_once('|').unwrap_or_else(|| panic!("unexpected Get-Volume output: {text}"));
	(fs_type.to_ascii_lowercase(), unit.parse().unwrap())
}

#[test]
fn probe_reports_the_volume_file_system_and_cluster_size() {
	let dir = std::env::temp_dir();
	let (fs_type, cluster) = volume_facts(&dir);
	let report = probe_capabilities(&dir).unwrap();
	assert_eq!(report.platform, "windows");
	assert_eq!(report.fs_type, fs_type);
	assert_eq!(report.cluster_size, cluster);
	assert_eq!(report.recommended_engine, CaptureEngine::Content);
	assert!(report.reason.unwrap().starts_with("Windows uses the content engine"));
	assert!(!report.block_map && !report.range_clone && !report.whole_file_clone);
}

#[test]
fn viewing_extents_of_a_plain_file_is_refused_with_guidance() {
	let path = std::env::temp_dir().join(format!("blockdiff-win-view-{}", std::process::id()));
	fs::write(&path, vec![1u8; 8192]).unwrap();
	let err = view_path(&path).unwrap_err();
	assert_eq!(err.code(), "UNSUPPORTED");
	assert!(err.to_string().contains("inspect .bdiff files directly"));
	fs::remove_file(&path).unwrap();
}
