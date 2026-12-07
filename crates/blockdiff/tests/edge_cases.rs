use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use blockdiff::platform::content::read_and_validate_header;
use blockdiff::{
	ApplyOptions, BDiffHeader, BLOCK_SIZE, BlockdiffError, CaptureEngine, CreateOptions, DiffRange,
	EngineRequest, Extent, MAGIC, MAX_RANGE_COUNT, ProbeFacts, TargetOs, ViewResult, apply_diff,
	compute_block_hashes, create_diff, diff_ranges, format_size, format_view, header_padded_len,
	max_ranges_for_target_size, parse_header, parse_header_prefix, parse_hex_offset, select_engine,
	serialize_header, sha256_file, validate_header, validate_next_range, view_path,
};

const MAX_OFFSET: u64 = i64::MAX as u64;

struct TestDir(PathBuf);

impl TestDir {
	fn new(root: &Path, name: &str) -> Self {
		let dir = root.join(format!(
			"blockdiff-edge-{name}-{}-{:x}",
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

fn test_roots() -> Vec<PathBuf> {
	let mut roots = vec![std::env::temp_dir()];
	for var in ["ATOMIC_BLOCKDIFF_XFS_DIR", "ATOMIC_BLOCKDIFF_BTRFS_DIR"] {
		if let Ok(dir) = std::env::var(var) {
			roots.push(PathBuf::from(dir));
		}
	}
	roots
}

fn prefix_bytes(target_size: u64, base_size: u64, count: u64) -> [u8; 32] {
	let mut prefix = [0u8; 32];
	prefix[0..8].copy_from_slice(MAGIC);
	prefix[8..16].copy_from_slice(&target_size.to_le_bytes());
	prefix[16..24].copy_from_slice(&base_size.to_le_bytes());
	prefix[24..32].copy_from_slice(&count.to_le_bytes());
	prefix
}

fn code(result: Result<impl std::fmt::Debug, BlockdiffError>) -> &'static str {
	match result {
		Ok(value) => panic!("expected an error, got {value:?}"),
		Err(err) => err.code(),
	}
}

fn patterned(len: usize, seed: u8) -> Vec<u8> {
	(0..len).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)).collect()
}

fn byte_diverse_ranges() -> Vec<DiffRange> {
	(0..20u64)
		.map(|i| DiffRange {
			logical_offset: i * 0x0102_0304_0506_0000 + i * 0x0001_1000,
			length: BLOCK_SIZE * (1 + i * 0x0101),
		})
		.collect()
}

fn write_sparse_bdiff(path: &Path, header: &BDiffHeader) -> u64 {
	let bytes = serialize_header(header).unwrap();
	let file_len = bytes.len() as u64 + header.total_diff_bytes().unwrap();
	let mut file = File::create(path).unwrap();
	file.write_all(&bytes).unwrap();
	file.set_len(file_len).unwrap();
	file_len
}

#[test]
fn headers_with_large_byte_diverse_ranges_round_trip_through_every_parser() {
	let dir = TestDir::new(&std::env::temp_dir(), "diverse");
	let ranges = byte_diverse_ranges();
	let last = ranges.last().unwrap();
	let target_size = last.logical_offset + last.length + 0x0000_0567_8000;
	let header = BDiffHeader::new(target_size, 0x0000_0123_4567_8000, ranges.clone());
	let path = dir.path("diverse.bdiff");
	let file_len = write_sparse_bdiff(&path, &header);
	let data_start = header_padded_len(ranges.len() as u64).unwrap();
	assert_eq!(data_start, 4096);

	let mut file = File::open(&path).unwrap();
	let (streamed, streamed_start, streamed_len) =
		read_and_validate_header(&mut file, &path).unwrap();
	assert_eq!(streamed, header);
	assert_eq!(streamed_start, data_start);
	assert_eq!(streamed_len, file_len);

	let bytes = fs::read(&path).map(|b| b[..4096].to_vec()).unwrap();
	assert_eq!(parse_header(&bytes, file_len).unwrap(), header);
	assert_eq!(validate_header(&header, file_len).unwrap(), data_start);

	match view_path(&path).unwrap() {
		ViewResult::BDiff {
			target_size: viewed_target,
			base_size,
			total_diff_bytes,
			ranges: viewed,
			..
		} => {
			assert_eq!(viewed_target, target_size);
			assert_eq!(base_size, 0x0000_0123_4567_8000);
			assert_eq!(total_diff_bytes, file_len - data_start);
			assert_eq!(viewed, ranges);
		},
		other => panic!("expected a bdiff view, got {other:?}"),
	}
}

#[test]
fn streaming_parser_handles_more_ranges_than_one_read_chunk() {
	let dir = TestDir::new(&std::env::temp_dir(), "chunks");
	let ranges: Vec<DiffRange> = (0..4100u64)
		.map(|i| DiffRange {
			logical_offset: i * 2 * BLOCK_SIZE + (i % 7) * 0x0100_0000_0000,
			length: BLOCK_SIZE,
		})
		.collect();
	let mut sorted = ranges;
	sorted.sort_by_key(|r| r.logical_offset);
	sorted.dedup_by_key(|r| r.logical_offset);
	let last = sorted.last().unwrap();
	let header = BDiffHeader::new(last.logical_offset + last.length, 0, sorted.clone());
	let path = dir.path("many.bdiff");
	let file_len = write_sparse_bdiff(&path, &header);
	let mut file = File::open(&path).unwrap();
	let (parsed, data_start, len) = read_and_validate_header(&mut file, &path).unwrap();
	assert_eq!(parsed.ranges, sorted);
	assert_eq!(len, file_len);
	assert_eq!(data_start, header_padded_len(sorted.len() as u64).unwrap());
}

#[test]
fn streaming_parser_rejects_files_whose_length_disagrees_with_the_header() {
	let dir = TestDir::new(&std::env::temp_dir(), "length");
	let header = BDiffHeader::new(
		8 * BLOCK_SIZE,
		0,
		vec![DiffRange { logical_offset: BLOCK_SIZE, length: 2 * BLOCK_SIZE }],
	);
	let path = dir.path("len.bdiff");
	let file_len = write_sparse_bdiff(&path, &header);
	for bad_len in [file_len - 1, file_len + 1, file_len + BLOCK_SIZE] {
		OpenOptions::new().write(true).open(&path).unwrap().set_len(bad_len).unwrap();
		let mut file = File::open(&path).unwrap();
		assert_eq!(
			code(read_and_validate_header(&mut file, &path)),
			"CORRUPT",
			"file length {bad_len}"
		);
	}
	let short = dir.path("short.bdiff");
	fs::write(&short, &MAGIC[..]).unwrap();
	let mut file = File::open(&short).unwrap();
	assert_eq!(code(read_and_validate_header(&mut file, &short)), "CORRUPT");
}

#[test]
fn header_prefix_accepts_each_limit_and_rejects_one_past_it() {
	let ok = parse_header_prefix(&prefix_bytes(MAX_OFFSET, MAX_OFFSET, 0), 4096).unwrap();
	assert_eq!(
		(ok.target_size, ok.base_size, ok.range_count, ok.unpadded_len, ok.data_start),
		(MAX_OFFSET, MAX_OFFSET, 0, 32, 4096)
	);
	assert_eq!(code(parse_header_prefix(&prefix_bytes(MAX_OFFSET + 1, 0, 0), 4096)), "CORRUPT");
	assert_eq!(code(parse_header_prefix(&prefix_bytes(0, MAX_OFFSET + 1, 0), 4096)), "CORRUPT");

	let target = 3 * BLOCK_SIZE + 1;
	assert_eq!(max_ranges_for_target_size(target), 4);
	assert!(parse_header_prefix(&prefix_bytes(target, 0, 4), 4096).is_ok());
	assert_eq!(code(parse_header_prefix(&prefix_bytes(target, 0, 5), 4096)), "CORRUPT");

	let huge_len = header_padded_len(MAX_RANGE_COUNT + 1).unwrap();
	assert!(parse_header_prefix(&prefix_bytes(MAX_OFFSET, 0, MAX_RANGE_COUNT), huge_len).is_ok());
	assert_eq!(
		code(parse_header_prefix(&prefix_bytes(MAX_OFFSET, 0, MAX_RANGE_COUNT + 1), huge_len)),
		"CORRUPT"
	);

	let exact = parse_header_prefix(&prefix_bytes(MAX_OFFSET, 0, 254), 4096).unwrap();
	assert_eq!((exact.unpadded_len, exact.data_start), (4096, 4096));
	assert_eq!(code(parse_header_prefix(&prefix_bytes(MAX_OFFSET, 0, 254), 4095)), "CORRUPT");
	assert!(parse_header_prefix(&prefix_bytes(MAX_OFFSET, 0, 1), 4096).is_ok());
	assert_eq!(code(parse_header_prefix(&prefix_bytes(MAX_OFFSET, 0, 1), 4095)), "CORRUPT");
	assert_eq!(code(parse_header_prefix(&prefix_bytes(MAX_OFFSET, 0, 1), 47)), "CORRUPT");
}

#[test]
fn buffered_parser_needs_exactly_the_fixed_prefix_and_no_more_than_the_file() {
	let empty = serialize_header(&BDiffHeader::new(8 * BLOCK_SIZE, 0, Vec::new())).unwrap();
	let parsed = parse_header(&empty[..32], 4096).unwrap();
	assert_eq!(parsed, BDiffHeader::new(8 * BLOCK_SIZE, 0, Vec::new()));
	assert_eq!(code(parse_header(&empty[..31], 4096)), "CORRUPT");
	assert_eq!(code(parse_header(&empty[..32], 31)), "CORRUPT");
	assert_eq!(code(parse_header(&empty[..64], 32)), "CORRUPT");
	let one = serialize_header(&BDiffHeader::new(
		8 * BLOCK_SIZE,
		0,
		vec![DiffRange { logical_offset: BLOCK_SIZE, length: BLOCK_SIZE }],
	))
	.unwrap();
	assert_eq!(code(parse_header(&one[..47], 4096 + BLOCK_SIZE)), "CORRUPT");
	assert_eq!(parse_header(&one[..48], 4096 + BLOCK_SIZE).unwrap().ranges.len(), 1);
}

#[test]
fn whole_header_validation_matches_the_streaming_rules() {
	let header = BDiffHeader::new(
		10 * BLOCK_SIZE + 100,
		MAX_OFFSET,
		vec![
			DiffRange { logical_offset: 0, length: BLOCK_SIZE },
			DiffRange { logical_offset: BLOCK_SIZE, length: 2 * BLOCK_SIZE },
			DiffRange { logical_offset: 10 * BLOCK_SIZE, length: 100 },
		],
	);
	let file_len = 4096 + 3 * BLOCK_SIZE + 100;
	assert_eq!(validate_header(&header, file_len).unwrap(), 4096);
	assert_eq!(code(validate_header(&header, file_len - 1)), "CORRUPT");
	assert_eq!(code(validate_header(&header, file_len + 1)), "CORRUPT");
	assert_eq!(code(validate_header(&header, 4095)), "CORRUPT");

	let mut bad_magic = header.clone();
	bad_magic.magic[0] = b'X';
	assert_eq!(code(validate_header(&bad_magic, file_len)), "CORRUPT");

	let empty_max = BDiffHeader::new(MAX_OFFSET, MAX_OFFSET, Vec::new());
	assert_eq!(validate_header(&empty_max, 4096).unwrap(), 4096);
	assert_eq!(
		code(validate_header(&BDiffHeader::new(MAX_OFFSET + 1, 0, Vec::new()), 4096)),
		"CORRUPT"
	);
	assert_eq!(
		code(validate_header(&BDiffHeader::new(0, MAX_OFFSET + 1, Vec::new()), 4096)),
		"CORRUPT"
	);

	let too_many = BDiffHeader::new(
		BLOCK_SIZE,
		0,
		vec![
			DiffRange { logical_offset: 0, length: BLOCK_SIZE },
			DiffRange { logical_offset: BLOCK_SIZE, length: BLOCK_SIZE },
		],
	);
	assert_eq!(code(validate_header(&too_many, 4096 + 2 * BLOCK_SIZE)), "CORRUPT");

	let at_limit: Vec<DiffRange> = (0..254u64)
		.map(|i| DiffRange { logical_offset: i * BLOCK_SIZE, length: BLOCK_SIZE })
		.collect();
	let at_limit = BDiffHeader::new(254 * BLOCK_SIZE, 0, at_limit);
	assert_eq!(validate_header(&at_limit, 4096 + 254 * BLOCK_SIZE).unwrap(), 4096);
	let one_more: Vec<DiffRange> = (0..255u64)
		.map(|i| DiffRange { logical_offset: i * BLOCK_SIZE, length: BLOCK_SIZE })
		.collect();
	let one_more = BDiffHeader::new(255 * BLOCK_SIZE, 0, one_more);
	assert_eq!(validate_header(&one_more, 8192 + 255 * BLOCK_SIZE).unwrap(), 8192);
}

#[test]
fn range_validation_accepts_touching_ranges_and_an_unaligned_tail() {
	let target = 3 * BLOCK_SIZE + 10;
	let mut prev_end = 0;
	let mut total = 0;
	validate_next_range(
		0,
		DiffRange { logical_offset: 0, length: BLOCK_SIZE },
		target,
		&mut prev_end,
		&mut total,
	)
	.unwrap();
	validate_next_range(
		1,
		DiffRange { logical_offset: BLOCK_SIZE, length: BLOCK_SIZE },
		target,
		&mut prev_end,
		&mut total,
	)
	.unwrap();
	validate_next_range(
		2,
		DiffRange { logical_offset: 2 * BLOCK_SIZE, length: BLOCK_SIZE + 10 },
		target,
		&mut prev_end,
		&mut total,
	)
	.unwrap();
	assert_eq!((prev_end, total), (target, target));

	let mut prev_end = 2 * BLOCK_SIZE;
	let mut total = 0;
	let overlap = validate_next_range(
		1,
		DiffRange { logical_offset: BLOCK_SIZE, length: BLOCK_SIZE },
		target,
		&mut prev_end,
		&mut total,
	);
	assert_eq!(code(overlap), "CORRUPT");

	let mut prev_end = 0;
	let past_end = validate_next_range(
		0,
		DiffRange { logical_offset: 0, length: 4 * BLOCK_SIZE },
		target,
		&mut prev_end,
		&mut total,
	);
	assert_eq!(code(past_end), "CORRUPT");
	let unaligned_mid = validate_next_range(
		0,
		DiffRange { logical_offset: 0, length: 100 },
		target,
		&mut prev_end,
		&mut total,
	);
	assert_eq!(code(unaligned_mid), "CORRUPT");
}

#[test]
fn serializer_accepts_the_largest_sizes_and_rejects_larger_ones() {
	let header = BDiffHeader::new(
		MAX_OFFSET,
		MAX_OFFSET,
		vec![DiffRange { logical_offset: 0, length: BLOCK_SIZE }],
	);
	let bytes = serialize_header(&header).unwrap();
	assert_eq!(bytes.len(), 4096);
	assert_eq!(&bytes[8..16], &MAX_OFFSET.to_le_bytes());
	assert_eq!(&bytes[16..24], &MAX_OFFSET.to_le_bytes());
	assert_eq!(
		code(serialize_header(&BDiffHeader::new(MAX_OFFSET + 1, 0, Vec::new()))),
		"INVALID_INPUT"
	);
	assert_eq!(
		code(serialize_header(&BDiffHeader::new(0, MAX_OFFSET + 1, Vec::new()))),
		"INVALID_INPUT"
	);
}

#[test]
fn sizes_are_formatted_in_binary_units() {
	let cases = [
		(0, "0 B"),
		(1, "1 B"),
		(1023, "1023 B"),
		(1024, "1.0 KiB"),
		(1536, "1.5 KiB"),
		(4096, "4.0 KiB"),
		(1024 * 1024 - 1, "1024.0 KiB"),
		(1024 * 1024, "1.0 MiB"),
		(5 * 1024 * 1024 * 1024 + 512 * 1024 * 1024, "5.5 GiB"),
		(3 << 40, "3.0 TiB"),
		(7 << 50, "7.0 PiB"),
		(u64::MAX, "16384.0 PiB"),
	];
	for (bytes, expected) in cases {
		assert_eq!(format_size(bytes), expected, "{bytes} bytes");
	}
}

#[test]
fn base_size_errors_explain_a_missing_base() {
	let missing = BlockdiffError::BaseSizeMismatch { expected: 8192, actual: 0 };
	assert_eq!(
		missing.to_string(),
		"Base file size mismatch: bdiff expects a 8.0 KiB (8192 bytes) base file, but no base file was provided (or base is empty); pass --base <file>"
	);
	let wrong = BlockdiffError::BaseSizeMismatch { expected: 8192, actual: 4096 };
	assert_eq!(
		wrong.to_string(),
		"Base file size mismatch: bdiff expects 8192 bytes, got 4096 bytes"
	);
	let empty_expected = BlockdiffError::BaseSizeMismatch { expected: 0, actual: 0 };
	assert_eq!(
		empty_expected.to_string(),
		"Base file size mismatch: bdiff expects 0 bytes, got 0 bytes"
	);
	let grown = BlockdiffError::BaseSizeMismatch { expected: 0, actual: 4096 };
	assert_eq!(grown.to_string(), "Base file size mismatch: bdiff expects 0 bytes, got 4096 bytes");

	use std::error::Error;
	let io = BlockdiffError::io("Failed to read", std::io::Error::other("disk gone"));
	assert_eq!(io.source().map(|s| s.to_string()), Some("disk gone".to_string()));
	assert!(missing.source().is_none());
}

#[test]
fn hex_offsets_parse_with_or_without_prefix() {
	assert_eq!(parse_hex_offset("0x1000").unwrap(), 0x1000);
	assert_eq!(parse_hex_offset("0X1f").unwrap(), 0x1f);
	assert_eq!(parse_hex_offset("ff").unwrap(), 0xff);
	assert_eq!(parse_hex_offset(" 0x10 ").unwrap(), 0x10);
	assert_eq!(parse_hex_offset("0").unwrap(), 0);
	assert_eq!(code(parse_hex_offset("0xzz")), "INVALID_INPUT");
	assert_eq!(code(parse_hex_offset("")), "INVALID_INPUT");
}

#[test]
fn view_marks_the_range_containing_an_offset_with_three_neighbours_each_side() {
	let ranges: Vec<DiffRange> = (0..10u64)
		.map(|i| DiffRange { logical_offset: i * 2 * BLOCK_SIZE, length: BLOCK_SIZE })
		.collect();
	let view = ViewResult::BDiff {
		file: "x.bdiff".to_string(),
		magic: *MAGIC,
		target_size: 20 * BLOCK_SIZE,
		base_size: 20 * BLOCK_SIZE,
		total_diff_bytes: 10 * BLOCK_SIZE,
		ranges,
	};
	let out = format_view(&view, Some(10 * BLOCK_SIZE));
	let lines: Vec<&str> = out.lines().filter(|l| l.contains("offset=")).collect();
	assert_eq!(
		lines,
		vec![
			"   2: offset=0x4000 length=0x1000 (4.0 KiB)",
			"   3: offset=0x6000 length=0x1000 (4.0 KiB)",
			"   4: offset=0x8000 length=0x1000 (4.0 KiB)",
			"  >5: offset=0xa000 length=0x1000 (4.0 KiB)",
			"   6: offset=0xc000 length=0x1000 (4.0 KiB)",
			"   7: offset=0xe000 length=0x1000 (4.0 KiB)",
			"   8: offset=0x10000 length=0x1000 (4.0 KiB)",
		]
	);
	let last = format_view(&view, Some(18 * BLOCK_SIZE + BLOCK_SIZE - 1));
	assert!(last.contains("  >9: offset=0x12000"), "{last}");
	assert!(!last.contains(" 5: offset="), "{last}");
	let gap = format_view(&view, Some(BLOCK_SIZE));
	assert!(gap.contains("No range contains offset 0x1000"), "{gap}");
	let first = format_view(&view, Some(0));
	assert!(first.contains("  >0: offset=0x0 "), "{first}");
	assert!(first.contains("   3: offset=0x6000"), "{first}");
	assert!(!first.contains(" 4: offset="), "{first}");
	assert!(out.contains("Number of ranges: 10"));
	assert!(out.contains("Total diff size: 40.0 KiB"));
}

#[test]
fn extent_views_mark_the_extent_containing_an_offset() {
	let extents: Vec<blockdiff::FileExtent> = (0..9u64)
		.map(|i| blockdiff::FileExtent {
			logical_offset: i * 2 * BLOCK_SIZE,
			physical_offset: 0x10_0000 + i * BLOCK_SIZE,
			length: BLOCK_SIZE,
			shared: i % 2 == 0,
			flags: if i == 8 { "LAST".to_string() } else { "NONE".to_string() },
		})
		.collect();
	let view =
		ViewResult::Extents { file: "disk.img".to_string(), total_bytes: 9 * BLOCK_SIZE, extents };
	let out = format_view(&view, Some(8 * BLOCK_SIZE + 17));
	let lines: Vec<&str> = out.lines().filter(|l| l.contains("logical=")).collect();
	assert_eq!(lines.len(), 7, "{out}");
	assert_eq!(
		lines[0],
		"   1: logical=0x2000 physical=0x101000 length=0x1000 (4.0 KiB) flags=NONE"
	);
	assert_eq!(
		lines[3],
		"  >4: logical=0x8000 physical=0x104000 length=0x1000 (4.0 KiB) flags=NONE"
	);
	assert_eq!(
		lines[6],
		"   7: logical=0xe000 physical=0x107000 length=0x1000 (4.0 KiB) flags=NONE"
	);
	assert!(
		out.starts_with("File: disk.img\nTotal file size: 36.0 KiB\nNumber of extents: 9\n"),
		"{out}"
	);
	let end = format_view(&view, Some(16 * BLOCK_SIZE + BLOCK_SIZE - 1));
	assert!(end.contains("  >8: logical=0x10000"), "{end}");
	assert!(!end.contains(" 4: logical="), "{end}");
	assert!(format_view(&view, Some(BLOCK_SIZE)).contains("No extent contains offset 0x1000"));
	assert!(format_view(&view, Some(17 * BLOCK_SIZE)).contains("No extent contains offset 0x11000"));
	let all = format_view(&view, None);
	assert_eq!(all.lines().filter(|l| l.contains("logical=")).count(), 9);
	assert!(
		all.contains("  8: logical=0x10000 physical=0x108000 length=0x1000 (4.0 KiB) flags=LAST")
	);
}

#[test]
fn view_recognises_bdiff_files_by_magic_or_extension() {
	let dir = TestDir::new(&std::env::temp_dir(), "view");
	let header = BDiffHeader::new(
		2 * BLOCK_SIZE,
		0,
		vec![DiffRange { logical_offset: BLOCK_SIZE, length: BLOCK_SIZE }],
	);
	let by_magic = dir.path("snapshot.img");
	write_sparse_bdiff(&by_magic, &header);
	assert!(matches!(view_path(&by_magic).unwrap(), ViewResult::BDiff { .. }));

	let upper_ext = dir.path("BROKEN.BDIFF");
	fs::write(&upper_ext, b"not a diff at all, but long enough for a header....").unwrap();
	assert_eq!(code(view_path(&upper_ext)), "CORRUPT");

	let plain = dir.path("plain.bin");
	fs::write(&plain, vec![7u8; 3 * BLOCK_SIZE as usize]).unwrap();
	match view_path(&plain) {
		Ok(ViewResult::Extents { total_bytes, extents, .. }) => {
			assert!(!extents.is_empty());
			assert_eq!(total_bytes, extents.iter().map(|e| e.length).sum::<u64>());
		},
		Ok(other) => panic!("expected extents, got {other:?}"),
		Err(err) => assert_eq!(err.code(), "UNSUPPORTED"),
	}
}

#[test]
fn file_hashes_match_known_digests() {
	let dir = TestDir::new(&std::env::temp_dir(), "hash");
	let abc = dir.path("abc");
	fs::write(&abc, b"abc").unwrap();
	assert_eq!(
		sha256_file(&abc).unwrap(),
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
	);

	let blocks = dir.path("blocks");
	let mut data = vec![0u8; BLOCK_SIZE as usize];
	data.extend(std::iter::repeat_n(b'a', BLOCK_SIZE as usize));
	data.extend_from_slice(b"abc");
	fs::write(&blocks, &data).unwrap();
	let hashes = compute_block_hashes(&blocks).unwrap();
	assert_eq!(hashes.file_size, 2 * BLOCK_SIZE + 3);
	assert_eq!(hashes.block_size, BLOCK_SIZE);
	assert_eq!(hashes.block_count, 3);
	assert_eq!(hashes.block_hashes.len(), 96);
	assert_eq!(hashes.file_sha256, sha256_file(&blocks).unwrap());
	let zero_block = dir.path("zero");
	fs::write(&zero_block, vec![0u8; BLOCK_SIZE as usize]).unwrap();
	assert_eq!(hex(&hashes.block_hashes[0..32]), sha256_file(&zero_block).unwrap());
	assert_eq!(
		hex(&hashes.block_hashes[64..96]),
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
	);
	let empty = dir.path("empty");
	fs::write(&empty, b"").unwrap();
	let none = compute_block_hashes(&empty).unwrap();
	assert_eq!((none.block_count, none.block_hashes.len()), (0, 0));
}

fn hex(bytes: &[u8]) -> String {
	bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn engine_names_round_trip() {
	for (name, request) in [
		("auto", EngineRequest::Auto),
		("metadata-only", EngineRequest::MetadataOnly),
		("clone-base", EngineRequest::CloneBase),
		("content", EngineRequest::Content),
	] {
		assert_eq!(EngineRequest::parse(name).unwrap(), request);
	}
	assert_eq!(code(EngineRequest::parse("Auto")), "INVALID_INPUT");
	assert_eq!(code(EngineRequest::parse("")), "INVALID_INPUT");
	assert_eq!(CaptureEngine::MetadataOnly.to_string(), "metadata-only");
	assert_eq!(CaptureEngine::CloneBase.as_str(), "clone-base");
	assert_eq!(CaptureEngine::Content.to_string(), "content");
	assert_eq!(TargetOs::Linux.as_str(), "linux");
	assert_eq!(TargetOs::MacOs.as_str(), "macos");
	assert_eq!(TargetOs::Windows.as_str(), "windows");
	assert_eq!(TargetOs::Other.as_str(), "other");
}

#[test]
fn engine_fallback_reasons_name_the_missing_capability() {
	let ready =
		ProbeFacts { block_map: true, clone_ok: true, shared_verified: true, rewrite_verified: true };
	let reason = |fs: &str, probe: ProbeFacts| {
		select_engine(TargetOs::Linux, fs, &probe, EngineRequest::Auto).unwrap()
	};
	assert_eq!(reason("XFS", ready), (CaptureEngine::MetadataOnly, None));
	assert_eq!(reason("btrfs", ready), (CaptureEngine::MetadataOnly, None));
	let (engine, why) = reason("overlayfs", ready);
	assert_eq!(engine, CaptureEngine::Content);
	assert!(why.unwrap().starts_with("overlayfs layers can span separate backing block devices"));
	assert_eq!(
		reason("ext4", ready).1.unwrap(),
		"filesystem 'ext4' is not an allowlisted CoW filesystem (XFS/btrfs); using content diffing"
	);
	assert_eq!(
		reason("xfs", ProbeFacts { block_map: false, ..ready }).1.unwrap(),
		"filesystem 'xfs' does not support safe FIEMAP extent maps; using content diffing"
	);
	for probe in [
		ProbeFacts { clone_ok: false, ..ready },
		ProbeFacts { shared_verified: false, ..ready },
		ProbeFacts { rewrite_verified: false, ..ready },
	] {
		assert_eq!(
			reason("xfs", probe).1.unwrap(),
			"filesystem 'xfs' did not verify CoW reflink block sharing and divergence; using content diffing"
		);
	}
	let refused =
		select_engine(TargetOs::Linux, "ext4", &ready, EngineRequest::MetadataOnly).unwrap_err();
	assert_eq!(refused.code(), "UNSUPPORTED");
	assert!(refused.to_string().contains("'ext4' is not an allowlisted"));
	let clone =
		select_engine(TargetOs::Windows, "ReFS", &ready, EngineRequest::CloneBase).unwrap_err();
	assert!(clone.to_string().contains("clone-base is not available on windows"));
	assert_eq!(
		select_engine(TargetOs::MacOs, "apfs", &ready, EngineRequest::Auto).unwrap(),
		(CaptureEngine::MetadataOnly, None)
	);
	assert_eq!(
		select_engine(TargetOs::MacOs, "hfs", &ready, EngineRequest::Auto).unwrap().1.unwrap(),
		"filesystem 'hfs' is not APFS; using content diffing"
	);
	assert_eq!(
		select_engine(
			TargetOs::MacOs,
			"apfs",
			&ProbeFacts { rewrite_verified: false, ..ready },
			EngineRequest::Auto
		)
		.unwrap()
		.1
		.unwrap(),
		"APFS did not verify clone block sharing and divergence on this volume; using content diffing"
	);
}

fn extent(logical: u64, physical: u64, length: u64, shared: bool) -> Extent {
	Extent { logical_offset: logical, physical_offset: physical, length, shared }
}

#[test]
fn range_diff_rejects_overlapping_extents_and_oversized_files() {
	let overlapping = [
		extent(0, 0, 3 * BLOCK_SIZE, false),
		extent(2 * BLOCK_SIZE, 100 * BLOCK_SIZE, BLOCK_SIZE, false),
	];
	assert_eq!(code(diff_ranges(&overlapping, None, 8 * BLOCK_SIZE, 0)), "INVALID_INPUT");
	let three = [
		extent(0, 0, BLOCK_SIZE, false),
		extent(2 * BLOCK_SIZE, 10 * BLOCK_SIZE, 2 * BLOCK_SIZE, false),
		extent(3 * BLOCK_SIZE, 20 * BLOCK_SIZE, BLOCK_SIZE, false),
	];
	assert_eq!(code(diff_ranges(&three, None, 8 * BLOCK_SIZE, 0)), "INVALID_INPUT");
	assert_eq!(
		code(diff_ranges(&[], Some(&overlapping), 8 * BLOCK_SIZE, 8 * BLOCK_SIZE)),
		"INVALID_INPUT"
	);

	assert_eq!(diff_ranges(&[], None, MAX_OFFSET, MAX_OFFSET).unwrap(), Vec::new());
	assert_eq!(code(diff_ranges(&[], None, MAX_OFFSET + 1, 0)), "INVALID_INPUT");
	assert_eq!(code(diff_ranges(&[], None, 0, MAX_OFFSET + 1)), "INVALID_INPUT");
}

#[test]
fn range_diff_treats_extents_as_shared_only_when_both_sides_say_so() {
	let size = 4 * BLOCK_SIZE;
	let shared_both = diff_ranges(
		&[extent(0, 50 * BLOCK_SIZE, size, true)],
		Some(&[extent(0, 50 * BLOCK_SIZE, size, true)]),
		size,
		size,
	)
	.unwrap();
	assert_eq!(shared_both, Vec::new());
	let one_side = [extent(0, 50 * BLOCK_SIZE, size, true)];
	let other_side = [extent(0, 50 * BLOCK_SIZE, size, false)];
	let expected = vec![DiffRange { logical_offset: 0, length: size }];
	assert_eq!(diff_ranges(&one_side, Some(&other_side), size, size).unwrap(), expected);
	assert_eq!(diff_ranges(&other_side, Some(&one_side), size, size).unwrap(), expected);
}

fn write_file(path: &Path, data: &[u8]) {
	let mut f = File::create(path).unwrap();
	f.write_all(data).unwrap();
	f.sync_all().unwrap();
}

fn create(dir: &TestDir, target: &Path, base: &Path) -> PathBuf {
	let out = dir.path("t.bdiff");
	create_diff(&CreateOptions {
		bdiff_output: &out,
		target_file: target,
		base_file: Some(base),
		engine: EngineRequest::Content,
		base_block_hashes: None,
		base_size: None,
		verify: false,
		max_target_bytes: None,
		range_budget: None,
	})
	.unwrap();
	out
}

fn apply(
	diff: &Path,
	out: &Path,
	base: Option<&Path>,
	sha: Option<&str>,
) -> Result<blockdiff::ApplyResult, BlockdiffError> {
	apply_diff(&ApplyOptions {
		bdiff_input: diff,
		target_file: out,
		base_file: base,
		expected_base_sha256: sha,
		allow_no_base: false,
		verify: false,
	})
}

#[test]
fn apply_refuses_a_base_of_the_wrong_size_or_content_on_every_test_filesystem() {
	for root in test_roots() {
		for base_len in [3 * BLOCK_SIZE as usize, 300 * 1024 + 123] {
			let dir = TestDir::new(&root, "wrongbase");
			let base = dir.path("base");
			let target = dir.path("target");
			let base_data = patterned(base_len, 1);
			let mut target_data = base_data.clone();
			target_data[BLOCK_SIZE as usize + 5] ^= 0xff;
			write_file(&base, &base_data);
			write_file(&target, &target_data);
			let diff = create(&dir, &target, &base);
			let base_sha = sha256_file(&base).unwrap();

			let longer = dir.path("longer");
			let mut longer_data = base_data.clone();
			longer_data.extend_from_slice(&[9u8; 4096]);
			write_file(&longer, &longer_data);
			let shorter = dir.path("shorter");
			write_file(&shorter, &base_data[..base_len - 1]);
			let swapped = dir.path("swapped");
			let mut swapped_data = base_data.clone();
			swapped_data[base_len - 1] ^= 0x01;
			write_file(&swapped, &swapped_data);

			for (name, candidate, sha) in [
				("longer", &longer, None),
				("shorter", &shorter, None),
				("longer-with-sha", &longer, Some(base_sha.as_str())),
			] {
				let out = dir.path(&format!("out-{name}"));
				assert_eq!(
					code(apply(&diff, &out, Some(candidate), sha)),
					"BASE_SIZE_MISMATCH",
					"{name} on {}",
					root.display()
				);
				assert!(!out.exists(), "{name} left an output file on {}", root.display());
			}

			let out = dir.path("out-swapped");
			let err = apply(&diff, &out, Some(&swapped), Some(&base_sha)).unwrap_err();
			assert_eq!(err.code(), "BASE_HASH_MISMATCH", "{}", root.display());
			assert!(err.to_string().contains(&base_sha));
			assert!(!out.exists());

			let out = dir.path("out-upper");
			let upper = base_sha.to_ascii_uppercase();
			apply(&diff, &out, Some(&base), Some(&upper)).unwrap();
			assert_eq!(fs::read(&out).unwrap(), target_data, "{}", root.display());

			let out = dir.path("out-plain");
			apply(&diff, &out, Some(&base), None).unwrap();
			assert_eq!(fs::read(&out).unwrap(), target_data);

			let out = dir.path("out-none");
			assert_eq!(code(apply(&diff, &out, None, None)), "BASE_SIZE_MISMATCH");
			assert!(!out.exists());
		}
	}
}

#[test]
fn apply_reproduces_targets_whose_changes_sit_at_large_sparse_offsets() {
	for root in test_roots() {
		let dir = TestDir::new(&root, "sparse");
		let base = dir.path("base");
		let target = dir.path("target");
		let size = (64u64 << 20) + 123;
		for path in [&base, &target] {
			let f = File::create(path).unwrap();
			f.set_len(size).unwrap();
		}
		let mut t = OpenOptions::new().write(true).open(&target).unwrap();
		for (offset, byte) in [(0x0345_6000u64, 0xabu8), (0x0_0102_0000, 0xcd), (size - 1, 0xef)] {
			t.seek(SeekFrom::Start(offset)).unwrap();
			t.write_all(&[byte; 1]).unwrap();
		}
		t.sync_all().unwrap();
		drop(t);
		let diff = create(&dir, &target, &base);
		let out = dir.path("out");
		apply(&diff, &out, Some(&base), None).unwrap();
		assert_eq!(fs::metadata(&out).unwrap().len(), size);
		assert_eq!(sha256_file(&out).unwrap(), sha256_file(&target).unwrap(), "{}", root.display());
		let mut file = File::open(&diff).unwrap();
		let (header, _, _) = read_and_validate_header(&mut file, &diff).unwrap();
		let offsets: Vec<u64> = header.ranges.iter().map(|r| r.logical_offset).collect();
		assert_eq!(offsets, vec![0x0_0102_0000, 0x0345_6000, size - (size % BLOCK_SIZE)]);
	}
}
