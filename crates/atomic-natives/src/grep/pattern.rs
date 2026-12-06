// Regex hygiene and matcher construction for native grep.

use std::borrow::Cow;

use grep_regex::RegexMatcherBuilder;
use napi::bindgen_prelude::{Error, Result};

// ---------------------------------------------------------------------------
// Regex brace sanitization
// ---------------------------------------------------------------------------

/// Check if `bytes[start]` (which must be `b'{'`) begins a valid repetition
/// quantifier: `{N}`, `{N,}`, or `{N,M}` where N and M are decimal digits.
/// Returns the byte index of the closing `}` if valid.
fn find_valid_repetition(bytes: &[u8], start: usize) -> Option<usize> {
	let len = bytes.len();
	let mut i = start + 1;
	// Must start with at least one digit.
	if i >= len || !bytes[i].is_ascii_digit() {
		return None;
	}
	while i < len && bytes[i].is_ascii_digit() {
		i += 1;
	}
	if i >= len {
		return None;
	}
	if bytes[i] == b'}' {
		return Some(i);
	}
	if bytes[i] != b',' {
		return None;
	}
	i += 1;
	if i >= len {
		return None;
	}
	// After comma: optional digits then `}`.
	while i < len && bytes[i].is_ascii_digit() {
		i += 1;
	}
	if i < len && bytes[i] == b'}' {
		return Some(i);
	}
	None
}

fn find_braced_escape_end(bytes: &[u8], start: usize) -> Option<usize> {
	let mut i = start + 1;
	while i < bytes.len() {
		if bytes[i] == b'}' {
			return Some(i);
		}
		i += 1;
	}
	None
}

/// Escape `{` and `}` that don't form valid repetition quantifiers.
///
/// Patterns like `${platform}` or `a{b}` contain braces the regex engine
/// rejects as malformed repetitions. Since such braces can never be valid
/// regex syntax, turning them into `\{` / `\}` is semantics-preserving
/// and avoids confusing error messages for callers who pass literal text
/// fragments (e.g. JS template strings).
fn sanitize_braces(pattern: &str) -> Cow<'_, str> {
	let bytes = pattern.as_bytes();
	if !bytes.contains(&b'{') && !bytes.contains(&b'}') {
		return Cow::Borrowed(pattern);
	}

	let len = bytes.len();
	let mut result = String::with_capacity(len + 8);
	let mut modified = false;
	let mut i = 0;

	while i < len {
		// Pass escaped characters through unchanged.
		if bytes[i] == b'\\' && i + 1 < len {
			result.push('\\');
			i += 1;
			// The next character is the escaped literal; push it regardless.
			// Safety: index is in bounds (checked above).
			let ch = pattern[i..].chars().next().expect("non-empty slice has a char");
			result.push(ch);
			i += ch.len_utf8();
			if matches!(ch, 'p' | 'P' | 'x' | 'u') && i < len && bytes[i] == b'{' {
				if let Some(end) = find_braced_escape_end(bytes, i) {
					result.push_str(&pattern[i..=end]);
					i = end + 1;
				} else {
					result.push_str(&pattern[i..]);
					i = len;
				}
			}
			continue;
		}

		if bytes[i] == b'{' {
			if let Some(end) = find_valid_repetition(bytes, i) {
				result.push_str(&pattern[i..=end]);
				i = end + 1;
				continue;
			}
			result.push_str("\\{");
			i += 1;
			modified = true;
			continue;
		}

		if bytes[i] == b'}' {
			result.push_str("\\}");
			i += 1;
			modified = true;
			continue;
		}

		let ch = pattern[i..].chars().next().expect("non-empty slice has a char");
		result.push(ch);
		i += ch.len_utf8();
	}

	if modified { Cow::Owned(result) } else { Cow::Borrowed(pattern) }
}

/// Escape unescaped parentheses after a group-syntax regex error.
///
/// Search patterns like `fetchAnthropicProvider(` are common literal snippets,
/// but the regex engine parses the trailing `(` as the start of a capture
/// group. When the parser already reported invalid group syntax, escaping any
/// remaining literal parentheses preserves useful search behavior without
/// changing valid regexes.
fn escape_unescaped_parentheses(pattern: &str) -> Cow<'_, str> {
	let bytes = pattern.as_bytes();
	if !bytes.contains(&b'(') && !bytes.contains(&b')') {
		return Cow::Borrowed(pattern);
	}

	let mut result = String::with_capacity(pattern.len() + 4);
	let mut modified = false;
	let mut i = 0;

	while i < bytes.len() {
		if bytes[i] == b'\\' && i + 1 < bytes.len() {
			result.push('\\');
			i += 1;
			let ch = pattern[i..].chars().next().expect("non-empty slice has a char");
			result.push(ch);
			i += ch.len_utf8();
			continue;
		}

		let ch = pattern[i..].chars().next().expect("non-empty slice has a char");
		if matches!(ch, '(' | ')') {
			result.push('\\');
			modified = true;
		}
		result.push(ch);
		i += ch.len_utf8();
	}

	if modified { Cow::Owned(result) } else { Cow::Borrowed(pattern) }
}

fn build_regex_matcher(
	pattern: &str,
	ignore_case: bool,
	multiline: bool,
	dfa_bytes: Option<usize>,
) -> std::result::Result<grep_regex::RegexMatcher, grep_regex::Error> {
	// CRLF mode makes multi-line `^` and `$` treat `\r\n` as a line end, like ripgrep's `--crlf`. It also sets a
	// `\r\n` line terminator, which the searcher would reject as a mismatch with its own `\n`, so that is cleared.
	let mut builder = RegexMatcherBuilder::new();
	builder.case_insensitive(ignore_case).multi_line(multiline).crlf(true).line_terminator(None);
	if let Some(bytes) = dfa_bytes {
		builder.dfa_size_limit(bytes);
	}
	builder.build(pattern)
}

/// Patterns whose built matchers [`cached_matcher`] keeps, most recently used last.
const CACHED_MATCHERS: usize = 32;

/// The most memory a kept matcher's lazy DFA may hold on each thread that uses it. A matcher built for one search
/// frees its DFA when the search ends, so [`build_matcher`] lets it grow as large as ripgrep does; a kept one would hold
/// it until it is evicted.
const CACHED_MATCHER_DFA_BYTES: usize = 2 << 20;

type MatcherKey = (String, bool, bool);

static MATCHERS: std::sync::Mutex<
	std::collections::VecDeque<(MatcherKey, grep_regex::RegexMatcher)>,
> = std::sync::Mutex::new(std::collections::VecDeque::new());

/// [`build_matcher`], keeping the last [`CACHED_MATCHERS`] matchers built. Building a pattern with Unicode classes,
/// such as `\d`, can take half a millisecond, more than matching it against 64 KB of text; a history search matches
/// the same pattern against batch after batch, on the engine's thread and on pattern workers alike (#7111). A pattern
/// that fails to build is built again on each call, so its error stays the same.
pub fn cached_matcher(
	pattern: &str,
	ignore_case: bool,
	multiline: bool,
) -> Result<grep_regex::RegexMatcher> {
	let mut cache = MATCHERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
	if let Some(at) = cache.iter().position(|((cached, case, lines), _)| {
		cached == pattern && *case == ignore_case && *lines == multiline
	}) {
		let entry = cache.remove(at).expect("position is in range");
		let matcher = entry.1.clone();
		cache.push_back(entry);
		return Ok(matcher);
	}
	drop(cache);
	let matcher =
		build_sized_matcher(pattern, ignore_case, multiline, Some(CACHED_MATCHER_DFA_BYTES))?;
	let mut cache = MATCHERS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
	// Another thread may have built the same pattern meanwhile: keep one of them.
	if !cache.iter().any(|((cached, case, lines), _)| {
		cached == pattern && *case == ignore_case && *lines == multiline
	}) {
		if cache.len() >= CACHED_MATCHERS {
			cache.pop_front();
		}
		cache.push_back(((pattern.to_owned(), ignore_case, multiline), matcher.clone()));
	}
	Ok(matcher)
}

pub fn build_matcher(
	pattern: &str,
	ignore_case: bool,
	multiline: bool,
) -> Result<grep_regex::RegexMatcher> {
	build_sized_matcher(pattern, ignore_case, multiline, None)
}

fn build_sized_matcher(
	pattern: &str,
	ignore_case: bool,
	multiline: bool,
	dfa_bytes: Option<usize>,
) -> Result<grep_regex::RegexMatcher> {
	let sanitized = sanitize_braces(pattern);
	match build_regex_matcher(sanitized.as_ref(), ignore_case, multiline, dfa_bytes) {
		Ok(matcher) => Ok(matcher),
		Err(err) => {
			let message = err.to_string();
			if message.contains("unclosed group") || message.contains("unopened group") {
				let escaped = escape_unescaped_parentheses(sanitized.as_ref());
				if escaped.as_ref() != sanitized.as_ref() {
					return build_regex_matcher(escaped.as_ref(), ignore_case, multiline, dfa_bytes)
						.map_err(|retry_err| Error::from_reason(format!("Regex error: {retry_err}")));
				}
			}
			Err(Error::from_reason(format!("Regex error: {message}")))
		},
	}
}

#[cfg(test)]
mod tests {
	use super::{escape_unescaped_parentheses, sanitize_braces};

	#[test]
	fn preserves_unicode_property_escapes() {
		assert_eq!(sanitize_braces(r"\p{Greek}").as_ref(), r"\p{Greek}");
	}

	#[test]
	fn preserves_hex_brace_escapes() {
		assert_eq!(sanitize_braces(r"\x{41}").as_ref(), r"\x{41}");
	}

	#[test]
	fn preserves_malformed_braced_escapes() {
		assert_eq!(sanitize_braces(r"\p{Greek").as_ref(), r"\p{Greek");
	}

	#[test]
	fn escapes_non_quantifier_braces() {
		assert_eq!(sanitize_braces("${platform}").as_ref(), "$\\{platform\\}");
	}

	#[test]
	fn preserves_valid_quantifiers() {
		assert_eq!(sanitize_braces("a{2,4}").as_ref(), "a{2,4}");
	}

	#[test]
	fn preserves_escaped_parentheses() {
		assert_eq!(escape_unescaped_parentheses(r"foo\(bar\)").as_ref(), r"foo\(bar\)");
	}

	#[test]
	fn escapes_literal_parentheses() {
		assert_eq!(
			escape_unescaped_parentheses("fetchAnthropicProvider(").as_ref(),
			r"fetchAnthropicProvider\("
		);
		assert_eq!(
			escape_unescaped_parentheses("fetchAnthropicProvider()").as_ref(),
			r"fetchAnthropicProvider\(\)"
		);
	}

	// #7111: a history search matches one pattern against batch after batch; building it again each time cost more
	// than the match.
	#[test]
	fn cached_matchers_match_as_built_ones_and_keep_each_options_own() {
		use grep_matcher::Matcher;
		let text = b"Total 1234567 items\nno digits here";
		for (pattern, ignore_case) in [(r"\d{7}", false), (r"TOTAL", true), (r"TOTAL", false)] {
			let built = super::build_matcher(pattern, ignore_case, true).unwrap();
			let cached = super::cached_matcher(pattern, ignore_case, true).unwrap();
			let again = super::cached_matcher(pattern, ignore_case, true).unwrap();
			assert_eq!(
				cached.find(text).unwrap(),
				built.find(text).unwrap(),
				"{pattern} {ignore_case}"
			);
			assert_eq!(
				again.find(text).unwrap(),
				built.find(text).unwrap(),
				"{pattern} {ignore_case}"
			);
		}
		assert!(super::cached_matcher("TOTAL", false, true).unwrap().find(text).unwrap().is_none());
		assert!(super::cached_matcher("TOTAL", true, true).unwrap().find(text).unwrap().is_some());
		for _ in 0..2 {
			let error = super::cached_matcher("[z-a]", false, true).map(|_| ()).unwrap_err();
			assert!(error.to_string().contains("Regex error"), "{error}");
		}
		for index in 0..super::CACHED_MATCHERS * 2 {
			let pattern = format!("x{index}y");
			let matcher = super::cached_matcher(&pattern, false, true).unwrap();
			assert!(matcher.is_match(format!("ax{index}yb").as_bytes()).unwrap());
		}
		assert!(super::MATCHERS.lock().unwrap().len() <= super::CACHED_MATCHERS);
		// Each pattern built is kept, beside the others, for the next batch to use.
		let kept_as = |pattern: &str, ignore_case: bool, multiline: bool| {
			super::MATCHERS.lock().unwrap().iter().any(|((cached, case, lines), _)| {
				cached == pattern && *case == ignore_case && *lines == multiline
			})
		};
		let kept = |pattern: &str| kept_as(pattern, false, true);
		for pattern in ["kept-a", "kept-b", "kept-c"] {
			super::cached_matcher(pattern, false, true).unwrap();
			assert!(kept(pattern), "{pattern} is cached");
		}
		assert!(
			kept("kept-a") && kept("kept-b"),
			"a new pattern does not push out the ones before it"
		);
		// The same pattern built with other options is kept beside it, as a matcher of its own.
		super::cached_matcher("kept-a", true, true).unwrap();
		assert!(
			kept_as("kept-a", true, true) && kept("kept-a"),
			"kept-a is cached with each case option"
		);
		super::cached_matcher("kept-a", false, false).unwrap();
		assert!(
			kept_as("kept-a", false, false) && kept("kept-a"),
			"kept-a is cached with each multi-line option"
		);
	}

	#[test]
	fn a_pattern_with_an_unbalanced_parenthesis_matches_it_literally() {
		use grep_matcher::Matcher;
		for build in [super::build_matcher, super::cached_matcher] {
			let matcher = build("fetchProvider(", false, false).unwrap();
			assert!(matcher.is_match(b"await fetchProvider(config)").unwrap());
			assert!(!matcher.is_match(b"await fetchProvider").unwrap());
		}
	}
}
