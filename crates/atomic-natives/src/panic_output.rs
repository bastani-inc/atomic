//! Where this module's panic messages go. Rust prints a panic's message to standard error even when the panic is caught
//! and reaches JavaScript as an error, and while Atomic's TUI owns the terminal that text lands inside its editor.
//! `setPanicOutput("buffer")` keeps the messages for the host to collect with `takePanicMessages()` instead.
use std::{
	collections::VecDeque,
	mem,
	panic::{self, PanicHookInfo},
	sync::{
		Mutex, MutexGuard, Once, PoisonError, TryLockError,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
	thread,
};

use napi_derive::napi;

/// The most messages the buffer keeps: a further one replaces the oldest, which is counted as dropped.
const MAX_MESSAGES: usize = 64;
/// The most bytes kept of one message: a longer one is cut at a character boundary and ends with [`TRUNCATED`].
const MAX_MESSAGE_BYTES: usize = 16 * 1024;
const TRUNCATED: &str = "… [truncated]";
/// How often a panicking thread tries for the buffer before it counts its message as dropped rather than wait.
const LOCK_ATTEMPTS: usize = 100;

/// Where this module's panic messages go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum PanicOutput {
	/// Standard error, as Rust prints them (the default).
	#[napi(value = "stderr")]
	Stderr,
	/// A buffer that `takePanicMessages()` drains.
	#[napi(value = "buffer")]
	Buffer,
}

/// Sends this module's panic messages to standard error or to the buffer `takePanicMessages()` drains, from now on.
/// Messages already buffered stay there until taken. Until the first call, Rust's own panic hook prints them.
#[napi(js_name = "setPanicOutput")]
pub fn set_panic_output(mode: PanicOutput) {
	static INSTALL: Once = Once::new();
	INSTALL.call_once(|| {
		let print = panic::take_hook();
		panic::set_hook(Box::new(move |info| ROUTER.route(|| describe(info), || print(info))));
	});
	ROUTER.set_buffering(mode == PanicOutput::Buffer);
}

/// Removes and returns the buffered panic messages, oldest first. When messages were dropped since the last call, the
/// first line says how many: the buffer keeps the 64 most recent, each cut to 16 KiB.
#[napi(js_name = "takePanicMessages")]
pub fn take_panic_messages() -> Vec<String> {
	ROUTER.take()
}

static ROUTER: Router = Router::new();

struct Router {
	buffering: AtomicBool,
	messages: Mutex<VecDeque<String>>,
	dropped: AtomicUsize,
}

impl Router {
	const fn new() -> Self {
		Self {
			buffering: AtomicBool::new(false),
			messages: Mutex::new(VecDeque::new()),
			dropped: AtomicUsize::new(0),
		}
	}

	/// Prints a panic or buffers its message, whichever the mode says when the panic gets here. It never waits for the
	/// buffer: a message the buffer is too busy to take is counted as dropped.
	fn route(&self, message: impl FnOnce() -> String, print: impl FnOnce()) {
		if self.buffering.load(Ordering::SeqCst) {
			let message = bounded(message());
			match self.try_lock() {
				// The host can switch to standard error while the message is formatted; it switches with the buffer
				// locked, so once it has, nothing more is buffered.
				Some(mut messages) if self.buffering.load(Ordering::SeqCst) => {
					if messages.len() == MAX_MESSAGES {
						messages.pop_front();
						self.dropped.fetch_add(1, Ordering::SeqCst);
					}
					messages.push_back(message);
					return;
				},
				Some(_) => {},
				None if self.buffering.load(Ordering::SeqCst) => {
					self.dropped.fetch_add(1, Ordering::SeqCst);
					return;
				},
				None => {},
			}
		}
		print();
	}

	fn set_buffering(&self, buffering: bool) {
		let _messages = self.messages.lock().unwrap_or_else(PoisonError::into_inner);
		self.buffering.store(buffering, Ordering::SeqCst);
	}

	fn take(&self) -> Vec<String> {
		let (messages, dropped) = {
			let mut messages = self.messages.lock().unwrap_or_else(PoisonError::into_inner);
			(mem::take(&mut *messages), self.dropped.swap(0, Ordering::SeqCst))
		};
		let mut taken = Vec::with_capacity(messages.len() + 1);
		match dropped {
			0 => {},
			1 => taken.push("1 panic message dropped".to_owned()),
			dropped => taken.push(format!("{dropped} panic messages dropped")),
		}
		taken.extend(messages);
		taken
	}

	fn try_lock(&self) -> Option<MutexGuard<'_, VecDeque<String>>> {
		for _ in 0..LOCK_ATTEMPTS {
			match self.messages.try_lock() {
				Ok(messages) => return Some(messages),
				Err(TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
				Err(TryLockError::WouldBlock) => thread::yield_now(),
			}
		}
		None
	}
}

/// The message Rust's own hook prints, without the thread's OS id or the backtrace note.
fn describe(info: &PanicHookInfo<'_>) -> String {
	let thread = thread::current();
	let name = thread.name().unwrap_or("<unnamed>");
	let payload = info.payload_as_str().unwrap_or("Box<dyn Any>");
	match info.location() {
		Some(location) => format!("thread '{name}' panicked at {location}:\n{payload}"),
		None => format!("thread '{name}' panicked:\n{payload}"),
	}
}

fn bounded(mut message: String) -> String {
	if message.len() > MAX_MESSAGE_BYTES {
		message.truncate(message.floor_char_boundary(MAX_MESSAGE_BYTES - TRUNCATED.len()));
		message.push_str(TRUNCATED);
	}
	message
}

#[cfg(test)]
mod tests {
	use std::{collections::HashSet, process::Command, sync::Barrier};

	use super::*;

	fn buffering() -> Router {
		let router = Router::new();
		router.set_buffering(true);
		router
	}

	fn unprinted(router: &Router, message: impl Into<String>) {
		let message = message.into();
		router.route(|| message, || panic!("a buffered panic was printed"));
	}

	/// The messages among `taken`, and the total the dropped-count lines report.
	fn messages_and_dropped(taken: Vec<String>) -> (Vec<String>, usize) {
		let mut dropped = 0;
		let mut messages = Vec::new();
		for line in taken {
			match line
				.strip_suffix(" panic messages dropped")
				.or(line.strip_suffix(" panic message dropped"))
			{
				Some(count) => dropped += count.parse::<usize>().unwrap(),
				None => messages.push(line),
			}
		}
		(messages, dropped)
	}

	/// Every one of `expected` messages went to exactly one place: printed, taken, or counted as dropped.
	fn assert_each_routed_once(printed: Vec<String>, taken: Vec<String>, expected: usize) {
		let (taken, dropped) = messages_and_dropped(taken);
		let mut seen = HashSet::new();
		for message in taken.iter().chain(&printed) {
			assert!(seen.insert(message), "{message} was routed twice");
		}
		assert_eq!(
			printed.len() + taken.len() + dropped,
			expected,
			"{} printed, {} taken, {dropped} dropped",
			printed.len(),
			taken.len()
		);
	}

	#[test]
	fn the_buffer_keeps_the_most_recent_messages_and_counts_the_ones_it_dropped() {
		let router = buffering();
		for index in 0..MAX_MESSAGES + 6 {
			unprinted(&router, format!("panic {index}"));
		}
		let taken = router.take();
		assert_eq!(taken.len(), MAX_MESSAGES + 1);
		assert_eq!(taken[0], "6 panic messages dropped");
		assert_eq!(taken[1], "panic 6");
		assert_eq!(taken[MAX_MESSAGES], format!("panic {}", MAX_MESSAGES + 5));
		assert_eq!(
			router.take(),
			Vec::<String>::new(),
			"taking drains the buffer and the dropped count"
		);
	}

	#[test]
	fn a_long_message_is_cut_at_a_character_boundary() {
		let router = buffering();
		unprinted(&router, "é".repeat(MAX_MESSAGE_BYTES));
		let taken = router.take();
		assert!(taken[0].len() <= MAX_MESSAGE_BYTES, "{} bytes kept", taken[0].len());
		assert!(taken[0].len() > MAX_MESSAGE_BYTES - 32, "{} bytes kept", taken[0].len());
		assert!(taken[0].ends_with("éé… [truncated]"));
	}

	#[test]
	fn each_message_goes_where_the_mode_says_when_it_arrives() {
		let router = Router::new();
		let mut printed = Vec::new();
		router.route(|| unreachable!("a printed panic was formatted"), || printed.push("first"));
		router.set_buffering(true);
		unprinted(&router, "second");
		router.set_buffering(false);
		router.route(|| unreachable!("a printed panic was formatted"), || printed.push("third"));
		assert_eq!(printed, ["first", "third"]);
		assert_eq!(router.take(), ["second"], "a buffered message stays until taken");
	}

	#[test]
	fn a_panic_formatted_while_the_host_switches_to_stderr_is_printed_not_buffered() {
		let router = buffering();
		let mut printed = false;
		router.route(
			|| {
				router.set_buffering(false);
				"late".to_owned()
			},
			|| printed = true,
		);
		assert!(printed);
		assert_eq!(router.take(), Vec::<String>::new());
	}

	#[test]
	fn a_busy_buffer_drops_the_message_instead_of_blocking_the_panicking_thread() {
		let router = buffering();
		let held = router.messages.lock().unwrap();
		unprinted(&router, "while held");
		drop(held);
		assert_eq!(router.take(), ["1 panic message dropped"]);
	}

	#[test]
	fn a_poisoned_buffer_still_keeps_and_returns_messages() {
		let router = buffering();
		unprinted(&router, "before");
		let poisoner = thread::scope(|scope| {
			scope
				.spawn(|| {
					let _messages = router.messages.lock().unwrap();
					panic!("poisoning the buffer");
				})
				.join()
		});
		assert!(poisoner.is_err() && router.messages.is_poisoned());
		unprinted(&router, "after");
		assert_eq!(router.take(), ["before", "after"]);
		router.set_buffering(false);
		let mut printed = false;
		router.route(|| unreachable!("a printed panic was formatted"), || printed = true);
		assert!(printed, "the mode still switches");
	}

	#[test]
	fn concurrent_panics_while_the_mode_switches_each_go_to_one_place() {
		const THREADS: usize = 8;
		const PANICS: usize = 500;
		let router = Router::new();
		let printed = Mutex::new(Vec::new());
		let start = Barrier::new(THREADS + 1);
		let finished = AtomicUsize::new(0);
		let mut taken = Vec::new();
		thread::scope(|scope| {
			for thread_index in 0..THREADS {
				let (router, printed, start, finished) = (&router, &printed, &start, &finished);
				scope.spawn(move || {
					start.wait();
					for index in 0..PANICS {
						let message = format!("{thread_index}-{index}");
						router
							.route(|| message.clone(), || printed.lock().unwrap().push(message.clone()));
						thread::yield_now();
					}
					finished.fetch_add(1, Ordering::SeqCst);
				});
			}
			start.wait();
			let mut buffering = false;
			while finished.load(Ordering::SeqCst) < THREADS {
				buffering = !buffering;
				router.set_buffering(buffering);
				taken.extend(router.take());
			}
		});
		router.set_buffering(false);
		taken.extend(router.take());
		assert_each_routed_once(printed.into_inner().unwrap(), taken, THREADS * PANICS);
	}

	const SCENARIO: &str = "ATOMIC_TEST_PANIC_OUTPUT_SCENARIO";

	/// Runs [`panic_output_scenario`] in a new process of this test binary, since the panic hook is process-wide and other
	/// tests here panic on purpose.
	fn run_scenario(scenario: &str) -> (String, String) {
		let output = Command::new(std::env::current_exe().unwrap())
			.args(["--exact", "panic_output::tests::panic_output_scenario", "--nocapture"])
			.env(SCENARIO, scenario)
			.env("RUST_BACKTRACE", "0")
			.output()
			.unwrap();
		let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
		let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
		assert!(output.status.success(), "{stdout}\n{stderr}");
		assert!(stdout.contains("1 passed"), "the scenario did not run: {stdout}");
		(stdout, stderr)
	}

	fn caught_on<'scope>(
		scope: &'scope thread::Scope<'scope, '_>,
		name: &str,
		panics: impl FnOnce() + Send + panic::UnwindSafe + 'scope,
	) {
		thread::Builder::new()
			.name(name.to_owned())
			.spawn_scoped(scope, move || assert!(panic::catch_unwind(panics).is_err()))
			.unwrap();
	}

	/// A scenario run by [`run_scenario`]; it passes at once in an ordinary test run.
	#[test]
	fn panic_output_scenario() {
		match std::env::var(SCENARIO).as_deref() {
			Ok("buffer") => buffered_panics(),
			Ok("sequence") => mode_sequence(),
			Ok("switching") => switching_panics(),
			Ok(other) => panic!("unknown scenario {other}"),
			Err(_) => {},
		}
	}

	fn buffered_panics() {
		const WORKERS: usize = 16;
		set_panic_output(PanicOutput::Buffer);
		thread::scope(|scope| {
			caught_on(scope, "str", || panic!("a static message"));
			caught_on(scope, "string", || panic!("a formatted message {}", 7));
			caught_on(scope, "owned", || panic::panic_any(String::from("an owned message")));
			caught_on(scope, "other", || panic::panic_any(7_u32));
			caught_on(scope, "long", || panic!("{}", "x".repeat(MAX_MESSAGE_BYTES)));
			for index in 0..WORKERS {
				caught_on(scope, &format!("worker-{index}"), move || {
					panic!("concurrent panic {index}")
				});
			}
		});
		let taken = take_panic_messages();
		set_panic_output(PanicOutput::Stderr);
		assert_eq!(take_panic_messages(), Vec::<String>::new());
		assert_eq!(taken.len(), 5 + WORKERS, "{taken:#?}");
		let at = format!(" panicked at {}:", file!());
		let message = |name: &str| {
			let prefix = format!("thread '{name}'{at}");
			let found = taken.iter().find(|message| message.starts_with(&prefix));
			let found = found.unwrap_or_else(|| panic!("no message from {name}: {taken:#?}"));
			found[prefix.len()..].split_once('\n').unwrap().1.to_owned()
		};
		assert_eq!(message("str"), "a static message");
		assert_eq!(message("string"), "a formatted message 7");
		assert_eq!(message("owned"), "an owned message");
		assert_eq!(message("other"), "Box<dyn Any>");
		for index in 0..WORKERS {
			assert_eq!(message(&format!("worker-{index}")), format!("concurrent panic {index}"));
		}
		let long = taken.iter().find(|message| message.starts_with("thread 'long'")).unwrap();
		assert!(
			long.len() <= MAX_MESSAGE_BYTES && long.ends_with(&format!("xxx{TRUNCATED}")),
			"{}",
			long.len()
		);
	}

	fn mode_sequence() {
		let caught =
			|message: &'static str| assert!(panic::catch_unwind(|| panic!("{message}")).is_err());
		caught("printed before any mode is set");
		assert_eq!(take_panic_messages(), Vec::<String>::new());
		set_panic_output(PanicOutput::Stderr);
		caught("printed in stderr mode");
		set_panic_output(PanicOutput::Buffer);
		caught("kept in buffer mode");
		set_panic_output(PanicOutput::Stderr);
		caught("printed after switching back");
		let taken = take_panic_messages();
		assert_eq!(taken.len(), 1, "{taken:#?}");
		assert!(taken[0].ends_with("\nkept in buffer mode"), "{taken:#?}");
	}

	fn switching_panics() {
		let finished = AtomicUsize::new(0);
		let mut taken = Vec::new();
		thread::scope(|scope| {
			for thread_index in 0..SWITCHING_THREADS {
				let finished = &finished;
				scope.spawn(move || {
					for index in 0..SWITCHING_PANICS {
						assert!(
							panic::catch_unwind(|| panic!("switching panic {thread_index}-{index}"))
								.is_err()
						);
					}
					finished.fetch_add(1, Ordering::SeqCst);
				});
			}
			let mut buffering = false;
			while finished.load(Ordering::SeqCst) < SWITCHING_THREADS {
				buffering = !buffering;
				set_panic_output(if buffering { PanicOutput::Buffer } else { PanicOutput::Stderr });
				taken.extend(take_panic_messages());
			}
		});
		set_panic_output(PanicOutput::Stderr);
		taken.extend(take_panic_messages());
		for line in taken {
			println!("taken: {}", line.rsplit('\n').next().unwrap());
		}
	}

	const SWITCHING_THREADS: usize = 4;
	const SWITCHING_PANICS: usize = 100;

	#[test]
	fn buffered_panics_of_every_payload_from_several_threads_reach_the_host_and_not_stderr() {
		let (_, stderr) = run_scenario("buffer");
		for text in [
			"panicked",
			"a static message",
			"a formatted message",
			"an owned message",
			"concurrent panic",
		] {
			assert!(!stderr.contains(text), "{text} reached stderr: {stderr}");
		}
	}

	#[test]
	fn panics_print_as_before_until_the_host_buffers_them_and_again_after() {
		let (_, stderr) = run_scenario("sequence");
		for printed in [
			"printed before any mode is set",
			"printed in stderr mode",
			"printed after switching back",
		] {
			assert!(
				stderr.contains(&format!(":\n{printed}\n")),
				"{printed} was not printed: {stderr}"
			);
		}
		assert!(!stderr.contains("kept in buffer mode"), "{stderr}");
	}

	#[test]
	fn real_panics_while_the_host_switches_modes_are_each_printed_or_taken_once() {
		let (stdout, stderr) = run_scenario("switching");
		let printed = stderr
			.lines()
			.filter(|line| line.starts_with("switching panic "))
			.map(str::to_owned)
			.collect();
		let taken = stdout
			.lines()
			.filter_map(|line| line.strip_prefix("taken: "))
			.map(str::to_owned)
			.collect();
		assert_each_routed_once(printed, taken, SWITCHING_THREADS * SWITCHING_PANICS);
	}
}
