use std::{
	collections::HashMap,
	io::{Read, Write},
	panic::{AssertUnwindSafe, catch_unwind},
	str,
	sync::{Arc, Mutex, mpsc},
	time::{Duration, Instant},
};

use napi::{
	Env, Error, Result,
	bindgen_prelude::*,
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use portable_pty::{Child, CommandBuilder, PtySize, native_pty_system};

/// The process a supervised PTY runs: started without fork on macOS (see `supervised_pty`), by `portable-pty`
/// elsewhere.
#[cfg(target_os = "macos")]
pub(crate) type SupervisedPtyChild = crate::spawn::SpawnedChild;
#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) type SupervisedPtyChild = Box<dyn Child + Send + Sync>;

/// Portable Unix PTY retained by the task supervisor, never by the legacy session registry.
#[cfg(unix)]
pub(crate) struct SupervisedPty {
	pub child: SupervisedPtyChild,
	pub master: Box<dyn portable_pty::MasterPty + Send>,
}

#[cfg(unix)]
type SupervisedPtyParts = (SupervisedPty, Box<dyn Read + Send>, Box<dyn Write + Send>);
#[cfg(unix)]
pub(crate) fn supervised_pty(
	intent: &crate::task_supervisor::CommandIntent,
	columns: u16,
	rows: u16,
) -> std::io::Result<SupervisedPtyParts> {
	let pair = native_pty_system()
		.openpty(PtySize { rows, cols: columns, pixel_width: 0, pixel_height: 0 })
		.map_err(std::io::Error::other)?;
	let reader = pair.master.try_clone_reader().map_err(std::io::Error::other)?;
	let writer = pair.master.take_writer().map_err(std::io::Error::other)?;
	let fd =
		pair.master.as_raw_fd().ok_or_else(|| std::io::Error::other("PTY descriptor unavailable"))?;
	let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
	if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
		return Err(std::io::Error::last_os_error());
	}
	let mut command = if let Some(shell) = &intent.shell {
		let mut command = CommandBuilder::new(shell.program.process_text());
		command.args(shell.args.iter().map(|arg| arg.process_text()));
		command
	} else {
		let mut command = CommandBuilder::new("/bin/sh");
		command.arg("-c");
		command
	};
	command.arg(intent.command.process_text());
	if let Some(cwd) = &intent.cwd {
		command.cwd(cwd.process_text());
	}
	if intent.inherit_env == Some(false) {
		command.env_clear();
	}
	if let Some(env) = &intent.env {
		for (key, value) in env {
			command.env(key, value.process_text());
		}
	}
	// portable-pty establishes a session/process group before exec on Unix.
	#[cfg(not(target_os = "macos"))]
	let child = pair.slave.spawn_command(command).map_err(std::io::Error::other)?;
	#[cfg(target_os = "macos")]
	let child = spawn_on_replica(&command, pair.master.as_ref())?;
	drop(pair.slave);
	Ok((SupervisedPty { child, master: pair.master }, reader, writer))
}

/// Starts `command` on the PTY's replica in a session of its own, with the program, arguments, directory and
/// environment `portable-pty` would give it, through `posix_spawn` instead of fork: once memory pressure has made
/// libmalloc load its stack-logging support, every fork() of the host prints a notice to its stderr, and fork copies
/// the host's page tables. The directory is the command's if it is one, else the home directory; `SHELL` is set when
/// the environment has none.
#[cfg(target_os = "macos")]
fn spawn_on_replica(
	command: &CommandBuilder,
	master: &dyn portable_pty::MasterPty,
) -> std::io::Result<crate::spawn::SpawnedChild> {
	use std::ffi::OsString;
	use std::os::unix::ffi::OsStringExt;
	let replica =
		master.tty_name().ok_or_else(|| std::io::Error::other("PTY replica has no name"))?;
	let replica = std::ffi::CString::new(OsStringExt::into_vec(replica.into_os_string()))
		.map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?;
	let mut env: Vec<(OsString, OsString)> =
		command.iter_full_env_as_str().map(|(key, value)| (key.into(), value.into())).collect();
	if !env.iter().any(|(key, _)| key == "SHELL") {
		env.push(("SHELL".into(), command.get_shell().into()));
	}
	let directory = command
		.get_cwd()
		.map(std::path::PathBuf::from)
		.filter(|directory| directory.is_dir())
		.unwrap_or_else(|| home_directory(command));
	let argv = command.get_argv();
	let request = crate::spawn::SpawnRequest::new(
		&argv[0],
		argv[1..].iter().cloned(),
		env,
		Some(&directory),
		true,
		crate::spawn::SignalDefaults::Terminal,
	)?;
	crate::spawn::spawn_on_terminal(&request, &replica).map(crate::spawn::SpawnedChild::new)
}

/// `HOME`, else the user's home directory from the password database, else `/`, as `portable-pty` finds it.
#[cfg(target_os = "macos")]
fn home_directory(command: &CommandBuilder) -> std::path::PathBuf {
	use std::os::unix::ffi::OsStrExt;
	if let Some(home) = command.get_env("HOME").and_then(|home| home.to_str()) {
		return home.into();
	}
	let entry = unsafe { libc::getpwuid(libc::getuid()) };
	if entry.is_null() {
		return "/".into();
	}
	let directory = unsafe { std::ffi::CStr::from_ptr((*entry).pw_dir) };
	std::ffi::OsStr::from_bytes(directory.to_bytes()).into()
}

#[napi(object)]
pub struct PtyStartOptions<'env> {
	pub command: String,
	pub cwd: Option<String>,
	pub env: Option<HashMap<String, String>>,
	pub timeout_ms: Option<u32>,
	pub signal: Option<Unknown<'env>>,
	pub cols: Option<u16>,
	pub rows: Option<u16>,
	pub shell: Option<String>,
	pub shell_args: Option<Vec<String>>,
	pub command_transport: Option<String>,
	pub close_stdin_after_command: Option<bool>,
	/// False starts the shell with `env` alone, nothing inherited from this process beside it.
	pub inherit_env: Option<bool>,
}

#[napi(object)]
pub struct PtyRunResult {
	pub exit_code: Option<i32>,
	pub cancelled: bool,
	pub timed_out: bool,
}

#[derive(Clone)]
struct PtyRunConfig {
	command: String,
	cwd: Option<String>,
	env: Option<HashMap<String, String>>,
	cols: u16,
	rows: u16,
	shell: Option<String>,
	shell_args: Option<Vec<String>>,
	command_transport: Option<String>,
	timeout_ms: Option<u32>,
	close_stdin_after_command: bool,
	inherit_env: bool,
}

enum ReaderEvent {
	Chunk(String),
	Done,
}

enum ControlMessage {
	Input(String),
	Resize(u16, u16),
	Kill,
}

struct PtySessionCore {
	control_tx: mpsc::Sender<ControlMessage>,
}

#[napi]
#[derive(Default)]
pub struct PtySession {
	core: Arc<Mutex<Option<PtySessionCore>>>,
}

#[napi]
impl PtySession {
	#[napi(constructor)]
	pub fn new() -> Self {
		Self::default()
	}

	#[napi]
	pub fn start<'env>(
		&self,
		env: &'env Env,
		options: PtyStartOptions<'env>,
		#[napi(ts_arg_type = "((error: Error | null, chunk: string) => void) | undefined | null")]
		on_chunk: Option<ThreadsafeFunction<String>>,
	) -> Result<PromiseRaw<'env, PtyRunResult>> {
		let _ = options.signal;
		let run_config = PtyRunConfig {
			command: options.command,
			cwd: options.cwd,
			env: options.env,
			cols: options.cols.unwrap_or(120).clamp(20, 400),
			rows: options.rows.unwrap_or(40).clamp(5, 200),
			shell: options.shell,
			shell_args: options.shell_args,
			command_transport: options.command_transport,
			timeout_ms: options.timeout_ms,
			close_stdin_after_command: options.close_stdin_after_command.unwrap_or(false),
			inherit_env: options.inherit_env.unwrap_or(true),
		};
		let core = Arc::clone(&self.core);
		let (control_tx, control_rx) = mpsc::channel::<ControlMessage>();
		{
			let mut guard =
				core.lock().map_err(|_| Error::from_reason("PTY session lock poisoned"))?;
			if guard.is_some() {
				return Err(Error::from_reason("PTY session already running"));
			}
			*guard = Some(PtySessionCore { control_tx });
		}
		env.spawn_future(async move {
			let result = tokio::task::spawn_blocking(move || {
				catch_unwind(AssertUnwindSafe(|| run_pty_sync(run_config, on_chunk, control_rx)))
					.unwrap_or_else(|_| Err(Error::from_reason("PTY execution panicked")))
			})
			.await;
			let mut guard =
				core.lock().map_err(|_| Error::from_reason("PTY session lock poisoned"))?;
			*guard = None;
			match result {
				Ok(inner) => inner,
				Err(error) => Err(Error::from_reason(format!("PTY execution task failed: {error}"))),
			}
		})
	}

	#[napi]
	pub fn write(&self, data: String) -> Result<()> {
		self.send_control(ControlMessage::Input(data))
	}

	#[napi]
	pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
		self.send_control(ControlMessage::Resize(cols.clamp(20, 400), rows.clamp(5, 200)))
	}

	#[napi]
	pub fn kill(&self) -> Result<()> {
		self.send_control(ControlMessage::Kill)
	}
}

impl PtySession {
	fn send_control(&self, message: ControlMessage) -> Result<()> {
		let guard = self.core.lock().map_err(|_| Error::from_reason("PTY session lock poisoned"))?;
		let core = guard.as_ref().ok_or_else(|| Error::from_reason("PTY session is not running"))?;
		core
			.control_tx
			.send(message)
			.map_err(|_| Error::from_reason("PTY session is no longer available"))
	}
}

fn run_pty_sync(
	config: PtyRunConfig,
	on_chunk: Option<ThreadsafeFunction<String>>,
	control_rx: mpsc::Receiver<ControlMessage>,
) -> Result<PtyRunResult> {
	let pty_system = native_pty_system();
	let pair = open_pair(pty_system.as_ref(), config.cols, config.rows)?;
	let command = build_command(&config);
	let mut child = pair
		.slave
		.spawn_command(command)
		.map_err(|err| Error::from_reason(format!("Failed to spawn PTY command: {err}")))?;
	drop(pair.slave);
	let master = pair.master;
	// Capture IDs before setup errors can return and leak a running child.
	let child_pid = child.process_id().and_then(|value| i32::try_from(value).ok());
	#[cfg(unix)]
	let process_group_id = master.process_group_leader().filter(|pgid| *pgid > 0);
	#[cfg(not(unix))]
	let process_group_id: Option<i32> = None;
	let (mut writer, reader_thread, reader_rx) =
		prepare_pty_io(&mut child, &master, &config, child_pid, process_group_id)?;
	let started = Instant::now();
	let timeout = config
		.timeout_ms
		.filter(|value| *value > 0)
		.map(|value| Duration::from_millis(u64::from(value)));
	let mut timed_out = false;
	let mut cancelled = false;
	let mut reader_done = false;
	let mut exit_code: Option<i32> = None;
	let mut terminate_requested = false;
	let mut reader_drain_deadline: Option<Instant> = None;
	let mut run_error: Option<String> = None;
	while exit_code.is_none() || !reader_done {
		if !terminate_requested && timeout.is_some_and(|limit| started.elapsed() >= limit) {
			timed_out = true;
			terminate_pty_processes(&mut child, child_pid, process_group_id);
			terminate_requested = true;
			reader_drain_deadline = Some(Instant::now() + Duration::from_millis(300));
		}
		let mut sink_writer = std::io::sink();
		let writer_ref = writer.as_deref_mut().unwrap_or(&mut sink_writer);
		let control_state = PtyControlState {
			cancelled: &mut cancelled,
			terminate_requested: &mut terminate_requested,
			reader_drain_deadline: &mut reader_drain_deadline,
		};
		drain_control(
			&control_rx,
			writer_ref,
			master.as_ref(),
			&mut child,
			child_pid,
			process_group_id,
			control_state,
		);
		drain_reader(&reader_rx, &on_chunk, &mut reader_done);
		if exit_code.is_none() && run_error.is_none() {
			match child.try_wait() {
				Ok(Some(status)) => {
					exit_code = Some(i32::try_from(status.exit_code()).unwrap_or(i32::MAX));
					if !reader_done && reader_drain_deadline.is_none() {
						reader_drain_deadline = Some(Instant::now() + Duration::from_millis(300));
					}
				},
				Ok(None) => {},
				Err(err) => {
					run_error = Some(format!("Failed checking PTY status: {err}"));
					terminate_pty_processes(&mut child, child_pid, process_group_id);
					terminate_requested = true;
					reader_drain_deadline = Some(Instant::now() + Duration::from_millis(300));
				},
			}
		}
		if reader_drain_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
			break;
		}
		if exit_code.is_none() || !reader_done {
			let wait = reader_drain_deadline.map_or(Duration::from_millis(16), |deadline| {
				deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(16))
			});
			match reader_rx.recv_timeout(wait) {
				Ok(ReaderEvent::Chunk(chunk)) => emit_chunk(&chunk, on_chunk.as_ref()),
				Ok(ReaderEvent::Done) | Err(mpsc::RecvTimeoutError::Disconnected) => reader_done = true,
				Err(mpsc::RecvTimeoutError::Timeout) => {},
			}
		}
	}
	if exit_code.is_none() && run_error.is_none() {
		match child.wait() {
			Ok(status) => exit_code = Some(i32::try_from(status.exit_code()).unwrap_or(i32::MAX)),
			Err(err) => run_error = Some(format!("Failed waiting PTY process: {err}")),
		}
	}
	drop(writer);
	drop(master);
	finalize_reader(&reader_rx, &on_chunk, &mut reader_done);
	let _ = reader_thread.join();
	if let Some(error) = run_error {
		return Err(Error::from_reason(error));
	}
	Ok(PtyRunResult { exit_code, cancelled, timed_out })
}

fn open_pair(
	system: &(dyn portable_pty::PtySystem + Send),
	cols: u16,
	rows: u16,
) -> Result<portable_pty::PtyPair> {
	let size = PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
	system.openpty(size).map_err(|err| Error::from_reason(format!("Failed to open PTY: {err}")))
}

fn build_command(config: &PtyRunConfig) -> CommandBuilder {
	let shell = config.shell.as_deref().unwrap_or("sh");
	let lower = shell.to_lowercase();
	let mut cmd = CommandBuilder::new(shell);
	if let Some(args) = config.shell_args.as_ref() {
		for arg in args {
			cmd.arg(arg);
		}
	} else if config.command_transport.as_deref() != Some("stdin")
		&& (lower.ends_with("cmd.exe") || lower.ends_with("cmd"))
	{
		cmd.arg("/c");
	} else if config.command_transport.as_deref() != Some("stdin")
		&& (lower.contains("powershell") || lower.contains("pwsh"))
	{
		cmd.arg("-Command");
	} else if config.command_transport.as_deref() != Some("stdin") {
		cmd.arg("-c");
	}
	if config.command_transport.as_deref() != Some("stdin") {
		cmd.arg(&config.command);
	}
	if let Some(cwd) = config.cwd.as_ref() {
		cmd.cwd(cwd);
	}
	if !config.inherit_env {
		cmd.env_clear();
	}
	if let Some(env) = config.env.as_ref() {
		for (key, value) in env {
			cmd.env(key, value);
		}
	}
	cmd
}

struct PtyControlState<'a> {
	cancelled: &'a mut bool,
	terminate_requested: &'a mut bool,
	reader_drain_deadline: &'a mut Option<Instant>,
}

fn drain_control(
	control_rx: &mpsc::Receiver<ControlMessage>,
	writer: &mut dyn Write,
	master: &(dyn portable_pty::MasterPty + Send),
	child: &mut Box<dyn Child + Send + Sync>,
	child_pid: Option<i32>,
	process_group_id: Option<i32>,
	control_state: PtyControlState<'_>,
) {
	for _ in 0..64 {
		match control_rx.try_recv() {
			Ok(ControlMessage::Input(data)) => {
				let _ = writer.write_all(data.as_bytes());
				let _ = writer.flush();
			},
			Ok(ControlMessage::Resize(cols, rows)) => {
				let _ = master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
			},
			Ok(ControlMessage::Kill) => {
				*control_state.cancelled = true;
				if !*control_state.terminate_requested {
					terminate_pty_processes(child, child_pid, process_group_id);
					*control_state.terminate_requested = true;
					*control_state.reader_drain_deadline =
						Some(Instant::now() + Duration::from_millis(300));
				}
			},
			Err(mpsc::TryRecvError::Empty) | Err(mpsc::TryRecvError::Disconnected) => break,
		}
	}
}

fn drain_reader(
	reader_rx: &mpsc::Receiver<ReaderEvent>,
	on_chunk: &Option<ThreadsafeFunction<String>>,
	reader_done: &mut bool,
) {
	for _ in 0..256 {
		match reader_rx.try_recv() {
			Ok(ReaderEvent::Chunk(chunk)) => emit_chunk(&chunk, on_chunk.as_ref()),
			Ok(ReaderEvent::Done) | Err(mpsc::TryRecvError::Disconnected) => {
				*reader_done = true;
				break;
			},
			Err(mpsc::TryRecvError::Empty) => break,
		}
	}
}

fn finalize_reader(
	reader_rx: &mpsc::Receiver<ReaderEvent>,
	on_chunk: &Option<ThreadsafeFunction<String>>,
	reader_done: &mut bool,
) {
	let deadline = Instant::now() + Duration::from_millis(if cfg!(windows) { 500 } else { 50 });
	while !*reader_done && Instant::now() < deadline {
		match reader_rx.recv_timeout(Duration::from_millis(5)) {
			Ok(ReaderEvent::Chunk(chunk)) => emit_chunk(&chunk, on_chunk.as_ref()),
			Ok(ReaderEvent::Done) | Err(mpsc::RecvTimeoutError::Disconnected) => *reader_done = true,
			Err(mpsc::RecvTimeoutError::Timeout) => {},
		}
	}
}

fn reader_loop(reader: &mut Box<dyn Read + Send>, reader_tx: mpsc::Sender<ReaderEvent>) {
	const REPLACEMENT: &str = "\u{FFFD}";
	let mut buf = vec![0u8; 65540];
	let mut pending = 0;
	loop {
		match reader.read(&mut buf[pending..65536]) {
			Ok(0) | Err(_) => break,
			Ok(n) => {
				pending += n;
				pending = emit_utf8_chunks(&mut buf, pending, &reader_tx, REPLACEMENT);
			},
		}
	}
	for chunk in buf[..pending].utf8_chunks() {
		if !chunk.valid().is_empty() {
			let _ = reader_tx.send(ReaderEvent::Chunk(chunk.valid().to_string()));
		}
		if !chunk.invalid().is_empty() {
			let _ = reader_tx.send(ReaderEvent::Chunk(REPLACEMENT.to_string()));
		}
	}
	let _ = reader_tx.send(ReaderEvent::Done);
}

fn emit_utf8_chunks(
	buf: &mut [u8],
	mut pending: usize,
	reader_tx: &mpsc::Sender<ReaderEvent>,
	replacement: &str,
) -> usize {
	while pending > 0 {
		match str::from_utf8(&buf[..pending]) {
			Ok(text) => {
				let _ = reader_tx.send(ReaderEvent::Chunk(text.to_string()));
				return 0;
			},
			Err(error) => {
				let valid = error.valid_up_to();
				if valid > 0 {
					let text = unsafe { str::from_utf8_unchecked(&buf[..valid]) };
					let _ = reader_tx.send(ReaderEvent::Chunk(text.to_string()));
					buf.copy_within(valid..pending, 0);
					pending -= valid;
				}
				match error.error_len() {
					Some(invalid) => {
						let _ = reader_tx.send(ReaderEvent::Chunk(replacement.to_string()));
						buf.copy_within(invalid..pending, 0);
						pending -= invalid;
					},
					None => break,
				}
			},
		}
	}
	pending
}

fn terminate_pty_processes(
	child: &mut Box<dyn Child + Send + Sync>,
	_child_pid: Option<i32>,
	#[cfg_attr(not(unix), allow(unused_variables))] process_group_id: Option<i32>,
) {
	#[cfg(unix)]
	if let Some(pgid) = process_group_id {
		unsafe {
			libc::kill(-pgid, libc::SIGTERM);
		}
	}
	let _ = child.kill();
	#[cfg(unix)]
	if let Some(pgid) = process_group_id {
		std::thread::sleep(Duration::from_millis(50));
		unsafe {
			libc::kill(-pgid, libc::SIGKILL);
		}
	}
}
type PtyIoHandles =
	(Option<Box<dyn Write + Send>>, std::thread::JoinHandle<()>, mpsc::Receiver<ReaderEvent>);
#[allow(clippy::borrowed_box, clippy::type_complexity)]
fn prepare_pty_io(
	child: &mut Box<dyn Child + Send + Sync>,
	master: &Box<dyn portable_pty::MasterPty + Send>,
	config: &PtyRunConfig,
	child_pid: Option<i32>,
	process_group_id: Option<i32>,
) -> Result<PtyIoHandles> {
	let mut abort_err = |reason: &str, msg: String| {
		terminate_pty_processes(child, child_pid, process_group_id);
		Error::from_reason(format!("{reason}: {msg}"))
	};
	let writer = master.take_writer();
	let mut writer =
		Some(writer.map_err(|err| abort_err("Failed to create PTY writer", format!("{err}")))?);
	#[cfg(windows)]
	if let Some(w) = writer.as_mut() {
		let _ = w.write_all(b"\x1b[1;1R");
		let _ = w.flush();
	}
	if config.command_transport.as_deref() == Some("stdin")
		&& let Some(w) = writer.as_mut()
	{
		w.write_all(config.command.as_bytes())
			.map_err(|err| abort_err("Failed writing PTY stdin command", format!("{err}")))?;
		let terminator: &[u8] = if config.close_stdin_after_command { b"\n\x04" } else { b"\n" };
		w.write_all(terminator)
			.map_err(|err| abort_err("Failed finalizing PTY stdin command", format!("{err}")))?;
		w.flush().map_err(|err| abort_err("Failed flushing PTY stdin command", format!("{err}")))?;
	}
	let reader = master.try_clone_reader();
	let mut reader =
		reader.map_err(|err| abort_err("Failed to create PTY reader", format!("{err}")))?;
	let (reader_tx, reader_rx) = mpsc::channel::<ReaderEvent>();
	let reader_thread = std::thread::spawn(move || {
		let _ = catch_unwind(AssertUnwindSafe(|| reader_loop(&mut reader, reader_tx)));
	});
	Ok((writer, reader_thread, reader_rx))
}

fn emit_chunk(text: &str, callback: Option<&ThreadsafeFunction<String>>) {
	if let Some(callback) = callback {
		callback.call(Ok(text.to_string()), ThreadsafeFunctionCallMode::NonBlocking);
	}
}
