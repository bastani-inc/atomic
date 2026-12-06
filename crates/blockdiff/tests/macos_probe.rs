#![cfg(target_os = "macos")]

use std::fs;
use std::path::Path;
use std::process::Command;

use blockdiff::{CaptureEngine, probe_capabilities, view_path};

fn mount_fs_type(path: &Path) -> String {
	let path = fs::canonicalize(path).unwrap();
	let out = Command::new("/sbin/mount").output().unwrap();
	let text = String::from_utf8_lossy(&out.stdout);
	let mut best: Option<(usize, String)> = None;
	for line in text.lines() {
		let Some((_, rest)) = line.split_once(" on ") else { continue };
		let Some((mount_point, details)) = rest.rsplit_once(" (") else { continue };
		let fs_type = details.split(',').next().unwrap_or("").trim().to_string();
		if path.starts_with(mount_point)
			&& best.as_ref().is_none_or(|(len, _)| mount_point.len() >= *len)
		{
			best = Some((mount_point.len(), fs_type));
		}
	}
	best.unwrap().1
}

#[test]
fn probe_reports_the_volume_file_system_and_a_real_block_size() {
	let dir = std::env::temp_dir();
	let report = probe_capabilities(&dir).unwrap();
	assert_eq!(report.platform, "macos");
	assert_eq!(report.fs_type, mount_fs_type(&dir));
	assert!(report.cluster_size >= 512 && report.cluster_size.is_power_of_two(), "{report:?}");
	if report.fs_type == "apfs" {
		assert_eq!(report.recommended_engine, CaptureEngine::MetadataOnly, "{report:?}");
		assert!(report.reason.is_none());
		assert!(report.block_map && report.whole_file_clone && !report.range_clone, "{report:?}");
	} else {
		assert_eq!(report.recommended_engine, CaptureEngine::Content);
		assert!(report.reason.unwrap().contains("is not APFS"));
	}
}

#[test]
fn viewing_extents_of_a_plain_file_is_refused_with_guidance() {
	let path = std::env::temp_dir().join(format!("blockdiff-mac-view-{}", std::process::id()));
	fs::write(&path, vec![1u8; 8192]).unwrap();
	let err = view_path(&path).unwrap_err();
	assert_eq!(err.code(), "UNSUPPORTED");
	assert!(err.to_string().contains("inspect .bdiff files directly"));
	fs::remove_file(&path).unwrap();
}
