// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Change from upstream: introduce typed error variants so library and N-API callers
// can distinguish unsupported filesystem capabilities from corrupt inputs and I/O failures.

use std::fmt;
use std::io;
use std::path::PathBuf;

/// Typed errors returned by blockdiff operations.
#[derive(Debug)]
pub enum BlockdiffError {
	/// The requested engine or OS/filesystem primitive is unavailable here.
	Unsupported { reason: String },
	/// The `.bdiff` input violates the format specification or is truncated/corrupt.
	Corrupt { reason: String },
	/// The supplied base file's length does not match `header.base_size`.
	BaseSizeMismatch { expected: u64, actual: u64 },
	/// The supplied base file's SHA-256 digest does not match the caller's expected hash.
	BaseHashMismatch { expected: String, actual: String },
	/// A source file has unsafe or unsupported extent flags (for example `DELALLOC` or `DATA_INLINE`).
	UnsafeFileState { offset: u64, flag: &'static str, message: &'static str },
	/// The folder an output is written in, or one above it (`folder`), doesn't meet the output-folder rule, so another
	/// account could rename or replace the output or its temporary file. `problem` says how (for example "can be changed
	/// by other accounts (mode 0777) and isn't sticky"), and `fix` is the sentence that says what to do.
	UnsafeOutputFolder { folder: PathBuf, output: PathBuf, problem: String, fix: String },
	/// Invalid arguments supplied by the caller.
	InvalidInput { reason: String },
	/// Another handle has a file open in a way that stops the operation, such as writing a file to be cloned.
	InUse { reason: String },
	/// The target file is larger than the caller allows a diff to read.
	TargetTooLarge { limit: u64, actual: u64 },
	/// An operating system or filesystem I/O failure.
	Io { context: String, source: io::Error },
}

impl BlockdiffError {
	/// Stable machine-readable error code for FFI and CLI callers.
	pub fn code(&self) -> &'static str {
		match self {
			Self::Unsupported { .. } => "UNSUPPORTED",
			Self::Corrupt { .. } => "CORRUPT",
			Self::BaseSizeMismatch { .. } => "BASE_SIZE_MISMATCH",
			Self::BaseHashMismatch { .. } => "BASE_HASH_MISMATCH",
			Self::UnsafeFileState { .. } => "UNSAFE_FILE_STATE",
			Self::UnsafeOutputFolder { .. } => "UNSAFE_OUTPUT_FOLDER",
			Self::InvalidInput { .. } => "INVALID_INPUT",
			Self::InUse { .. } => "IN_USE",
			Self::TargetTooLarge { .. } => "TARGET_TOO_LARGE",
			Self::Io { .. } => "IO",
		}
	}

	pub fn unsupported(reason: impl Into<String>) -> Self {
		Self::Unsupported { reason: reason.into() }
	}

	pub fn corrupt(reason: impl Into<String>) -> Self {
		Self::Corrupt { reason: reason.into() }
	}

	/// Refuses a target of `actual` bytes when a diff may read at most `limit` bytes of it.
	pub fn check_target_size(actual: u64, limit: Option<u64>) -> Result<(), Self> {
		match limit {
			Some(limit) if actual > limit => Err(Self::TargetTooLarge { limit, actual }),
			_ => Ok(()),
		}
	}

	pub fn invalid_input(reason: impl Into<String>) -> Self {
		Self::InvalidInput { reason: reason.into() }
	}

	pub fn io(context: impl Into<String>, source: io::Error) -> Self {
		Self::Io { context: context.into(), source }
	}
}

impl fmt::Display for BlockdiffError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Unsupported { reason } => write!(f, "Unsupported: {reason}"),
			Self::Corrupt { reason } => write!(f, "Corrupt bdiff file: {reason}"),
			Self::BaseSizeMismatch { expected, actual } => {
				if *actual == 0 && *expected > 0 {
					write!(
						f,
						"Base file size mismatch: bdiff expects a {} ({expected} bytes) base file, but no base file was provided (or base is empty); pass --base <file>",
						crate::format::format_size(*expected)
					)
				} else {
					write!(
						f,
						"Base file size mismatch: bdiff expects {expected} bytes, got {actual} bytes"
					)
				}
			},
			Self::BaseHashMismatch { expected, actual } => {
				write!(f, "Base file checksum mismatch: expected {expected}, got {actual}")
			},
			Self::UnsafeFileState { offset, flag, message } => {
				write!(f, "Unsafe file state: extent at offset {offset:#x} has {flag} flag. {message}.")
			},
			Self::UnsafeOutputFolder { folder, output, problem, fix } => write!(
				f,
				"Atomic won't write '{}': the folder '{}' {problem}, so another account could move or replace the files \
				 Atomic writes under it. {fix}.",
				output.display(),
				folder.display()
			),
			Self::InvalidInput { reason } => write!(f, "Invalid input: {reason}"),
			Self::InUse { reason } => write!(f, "In use: {reason}"),
			Self::TargetTooLarge { limit, actual } => {
				write!(
					f,
					"Target file is {actual} bytes, more than the {limit} bytes this diff may read"
				)
			},
			Self::Io { context, source } => write!(f, "{context}: {source}"),
		}
	}
}

/// `value` as one POSIX shell word: bare when that is safe, otherwise single-quoted.
#[cfg(unix)]
pub(crate) fn shell_word(value: &str) -> String {
	if !value.is_empty()
		&& value.chars().all(|c| c.is_ascii_alphanumeric() || "_./:@=+-".contains(c))
	{
		value.to_string()
	} else {
		format!("'{}'", value.replace('\'', "'\\''"))
	}
}

impl std::error::Error for BlockdiffError {
	fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
		match self {
			Self::Io { source, .. } => Some(source),
			_ => None,
		}
	}
}
