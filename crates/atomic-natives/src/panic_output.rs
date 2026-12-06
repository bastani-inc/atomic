//! Where this module's panic messages go. Rust's panic hook prints a panic's message to standard error even when the
//! panic is caught and reaches JavaScript as an error, and while Atomic's TUI owns the terminal that text lands inside its
//! editor. `setPanicOutput("buffer")` keeps the messages for the host to collect with `takePanicMessages()` instead.
//!
//! A panic on a JavaScript thread still prints, after the messages buffered before it: nothing catches a panic in a
//! synchronous export there, so the process aborts, and the unwinder fails before std reports the panic as one that
//! cannot unwind. The few panics napi-rs catches on that thread, in finalizers and threadsafe-function callbacks, print
//! too. So does a panic std reports as unable to unwind, and every panic of a `panic = "abort"` build.
//!
//! On Windows a panic out of a destructor that runs while another panic unwinds ends the process in the C++ runtime's
//! `terminate()`, before std can report it as one that cannot unwind, so no panic says the process aborts. A thread
//! whose panic is buffered sets its own `terminate()` handler, which writes the buffered messages to standard error,
//! waiting at most [`TERMINATE_FLUSH_WAIT`] for them, before it ends the process as the handler before it would.
use std::{
	backtrace::{Backtrace, BacktraceStatus},
	cell::Cell,
	collections::VecDeque,
	fmt::Write as _,
	io::{self, Write},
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
/// The payloads std gives a panic that cannot unwind, after which it aborts the process: one that unwinds into an
/// `extern "C"` function, such as a synchronous `#[napi]` function, and one from a destructor run while unwinding.
const ABORTING_PAYLOADS: [&str; 2] =
	["panic in a function that cannot unwind", "panic in a destructor during cleanup"];

thread_local! {
	/// Whether this thread runs JavaScript: the module registered itself on it.
	static JS_THREAD: Cell<bool> = const { Cell::new(false) };
}

/// Marks each thread that loads the module, the main thread and every worker thread, as a JavaScript thread.
#[napi(module_exports)]
pub fn mark_js_thread() {
	JS_THREAD.set(true);
}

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

/// Sends the messages this module's panic hook prints to standard error or to the buffer `takePanicMessages()` drains,
/// from now on. Messages already buffered stay there until taken. A panic on a JavaScript thread, which aborts the
/// process unless napi-rs catches it, prints in either mode, after the buffered messages. Until the first call, Rust's
/// own panic hook prints them.
#[napi(js_name = "setPanicOutput")]
pub fn set_panic_output(mode: PanicOutput) {
	static INSTALL: Once = Once::new();
	INSTALL.call_once(|| {
		let print = panic::take_hook();
		panic::set_hook(Box::new(move |info| {
			if prints_regardless(info) {
				ROUTER.flush(&mut io::stderr());
				print(info);
			} else if ROUTER.route(|| describe(info), || print(info)) {
				keep_buffer_through_terminate();
			}
		}));
	});
	ROUTER.set_buffering(mode == PanicOutput::Buffer);
}

/// Removes and returns the buffered panic messages, oldest first. When messages were dropped since the last call, the
/// first line says how many: the buffer keeps the 64 most recent, each cut to 16 KiB. A message ends with a backtrace
/// when `RUST_LIB_BACKTRACE` or `RUST_BACKTRACE` asks for one.
#[napi(js_name = "takePanicMessages")]
pub fn take_panic_messages() -> Vec<String> {
	ROUTER.take()
}

static ROUTER: Router = Router::new();

/// After this thread's panic went to the buffer: on Windows, makes the thread's `terminate()` write the buffer first.
fn keep_buffer_through_terminate() {
	#[cfg(windows)]
	terminate_flush::install_on_this_thread();
}

/// How long a `terminate()` handler waits for the buffered messages to be written before it ends the process: standard
/// error can be a pipe nobody reads, or locked by a thread that will not run again.
#[cfg(windows)]
const TERMINATE_FLUSH_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Writes the buffered messages to standard error when the C++ runtime ends the process (see the module's comment).
#[cfg(windows)]
mod terminate_flush {
	use std::{cell::Cell, io, sync::mpsc, thread};

	pub(super) type TerminateHandler = Option<unsafe extern "C" fn()>;

	unsafe extern "C" {
		/// The C runtime's: sets this thread's `terminate()` handler and returns the one it replaces.
		pub(super) fn set_terminate(handler: TerminateHandler) -> TerminateHandler;
	}

	thread_local! {
		/// The handler this thread had before [`on_terminate`], once it is installed.
		static PREVIOUS: Cell<Option<TerminateHandler>> = const { Cell::new(None) };
	}

	/// Makes this thread's `terminate()` write the buffered messages first. A thread installs it once.
	pub(super) fn install_on_this_thread() {
		if PREVIOUS.with(Cell::get).is_some() {
			return;
		}
		// SAFETY: `on_terminate` never returns, as a terminate handler must not.
		let previous = unsafe { set_terminate(Some(on_terminate)) };
		PREVIOUS.with(|cell| cell.set(Some(previous)));
	}

	unsafe extern "C" fn on_terminate() {
		// Another thread writes, so a stuck lock or a pipe nobody reads costs at most the wait, never the abort.
		let (done, finished) = mpsc::channel();
		let writer = thread::Builder::new().name("panic-output-flush".to_owned()).spawn(move || {
			super::ROUTER.flush(&mut io::stderr());
			let _ = done.send(());
		});
		if writer.is_ok() {
			let _ = finished.recv_timeout(super::TERMINATE_FLUSH_WAIT);
		}
		if let Some(Some(previous)) = PREVIOUS.with(Cell::get) {
			// SAFETY: the C runtime's own handler, or one the host set, both of which end the process.
			unsafe { previous() };
		}
		std::process::abort();
	}
}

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

	/// Prints a panic or buffers its message, whichever the mode says when the panic gets here, and says whether it went
	/// to the buffer. It never waits for the buffer: a message the buffer is too busy to take is counted as dropped.
	fn route(&self, message: impl FnOnce() -> String, print: impl FnOnce()) -> bool {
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
					return true;
				},
				Some(_) => {},
				None if self.buffering.load(Ordering::SeqCst) => {
					self.dropped.fetch_add(1, Ordering::SeqCst);
					return true;
				},
				None => {},
			}
		}
		print();
		false
	}

	fn set_buffering(&self, buffering: bool) {
		let _messages = self.messages.lock().unwrap_or_else(PoisonError::into_inner);
		self.buffering.store(buffering, Ordering::SeqCst);
	}

	fn take(&self) -> Vec<String> {
		self.drain(&mut self.messages.lock().unwrap_or_else(PoisonError::into_inner))
	}

	/// Writes the buffered messages to `out`, before a panic that is likely to abort the process. The mode stays as it
	/// is, for a panic that is caught after all. Like [`Router::route`], it never waits for the buffer.
	fn flush(&self, out: &mut impl Write) {
		let Some(mut messages) = self.try_lock() else { return };
		let lines = self.drain(&mut messages);
		drop(messages);
		for line in lines {
			let _ = write!(out, "\n{line}\n");
		}
	}

	/// Empties the locked buffer and the dropped count into the lines `take` returns.
	fn drain(&self, messages: &mut VecDeque<String>) -> Vec<String> {
		let mut lines = Vec::with_capacity(messages.len() + 1);
		match self.dropped.swap(0, Ordering::SeqCst) {
			0 => {},
			1 => lines.push("1 panic message dropped".to_owned()),
			dropped => lines.push(format!("{dropped} panic messages dropped")),
		}
		lines.extend(mem::take(messages));
		lines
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

/// Whether this panic prints in either mode, because the process is likely to abort after it: it is on a JavaScript
/// thread, std reports it as unable to unwind with one of [`ABORTING_PAYLOADS`], or the build aborts on every panic.
fn prints_regardless(info: &PanicHookInfo<'_>) -> bool {
	cfg!(panic = "abort")
		|| JS_THREAD.try_with(Cell::get).unwrap_or(false)
		|| info.payload_as_str().is_some_and(|payload| ABORTING_PAYLOADS.contains(&payload))
}

/// The message Rust's own hook prints, without the thread's OS id or the backtrace note, and with the backtrace
/// `RUST_LIB_BACKTRACE` or `RUST_BACKTRACE` asks for.
fn describe(info: &PanicHookInfo<'_>) -> String {
	let thread = thread::current();
	let name = thread.name().unwrap_or("<unnamed>");
	let payload = info.payload_as_str().unwrap_or("Box<dyn Any>");
	let mut message = match info.location() {
		Some(location) => format!("thread '{name}' panicked at {location}:\n{payload}"),
		None => format!("thread '{name}' panicked:\n{payload}"),
	};
	let backtrace = Backtrace::capture();
	if backtrace.status() == BacktraceStatus::Captured {
		let _ = write!(message, "\nstack backtrace:\n{backtrace}");
		message.truncate(message.trim_end().len());
	}
	message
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
	use std::{
		collections::HashSet,
		io::Read,
		process::{Command, Stdio},
		sync::{Barrier, mpsc},
		time::{Duration, Instant},
	};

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
	fn flushing_prints_the_buffer_once_and_keeps_the_mode() {
		let router = buffering();
		for index in 0..=MAX_MESSAGES {
			unprinted(&router, format!("panic {index}"));
		}
		let mut out = Vec::new();
		router.flush(&mut out);
		let out = String::from_utf8(out).unwrap();
		assert!(out.starts_with("\n1 panic message dropped\n\npanic 1\n\npanic 2\n"), "{out}");
		assert!(out.ends_with(&format!("\npanic {MAX_MESSAGES}\n")), "{out}");
		assert_eq!(router.take(), Vec::<String>::new(), "a flushed message is not taken again");
		unprinted(&router, "after the flush");
		assert_eq!(router.take(), ["after the flush"]);
	}

	#[test]
	fn a_busy_buffer_does_not_block_a_flush() {
		const FLUSH_DEADLINE: Duration = Duration::from_secs(5);
		let router = buffering();
		unprinted(&router, "kept");
		let held = router.messages.lock().unwrap();
		let flushed = thread::scope(|scope| {
			let (done, flushed) = mpsc::channel();
			let router = &router;
			scope.spawn(move || {
				let mut out = Vec::new();
				router.flush(&mut out);
				let _ = done.send(out);
			});
			let result = flushed.recv_timeout(FLUSH_DEADLINE);
			drop(held);
			result
		});
		assert_eq!(flushed.expect("the flush waited for the buffer"), Vec::<u8>::new());
		assert_eq!(router.take(), ["kept"]);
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
	/// tests here panic on purpose, and returns whether it passed, and its standard output and error. `backtrace` says
	/// whether `RUST_BACKTRACE` asks for backtraces.
	fn scenario_output(scenario: &str, backtrace: bool) -> (bool, String, String) {
		let mut command = Command::new(std::env::current_exe().unwrap());
		command
			.args(["--exact", "panic_output::tests::panic_output_scenario", "--nocapture"])
			.env(SCENARIO, scenario)
			.env("RUST_BACKTRACE", if backtrace { "1" } else { "0" })
			.env_remove("RUST_LIB_BACKTRACE");
		// A scenario that aborts leaves no core file behind.
		#[cfg(unix)]
		unsafe {
			std::os::unix::process::CommandExt::pre_exec(&mut command, || {
				let none = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
				if libc::setrlimit(libc::RLIMIT_CORE, &none) == 0 {
					Ok(())
				} else {
					Err(std::io::Error::last_os_error())
				}
			});
		}
		let output = command.output().unwrap();
		let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
		let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
		(output.status.success() && stdout.contains("1 passed"), stdout, stderr)
	}

	/// Runs `scenario` as [`scenario_output`] does, and returns how its process ended if it did within `limit`, ending it
	/// if not.
	fn scenario_ends_within(scenario: &str, limit: Duration) -> Option<std::process::ExitStatus> {
		let mut command = Command::new(std::env::current_exe().unwrap());
		command
			.args(["--exact", "panic_output::tests::panic_output_scenario", "--nocapture"])
			.env(SCENARIO, scenario)
			.env("RUST_BACKTRACE", "0")
			.env_remove("RUST_LIB_BACKTRACE")
			.stdout(Stdio::null())
			.stderr(Stdio::piped());
		#[cfg(unix)]
		unsafe {
			std::os::unix::process::CommandExt::pre_exec(&mut command, || {
				let none = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
				if libc::setrlimit(libc::RLIMIT_CORE, &none) == 0 {
					Ok(())
				} else {
					Err(std::io::Error::last_os_error())
				}
			});
		}
		let mut child = command.spawn().unwrap();
		let mut stderr = child.stderr.take().unwrap();
		let reading = thread::spawn(move || {
			let mut text = String::new();
			let _ = stderr.read_to_string(&mut text);
		});
		let deadline = Instant::now() + limit;
		let ended = loop {
			if let Some(status) = child.try_wait().unwrap() {
				break Some(status);
			}
			if Instant::now() >= deadline {
				let _ = child.kill();
				let _ = child.wait();
				break None;
			}
			thread::sleep(Duration::from_millis(50));
		};
		let _ = reading.join();
		ended
	}

	fn run_scenario(scenario: &str) -> (String, String) {
		let (passed, stdout, stderr) = scenario_output(scenario, false);
		assert!(passed, "{stdout}\n{stderr}");
		(stdout, stderr)
	}

	/// Runs a scenario that ends in an abort, and returns its standard output and error.
	fn aborting_scenario(scenario: &str) -> (String, String) {
		let (passed, stdout, stderr) = scenario_output(scenario, false);
		assert!(
			!passed && !stdout.contains("test result"),
			"the scenario did not abort: {stdout}\n{stderr}"
		);
		(stdout, stderr)
	}

	fn caught_on<'scope>(
		scope: &'scope thread::Scope<'scope, '_>,
		name: &str,
		panics: impl FnOnce() + Send + panic::UnwindSafe + 'scope,
	) -> thread::ScopedJoinHandle<'scope, ()> {
		thread::Builder::new()
			.name(name.to_owned())
			.spawn_scoped(scope, move || assert!(panic::catch_unwind(panics).is_err()))
			.unwrap()
	}

	/// A scenario run by [`run_scenario`]; it passes at once in an ordinary test run.
	#[test]
	fn panic_output_scenario() {
		match std::env::var(SCENARIO).as_deref() {
			Ok("buffer") => buffered_panics(),
			Ok("sequence") => mode_sequence(),
			Ok("switching") => switching_panics(),
			Ok("backtrace") => buffered_backtrace(),
			Ok("js thread") => js_thread_panic(),
			Ok("ffi abort") => aborting_at_an_ffi_boundary(),
			Ok("cleanup abort") => aborting_in_cleanup(),
			Ok("cleanup abort, held") => aborting_in_cleanup_while_held(),
			#[cfg(windows)]
			Ok("terminate handler") => terminate_handler_after_caught_panics(),
			Ok(other) => panic!("unknown scenario {other}"),
			Err(_) => {},
		}
	}

	/// Panics with each kind of payload, one at a time so that none can be dropped, and then from several threads at
	/// once, which may drop some.
	fn buffered_panics() {
		const WORKERS: usize = 16;
		set_panic_output(PanicOutput::Buffer);
		thread::scope(|scope| {
			let _ = caught_on(scope, "str", || panic!("a static message")).join();
			let _ = caught_on(scope, "string", || panic!("a formatted message {}", 7)).join();
			let _ =
				caught_on(scope, "owned", || panic::panic_any(String::from("an owned message"))).join();
			let _ = caught_on(scope, "other", || panic::panic_any(7_u32)).join();
			let _ = caught_on(scope, "long", || panic!("{}", "x".repeat(MAX_MESSAGE_BYTES))).join();
			for index in 0..WORKERS {
				caught_on(scope, &format!("worker-{index}"), move || {
					panic!("concurrent panic {index}")
				});
			}
		});
		let (taken, dropped) = messages_and_dropped(take_panic_messages());
		set_panic_output(PanicOutput::Stderr);
		assert_eq!(take_panic_messages(), Vec::<String>::new());
		assert_eq!(taken.len() + dropped, 5 + WORKERS, "{dropped} dropped: {taken:#?}");
		let at = format!(" panicked at {}:", file!());
		let message = |name: &str| {
			let prefix = format!("thread '{name}'{at}");
			let found = taken.iter().find(|message| message.starts_with(&prefix))?;
			Some(found[prefix.len()..].split_once('\n').unwrap().1.to_owned())
		};
		assert_eq!(message("str").as_deref(), Some("a static message"));
		assert_eq!(message("string").as_deref(), Some("a formatted message 7"));
		assert_eq!(message("owned").as_deref(), Some("an owned message"));
		assert_eq!(message("other").as_deref(), Some("Box<dyn Any>"));
		let long = message("long").unwrap();
		assert!(
			long.len() <= MAX_MESSAGE_BYTES && long.ends_with(&format!("xxx{TRUNCATED}")),
			"{}",
			long.len()
		);
		for index in 0..WORKERS {
			if let Some(worker) = message(&format!("worker-{index}")) {
				assert_eq!(worker, format!("concurrent panic {index}"));
			}
		}
	}

	/// A JavaScript thread's panic between two from other threads. The thread unwinds to its end like the JS thread of a
	/// synchronous export, with no `catch_unwind` of its own.
	fn js_thread_panic() {
		set_panic_output(PanicOutput::Buffer);
		thread::scope(|scope| {
			let _ =
				caught_on(scope, "pool", || panic!("buffered before the JS thread's panic")).join();
		});
		let js = thread::Builder::new()
			.name("js".to_owned())
			.spawn(|| {
				mark_js_thread();
				panic!("the JS thread's panic")
			})
			.unwrap();
		assert!(js.join().is_err());
		thread::scope(|scope| {
			let _ = caught_on(scope, "pool", || panic!("buffered after the JS thread's panic")).join();
		});
		let taken = take_panic_messages();
		set_panic_output(PanicOutput::Stderr);
		assert_eq!(taken.len(), 1, "{taken:#?}");
		assert!(taken[0].ends_with(":\nbuffered after the JS thread's panic"), "{taken:#?}");
	}

	fn buffered_backtrace() {
		set_panic_output(PanicOutput::Buffer);
		assert!(panic::catch_unwind(|| panic!("a traced panic")).is_err());
		let taken = take_panic_messages();
		set_panic_output(PanicOutput::Stderr);
		assert_eq!(taken.len(), 1, "{taken:#?}");
		let (message, backtrace) = taken[0].split_once("\nstack backtrace:\n").unwrap();
		assert!(message.ends_with(":\na traced panic"), "{message}");
		assert!(backtrace.contains("buffered_backtrace"), "{backtrace}");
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

	fn aborting_at_an_ffi_boundary() {
		set_panic_output(PanicOutput::Buffer);
		thread::scope(|scope| {
			let _ = caught_on(scope, "earlier", || panic!("buffered before the abort")).join();
		});
		panics_into_an_ffi_boundary();
	}

	extern "C" fn panics_into_an_ffi_boundary() {
		panic_at_the_caller()
	}

	/// Prints where it was called from, and panics there.
	#[track_caller]
	fn panic_at_the_caller() -> ! {
		println!("panics at {}", std::panic::Location::caller());
		panic!("the panic that aborts")
	}

	fn aborting_in_cleanup() {
		set_panic_output(PanicOutput::Buffer);
		panicking_in_cleanup();
	}

	fn panicking_in_cleanup() {
		struct PanicsWhenDropped;
		impl Drop for PanicsWhenDropped {
			fn drop(&mut self) {
				panic!("the destructor's panic")
			}
		}
		let _ = panic::catch_unwind(|| {
			let _dropped_while_unwinding = PanicsWhenDropped;
			panic!("the first panic")
		});
	}

	/// [`aborting_in_cleanup`] while another thread holds what writing the buffered messages needs and never lets go:
	/// standard error on Windows, where a `terminate()` handler writes them, and the buffer elsewhere, where Rust's own
	/// hook then prints its abort report to standard error.
	fn aborting_in_cleanup_while_held() {
		set_panic_output(PanicOutput::Buffer);
		let (held, ready) = mpsc::channel();
		thread::spawn(move || {
			let _stderr = cfg!(windows).then(|| io::stderr().lock());
			let _buffer = cfg!(not(windows)).then(|| ROUTER.messages.lock());
			held.send(()).unwrap();
			loop {
				thread::park();
			}
		});
		ready.recv().unwrap();
		panicking_in_cleanup();
	}

	/// Prints whether a caught panic changed this thread's `terminate()` handler, printed and then buffered.
	#[cfg(windows)]
	fn terminate_handler_after_caught_panics() {
		let current = || {
			// SAFETY: the handler read is put back at once.
			let handler = unsafe { terminate_flush::set_terminate(None) };
			unsafe { terminate_flush::set_terminate(handler) };
			handler.map(|handler| handler as usize)
		};
		set_panic_output(PanicOutput::Stderr);
		let before = current();
		let _ = panic::catch_unwind(|| panic!("a printed panic"));
		println!("printed panic kept the handler: {}", current() == before);
		set_panic_output(PanicOutput::Buffer);
		let _ = panic::catch_unwind(|| panic!("a buffered panic"));
		println!("buffered panic set a handler: {}", current() != before);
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
	fn a_buffered_message_has_the_backtrace_rust_backtrace_asks_for() {
		let (passed, stdout, stderr) = scenario_output("backtrace", true);
		assert!(passed, "{stdout}\n{stderr}");
		assert!(!stderr.contains("panicked"), "{stderr}");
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

	/// Prints each of `texts`, in order, as `stderr` shows them.
	fn assert_printed_in_order(stderr: &str, texts: &[String]) {
		let mut rest = stderr;
		for text in texts {
			let at = rest
				.find(text.as_str())
				.unwrap_or_else(|| panic!("{text:?} was not printed in order: {stderr}"));
			rest = &rest[at + text.len()..];
		}
	}

	#[test]
	fn a_panic_into_an_ffi_boundary_prints_the_buffer_and_itself_before_the_abort() {
		let (stdout, stderr) = aborting_scenario("ffi abort");
		let location = stdout.lines().find_map(|line| line.strip_prefix("panics at ")).unwrap();
		assert_printed_in_order(
			&stderr,
			&[
				format!("thread 'earlier' panicked at {}:", file!()),
				"\nbuffered before the abort\n".to_owned(),
				format!(" panicked at {location}:\nthe panic that aborts\n"),
				"\npanic in a function that cannot unwind\n".to_owned(),
			],
		);
	}

	#[test]
	fn a_panic_on_a_js_thread_prints_the_buffer_and_itself_in_buffer_mode() {
		let (_, stderr) = run_scenario("js thread");
		assert_printed_in_order(
			&stderr,
			&[
				format!("thread 'pool' panicked at {}:", file!()),
				"\nbuffered before the JS thread's panic\n".to_owned(),
				"thread 'js' ".to_owned(),
				"\nthe JS thread's panic\n".to_owned(),
			],
		);
		assert!(!stderr.contains("buffered after"), "{stderr}");
	}

	/// std reports the destructor's panic as one that cannot unwind, then aborts. On Windows the C++ runtime ends the
	/// process before std can, so no such report follows; the buffered messages are written as it aborts.
	#[test]
	fn a_panic_in_a_destructor_while_unwinding_ends_the_process_while_a_thread_holds_what_printing_needs()
	 {
		let status = scenario_ends_within("cleanup abort, held", Duration::from_secs(30));
		let status = status.expect("the process did not end within 30 s");
		assert!(!status.success(), "the process ended as if nothing had failed: {status}");
	}

	#[cfg(windows)]
	#[test]
	fn only_a_buffered_panic_sets_its_threads_terminate_handler() {
		let (stdout, _) = run_scenario("terminate handler");
		assert!(stdout.contains("printed panic kept the handler: true"), "{stdout}");
		assert!(stdout.contains("buffered panic set a handler: true"), "{stdout}");
	}

	#[test]
	fn a_panic_in_a_destructor_while_unwinding_prints_the_buffer_before_the_abort() {
		let (_, stderr) = aborting_scenario("cleanup abort");
		let mut printed =
			vec!["\nthe first panic\n".to_owned(), "\nthe destructor's panic\n".to_owned()];
		if cfg!(not(windows)) {
			printed.push("\npanic in a destructor during cleanup\n".to_owned());
		}
		assert_printed_in_order(&stderr, &printed);
	}
}
