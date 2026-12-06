use super::*;

fn command_at(path: &std::path::Path, terminal: CommandTerminal) -> Arc<CommandTask> {
	Arc::new(CommandTask {
		intent: CommandIntent {
			kind: CommandTaskKind::Command,
			command: format!("echo UNSUPERVISED > \"{}\"", path.display()).into(),
			description: None,
			cwd: None,
			env: None,
			shell: None,
			inherit_env: None,
			terminal,
			execution_timeout_ms: None,
			parent_task_id: None,
		},
		options: CommandResourceOptions {
			sink: Some(CommandOutputSink::Drained),
			..Default::default()
		},
		background: AtomicBool::new(false),
		output: Mutex::new(OutputStore::new(
			path.with_extension("output"),
			COMMAND_LIVE_BYTES,
			FOREGROUND_SPILL_BYTES,
			TASK_DISK_BYTES,
		)),
		input: Mutex::new(InputQueue::default()),
		resize: Mutex::new(None),
		setup: Mutex::new(None),
		setup_changed: Condvar::new(),
		worker: Mutex::new(None),
		finished: AtomicBool::new(false),
		deferred: AtomicBool::new(false),
	})
}
#[test]
fn conpty_assignment_refusal_never_runs_marker_and_joins_output_worker() {
	let path = std::env::temp_dir().join(format!("atomic-conpty-refusal-{}", std::process::id()));
	assert!(!path.exists());
	let command = command_at(&path, CommandTerminal::Pty { columns: 80, rows: 24 });
	let failure = match spawn(&command, true) {
		Ok(_) => panic!("uncontained ConPTY command launched"),
		Err(failure) => failure,
	};
	assert_eq!(failure.error.code, "ContainmentUnavailable");
	assert_eq!(failure.cleanup, Cleanup::Reaped {});
	assert!(!path.exists(), "command ran before assignment");
	assert_eq!(Arc::strong_count(&command), 1, "output worker was not joined");
}
#[test]
fn conpty_create_process_failure_closes_console_and_joins_output_worker() {
	let path =
		std::env::temp_dir().join(format!("atomic-conpty-spawn-refusal-{}", std::process::id()));
	let mut command = command_at(&path, CommandTerminal::Pty { columns: 80, rows: 24 });
	Arc::get_mut(&mut command).unwrap().intent.shell = Some(CommandShell {
		program: "C:\\atomic-nonexistent-directory\\missing.exe".into(),
		args: vec![],
	});
	let failure = match spawn(&command, false) {
		Ok(_) => panic!("missing executable launched"),
		Err(failure) => failure,
	};
	assert_eq!(failure.error.code, "SpawnFailed");
	assert_eq!(failure.cleanup, Cleanup::Reaped {});
	assert_eq!(Arc::strong_count(&command), 1, "failed setup detached its reader");
	assert!(!path.exists());
}
fn settled_pipe_command(command: &str) -> TaskRecord {
	let actor = Actor::new();
	let scope = OwnerScope::Session { session_id: "windows-ended-processes".into() };
	let owner = actor.open(&actor.bind(scope.clone()), scope).unwrap();
	let intent = CommandIntent {
		kind: CommandTaskKind::Command,
		command: command.into(),
		description: None,
		cwd: None,
		env: None,
		shell: None,
		inherit_env: None,
		terminal: CommandTerminal::Pipe {},
		execution_timeout_ms: None,
		parent_task_id: None,
	};
	actor.start_command(&owner, intent, "ended".into()).unwrap();
	let deadline = Instant::now() + Duration::from_secs(20);
	let record = loop {
		let record = actor.snapshot(&owner).unwrap().tasks[0].clone();
		if matches!(record.execution, Execution::Settled { .. })
			&& !matches!(record.cleanup, Cleanup::Active {} | Cleanup::Draining {})
		{
			break record;
		}
		assert!(Instant::now() < deadline, "the command never settled: {record:?}");
		std::thread::sleep(PROCESS_POLL);
	};
	actor.shutdown();
	assert_eq!(record.cleanup, Cleanup::Reaped {}, "every process in the job ended");
	record
}
fn ended_names(record: &TaskRecord) -> Option<(u32, Vec<String>)> {
	match &record.execution {
		Execution::Settled {
			result: TaskResult::Completed { exit_code: Some(code), ended_processes, .. },
		} if *code == 0.0 => ended_processes.as_ref().map(|ended| {
			(
				ended.count,
				ended.names.iter().map(|name| name.process_text().to_ascii_lowercase()).collect(),
			)
		}),
		other => panic!("{other:?}"),
	}
}
#[test]
fn a_process_still_running_when_the_shell_exits_is_named_without_the_console_host() {
	let record = settled_pipe_command("start \"\" /b ping -n 30 127.0.0.1 >NUL 2>NUL");
	assert_eq!(ended_names(&record), Some((1, vec!["ping.exe".to_owned()])));
}
#[test]
fn a_helper_that_already_exited_is_not_named() {
	let record = settled_pipe_command(
		"ping -n 1 127.0.0.1 >NUL 2>NUL & start \"\" /b ping -n 30 127.0.0.1 >NUL 2>NUL",
	);
	assert_eq!(ended_names(&record), Some((1, vec!["ping.exe".to_owned()])));
}
#[test]
fn a_command_that_leaves_nothing_running_names_nothing() {
	let record = settled_pipe_command("ping -n 1 127.0.0.1 >NUL 2>NUL");
	assert_eq!(ended_names(&record), None);
}
#[test]
fn the_named_processes_are_capped_and_the_count_is_exact() {
	let record = settled_pipe_command(
		"for /l %i in (1,1,5) do @start \"\" /b ping -n 30 127.0.0.1 >NUL 2>NUL",
	);
	assert_eq!(ended_names(&record), Some((5, vec!["ping.exe".to_owned(); 3])));
}
