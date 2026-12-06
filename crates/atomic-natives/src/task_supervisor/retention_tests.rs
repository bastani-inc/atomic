use super::*;
use retention::{FINISHED_TASK_HOLD_LIMIT, FINISHED_TASK_RETENTION};

fn owner() -> (Arc<Actor>, OwnerLease) {
	let actor = Actor::new();
	let scope = OwnerScope::Session { session_id: "retention".into() };
	let host = actor.bind(scope.clone());
	let owner = actor.open(&host, scope).unwrap();
	(actor, owner)
}
fn another_owner(actor: &Actor, session: &str) -> OwnerLease {
	let scope = OwnerScope::Session { session_id: session.into() };
	actor.open(&actor.bind(scope.clone()), scope).unwrap()
}
fn intent() -> AgentIntent {
	AgentIntent {
		kind: AgentTaskKind::Agent,
		agent: "fake".into(),
		task: "x".into(),
		description: None,
		cwd: None,
		parent_task_id: None,
	}
}
fn done() -> OutcomeReport {
	OutcomeReport {
		report_id: "done".into(),
		result: TaskResult::Failed {
			code: "test".into(),
			message: "done".into(),
			output: None,
			exit_code: None,
		},
	}
}
fn running(actor: &Actor, owner: &OwnerLease, operation: &str) -> (TaskLease, RunnerLease) {
	let task = actor.start(owner, intent(), operation.into()).unwrap();
	let runner = actor.claim(&task).unwrap();
	(task, runner)
}
fn finish(actor: &Actor, runner: &RunnerLease) {
	actor.outcome(runner, done()).unwrap();
	actor.acknowledge_cleanup(runner, Cleanup::Reaped {}).unwrap();
}
fn finished(actor: &Actor, owner: &OwnerLease, operation: &str) -> TaskLease {
	let (task, runner) = running(actor, owner, operation);
	finish(actor, &runner);
	task
}
fn retained_ids(actor: &Actor, owner: &OwnerLease) -> Vec<String> {
	actor.snapshot(owner).unwrap().tasks.into_iter().map(|task| task.reference.task_id).collect()
}
fn evicted_events(actor: &Actor) -> usize {
	let state = actor.state.lock().unwrap();
	state
		.journal
		.iter()
		.filter(|(_, _, _, event)| matches!(event.payload, TaskEvent::TaskEvicted { .. }))
		.count()
}
fn failure() -> Vec<ResourceFailure> {
	vec![ResourceFailure {
		resource: "process-group:1".into(),
		code: "CleanupUnconfirmed".into(),
		message: "not confirmed".into(),
	}]
}

#[test]
fn finished_tasks_beyond_the_retention_are_evicted_oldest_first_4385() {
	let (a, o) = owner();
	let tasks: Vec<_> = (0..FINISHED_TASK_RETENTION * 4)
		.map(|index| finished(&a, &o, &format!("op-{index}")))
		.collect();
	let ids = retained_ids(&a, &o);
	assert_eq!(ids.len(), FINISHED_TASK_RETENTION);
	let newest: Vec<_> = tasks[FINISHED_TASK_RETENTION * 3..]
		.iter()
		.map(|task| a.task_ref(task).unwrap().task_id)
		.collect();
	assert_eq!(ids, newest);
	assert_eq!(a.state.lock().unwrap().owners[0].tasks.iter().count(), FINISHED_TASK_RETENTION);
	assert_eq!(a.task_ref(&tasks[0]).unwrap_err().code, "TaskEvicted");
	assert_eq!(a.task_ref(&tasks[FINISHED_TASK_RETENTION * 3 - 1]).unwrap_err().code, "TaskEvicted");
	assert!(evicted_events(&a) > 0);
}

#[test]
fn eviction_follows_finish_order_not_admission_order_4385() {
	let (a, o) = owner();
	let (early, early_runner) = running(&a, &o, "early");
	let later: Vec<_> =
		(0..FINISHED_TASK_RETENTION).map(|index| finished(&a, &o, &format!("op-{index}"))).collect();
	finish(&a, &early_runner);
	assert!(a.task_ref(&early).is_ok(), "the task that finished last is the newest finished task");
	assert_eq!(a.task_ref(&later[0]).unwrap_err().code, "TaskEvicted");
	assert!(a.task_ref(&later[1]).is_ok());
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION);
}

#[test]
fn unfinished_tasks_are_never_evicted_4385() {
	let (a, o) = owner();
	let queued = a.start(&o, intent(), "queued".into()).unwrap();
	let (live, _live_runner) = running(&a, &o, "running");
	let (stopping, _stopping_runner) = running(&a, &o, "stopping");
	a.cancel(&stopping, CancelCause::User).unwrap();
	let (quarantined, quarantined_runner) = running(&a, &o, "quarantined");
	a.outcome(&quarantined_runner, done()).unwrap();
	a.acknowledge_cleanup(&quarantined_runner, Cleanup::Quarantined { resources: failure() })
		.unwrap();
	let (failed, failed_runner) = running(&a, &o, "failed");
	a.outcome(&failed_runner, done()).unwrap();
	a.acknowledge_cleanup(&failed_runner, Cleanup::Failed { resources: failure() }).unwrap();
	let (settled, settled_runner) = running(&a, &o, "settled");
	a.outcome(&settled_runner, done()).unwrap();
	for index in 0..FINISHED_TASK_RETENTION * 2 {
		finished(&a, &o, &format!("op-{index}"));
	}
	for task in [&queued, &live, &stopping, &quarantined, &failed, &settled] {
		assert!(a.task_ref(task).is_ok(), "an unfinished task was evicted");
	}
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION + 6);
	a.acknowledge_cleanup(&failed_runner, Cleanup::Reaped {}).unwrap();
	finished(&a, &o, "after");
	assert!(a.task_ref(&failed).is_ok(), "a reaped task is retained as the newest finished task");
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION + 5);
}

#[test]
fn evicted_leases_and_ids_refuse_with_task_evicted_4385() {
	let (a, o) = owner();
	let (first, first_runner) = running(&a, &o, "first");
	finish(&a, &first_runner);
	let first_id = a.task_ref(&first).unwrap().task_id;
	for index in 0..FINISHED_TASK_RETENTION {
		finished(&a, &o, &format!("op-{index}"));
	}
	let h = a.bind(OwnerScope::Session { session_id: "retention".into() });
	for code in [
		a.task_ref(&first).unwrap_err().code,
		a.task_settlement(&first).unwrap_err().code,
		a.cancel(&first, CancelCause::User).unwrap_err().code,
		a.wait(&first, None, false).unwrap_err().code,
		a.wait(&first, Some(&h), true).unwrap_err().code,
		a.output_page(&first, OutputRange { start: "0".into(), maximum_bytes: 1 })
			.err()
			.unwrap()
			.code,
		a.stdin_lease(&first).err().unwrap().code,
		a.state.lock().unwrap().lookup(0, &first_id.as_str().into()).unwrap_err().code,
	] {
		assert_eq!(code, "TaskEvicted");
	}
	assert_eq!(a.claim(&first).unwrap_err().code, "RunnerUnavailable");
	assert_eq!(a.outcome(&first_runner, done()).unwrap_err().code, "StaleAttempt");
	let state = a.state.lock().unwrap();
	let next = state.owners[0].tasks.next_ordinal();
	let environment = a.id;
	for unknown in [
		format!("task-{environment}-0-{next}"),
		format!("task-{environment}-0-00"),
		format!("task-{environment}-0-+0"),
		format!("task-{environment}-1-0"),
		format!("task-{}-0-0", environment + 1),
		"task-0".into(),
	] {
		assert_eq!(
			state.lookup(0, &unknown.as_str().into()).unwrap_err().code,
			"UnknownTask",
			"{unknown}"
		);
	}
	let retained = format!("task-{environment}-0-{}", next - 1);
	assert!(state.lookup(0, &retained.as_str().into()).is_ok());
	drop(state);
	let never_admitted = TaskLease { cap: Cap { task: Some(next), ..first.cap.clone() } };
	let other_generation =
		TaskLease { cap: Cap { generation: first.cap.generation + 1, ..first.cap.clone() } };
	assert_eq!(a.task_ref(&never_admitted).unwrap_err().code, "UnknownTask");
	assert_eq!(a.task_ref(&other_generation).unwrap_err().code, "UnknownTask");
}

#[test]
fn a_task_is_evicted_once_its_watchers_acknowledged_exactly_its_finish_4385() {
	let (a, o) = owner();
	let (lease, _) = a.watch(&o, None).unwrap();
	let first = finished(&a, &o, "first");
	a.drain(&lease).unwrap();
	for index in 0..FINISHED_TASK_RETENTION {
		finished(&a, &o, &format!("op-{index}"));
	}
	assert!(
		a.task_ref(&first).is_ok(),
		"the drain that delivered its finish is not yet acknowledged"
	);
	a.drain(&lease).unwrap();
	assert_eq!(a.task_ref(&first).unwrap_err().code, "TaskEvicted");
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION);
}

#[test]
fn a_settled_wait_stays_observable_after_its_task_is_evicted_4385() {
	let (a, o) = owner();
	let (task, runner) = running(&a, &o, "waited");
	let wait = a.wait(&task, None, false).unwrap();
	finish(&a, &runner);
	for index in 0..FINISHED_TASK_RETENTION {
		finished(&a, &o, &format!("op-{index}"));
	}
	assert_eq!(a.task_ref(&task).unwrap_err().code, "TaskEvicted");
	let settled = a.wait_outcome(&wait).unwrap().unwrap().unwrap();
	assert!(matches!(settled, WaitOutcome::Settled { .. }));
	assert_eq!(a.yield_wait(&wait, YieldReason::Explicit).unwrap(), settled);
	a.dispose_wait(&wait).unwrap();
	let forged = WaitLease { index: wait.index + 1, ..wait.clone() };
	assert_eq!(a.wait_outcome(&forged).unwrap_err().code, "UnknownWait");
}

#[test]
fn an_operation_replayed_after_eviction_admits_a_fresh_task_4385() {
	let (a, o) = owner();
	let first = finished(&a, &o, "replayed");
	assert_eq!(a.start(&o, intent(), "replayed".into()).unwrap().cap, first.cap);
	for index in 0..FINISHED_TASK_RETENTION {
		finished(&a, &o, &format!("op-{index}"));
	}
	let replay = a.start(&o, intent(), "replayed".into()).unwrap();
	assert_ne!(replay.cap, first.cap);
	assert!(a.task_ref(&replay).is_ok());
}

#[test]
fn watchers_keep_finished_tasks_until_they_processed_them_4385() {
	let (a, o) = owner();
	let (lease, _) = a.watch(&o, None).unwrap();
	for index in 0..FINISHED_TASK_RETENTION + 10 {
		finished(&a, &o, &format!("op-{index}"));
	}
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION + 10, "nothing drained yet");
	a.drain(&lease).unwrap();
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_RETENTION + 10,
		"the first drain delivered the finishes; processing is confirmed by the next one"
	);
	a.drain(&lease).unwrap();
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION);
	let delivered = a.drain(&lease).unwrap();
	let evicted: Vec<_> = delivered
		.events
		.iter()
		.filter(|event| matches!(event.payload, TaskEvent::TaskEvicted { .. }))
		.collect();
	assert_eq!(evicted.len(), 10);
	let (second, _) = a.watch(&o, None).unwrap();
	finished(&a, &o, "while-watched");
	a.drain(&lease).unwrap();
	a.drain(&lease).unwrap();
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_RETENTION + 1,
		"the slowest watcher holds eviction"
	);
	a.dispose_subscription(&second);
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_RETENTION,
		"disposing the slow watcher trims"
	);
}

/// Retained tasks a drain leaves a watcher with that held `before` of them: a reset's snapshot, or its evictions.
fn retained_after(drained: SubscriptionDrain, before: usize) -> usize {
	match drained.snapshot {
		Some(snapshot) => snapshot.tasks.len(),
		None => {
			before
				- drained
					.events
					.iter()
					.filter(|event| matches!(event.payload, TaskEvent::TaskEvicted { .. }))
					.count()
		},
	}
}

#[test]
fn a_closed_owner_keeps_every_settlement_until_its_host_trims_it_4385() {
	let (a, o) = owner();
	let (lease, _) = a.watch(&o, None).unwrap();
	let (lagging, _) = a.watch(&o, None).unwrap();
	let queued: Vec<_> = (0..FINISHED_TASK_RETENTION * 2)
		.map(|index| a.start(&o, intent(), format!("op-{index}").into()).unwrap())
		.collect();
	a.begin_close(&o).unwrap();
	let receipt = a.close_receipt(&o).unwrap().expect("unclaimed tasks reap at once");
	assert_eq!(receipt.tasks.len(), queued.len(), "the close keeps every settlement it made");
	let delivered = a.drain(&lease).unwrap();
	assert!(delivered.reset, "the large close recovers through a final snapshot");
	let snapshot = delivered.snapshot.unwrap();
	assert_eq!(snapshot.state, "closed");
	assert_eq!(snapshot.tasks.len(), queued.len(), "the watcher sees every settled task");
	assert_eq!(retained_after(a.drain(&lease).unwrap(), queued.len()), queued.len());
	assert_eq!(
		retained_ids(&a, &o).len(),
		queued.len(),
		"the lagging watcher has not drained the close"
	);
	a.trim_closed(&o).unwrap();
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_RETENTION,
		"the host's trim waits for no watcher"
	);
	assert_eq!(
		retained_after(a.drain(&lease).unwrap(), queued.len()),
		FINISHED_TASK_RETENTION,
		"the watcher receives the trim before it stops"
	);
	assert!(
		queued[..FINISHED_TASK_RETENTION].iter().all(|task| a.task_ref(task).is_err()),
		"the oldest finished tasks were evicted"
	);
	a.dispose_subscription(&lease);
	a.dispose_subscription(&lagging);
	assert_eq!(a.close_receipt(&o).unwrap().unwrap().tasks.len(), FINISHED_TASK_RETENTION);
}

#[test]
fn a_closed_owner_trims_once_its_watchers_are_gone_4385() {
	let (a, o) = owner();
	let (lease, _) = a.watch(&o, None).unwrap();
	for index in 0..FINISHED_TASK_RETENTION * 2 {
		a.start(&o, intent(), format!("op-{index}").into()).unwrap();
	}
	a.begin_close(&o).unwrap();
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION * 2);
	a.dispose_subscription(&lease);
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION);
}

#[test]
fn trimming_an_owner_that_is_not_closed_keeps_its_records_4385() {
	let (a, o) = owner();
	let (lease, _) = a.watch(&o, None).unwrap();
	for index in 0..FINISHED_TASK_RETENTION + 4 {
		finished(&a, &o, &format!("op-{index}"));
	}
	a.trim_closed(&o).unwrap();
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_RETENTION + 4,
		"an open owner waits for its watcher"
	);
	a.dispose_subscription(&lease);
}

#[test]
fn trimming_an_open_owner_leaves_the_closed_owner_trimmed_before_it_alone_7111() {
	let (a, closed) = owner();
	let kept = finished(&a, &closed, "closed-op");
	a.begin_close(&closed).unwrap();
	a.trim_closed(&closed).unwrap();
	let open = another_owner(&a, "still-open");
	finished(&a, &open, "open-op");
	// A trim of an owner that is not closed does nothing: the closed owner keeps its finished tasks.
	a.trim_closed(&open).unwrap();
	assert!(a.task_ref(&kept).is_ok(), "the closed owner was not superseded by an open one");
	assert_eq!(retained_ids(&a, &closed).len(), 1);
}

#[test]
fn trimming_a_superseded_owner_again_keeps_the_owner_that_superseded_it_7111() {
	let (a, first) = owner();
	finished(&a, &first, "first-op");
	a.begin_close(&first).unwrap();
	a.trim_closed(&first).unwrap();
	let second = another_owner(&a, "second");
	let kept = finished(&a, &second, "second-op");
	a.begin_close(&second).unwrap();
	a.trim_closed(&second).unwrap();
	// The first owner is superseded: trimming it again changes nothing, and the second keeps its tasks.
	a.trim_closed(&first).unwrap();
	assert!(a.task_ref(&kept).is_ok(), "the owner that superseded it keeps its finished tasks");
	assert!(retained_ids(&a, &first).is_empty());
}

#[test]
fn canonical_ordinals_parse_only_their_own_prefix() {
	let ordinal = |text: &str| JsString::from(text).canonical_ordinal("task-1-0-");
	assert_eq!(ordinal("task-1-0-0"), Some(0));
	assert_eq!(ordinal("task-1-0-42"), Some(42));
	for rejected in
		["task-1-0-", "task-1-0-042", "task-1-0-+4", "task-1-0--4", "task-1-0-4 ", "task-1-1-4", "4"]
	{
		assert_eq!(ordinal(rejected), None, "{rejected}");
	}
}

#[test]
fn a_held_finished_task_outlives_the_retention_until_released_4385() {
	let (a, o) = owner();
	let held = finished(&a, &o, "held");
	a.retain_record(&held).unwrap();
	let later: Vec<_> =
		(0..FINISHED_TASK_RETENTION).map(|index| finished(&a, &o, &format!("op-{index}"))).collect();
	assert!(a.task_ref(&held).is_ok(), "a held task is skipped, not evicted");
	assert_eq!(
		a.task_ref(&later[0]).unwrap_err().code,
		"TaskEvicted",
		"the oldest unheld task goes instead"
	);
	a.release_record(&held).unwrap();
	assert!(a.task_ref(&held).is_ok(), "releasing within the retention evicts nothing");
	finished(&a, &o, "after-release");
	assert_eq!(a.task_ref(&held).unwrap_err().code, "TaskEvicted");
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION);
}

#[test]
fn held_tasks_beyond_the_retention_are_evicted_as_they_are_released_4385() {
	let (a, o) = owner();
	let tasks: Vec<_> = (0..FINISHED_TASK_RETENTION + 5)
		.map(|index| {
			let (task, runner) = running(&a, &o, &format!("op-{index}"));
			a.retain_record(&task).unwrap();
			finish(&a, &runner);
			task
		})
		.collect();
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_RETENTION + 5,
		"held tasks are never evicted"
	);
	for task in &tasks {
		a.release_record(task).unwrap();
	}
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION);
	for task in &tasks[..5] {
		assert_eq!(a.task_ref(task).unwrap_err().code, "TaskEvicted", "the oldest go first");
	}
	assert!(a.task_ref(&tasks[5]).is_ok());
}

#[test]
fn a_closing_owner_no_longer_honors_holds_4385() {
	let (a, o) = owner();
	for index in 0..FINISHED_TASK_RETENTION + 5 {
		let (task, runner) = running(&a, &o, &format!("op-{index}"));
		a.retain_record(&task).unwrap();
		finish(&a, &runner);
	}
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION + 5);
	a.begin_close(&o).unwrap();
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION);
}

#[test]
fn holds_refuse_unknown_tasks_and_ignore_evicted_ones_4385() {
	let (a, o) = owner();
	let first = finished(&a, &o, "first");
	for index in 0..FINISHED_TASK_RETENTION {
		finished(&a, &o, &format!("op-{index}"));
	}
	assert_eq!(a.retain_record(&first).unwrap_err().code, "TaskEvicted");
	assert_eq!(a.release_record(&first), Ok(()));
	let next = a.state.lock().unwrap().owners[0].tasks.next_ordinal();
	let never_admitted = TaskLease { cap: Cap { task: Some(next), ..first.cap.clone() } };
	assert_eq!(a.retain_record(&never_admitted).unwrap_err().code, "UnknownTask");
	assert_eq!(a.release_record(&never_admitted).unwrap_err().code, "UnknownTask");
	let foreign =
		TaskLease { cap: Cap { environment: first.cap.environment + 1, ..first.cap.clone() } };
	assert_eq!(a.release_record(&foreign).unwrap_err().code, "UnknownTask");
}

#[test]
fn held_tasks_past_the_hold_limit_are_evicted_oldest_first_without_a_release_7111() {
	let (a, o) = owner();
	let (lease, _) = a.watch(&o, None).unwrap();
	let tasks: Vec<_> = (0..FINISHED_TASK_HOLD_LIMIT + 10)
		.map(|index| {
			let (task, runner) = running(&a, &o, &format!("op-{index}"));
			a.retain_record(&task).unwrap();
			finish(&a, &runner);
			a.drain(&lease).unwrap();
			task
		})
		.collect();
	a.drain(&lease).unwrap();
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_HOLD_LIMIT,
		"no hold is ever released, yet the owner keeps at most the hold limit"
	);
	for task in &tasks[..10] {
		assert_eq!(a.task_ref(task).unwrap_err().code, "TaskEvicted", "the oldest go first");
	}
	assert!(tasks[10..].iter().all(|task| a.task_ref(task).is_ok()));
	for task in &tasks[10..] {
		a.release_record(task).unwrap();
	}
	assert_eq!(
		retained_ids(&a, &o).len(),
		FINISHED_TASK_RETENTION,
		"released, they trim to the retention"
	);
	a.dispose_subscription(&lease);
}

#[test]
fn a_closed_owner_keeps_no_finished_tasks_once_a_later_close_is_trimmed_7111() {
	let (a, first) = owner();
	let owners: Vec<_> = std::iter::once(first)
		.chain((1..4).map(|index| another_owner(&a, &format!("retention-{index}"))))
		.collect();
	let mut tasks = Vec::new();
	for (index, o) in owners.iter().enumerate() {
		tasks.push(finished(&a, o, &format!("op-{index}")));
		a.begin_close(o).unwrap();
		a.trim_closed(o).unwrap();
		a.trim_closed(o).unwrap();
		assert!(
			a.task_ref(&tasks[index]).is_ok(),
			"the latest closed owner keeps its finished tasks"
		);
		if index > 0 {
			assert_eq!(
				a.task_ref(&tasks[index - 1]).unwrap_err().code,
				"TaskEvicted",
				"the owner closed before it keeps none"
			);
		}
	}
	let kept: usize = owners.iter().map(|o| a.close_receipt(o).unwrap().unwrap().tasks.len()).sum();
	assert_eq!(kept, 1, "closed owners keep the latest one's finished tasks only");
}

#[test]
fn another_owners_burst_of_events_does_not_reset_an_idle_owners_watcher_7111() {
	let (a, idle) = owner();
	finished(&a, &idle, "idle-task");
	let busy = another_owner(&a, "busy");
	let (lease, _) = a.watch(&idle, None).unwrap();
	assert!(!a.drain(&lease).unwrap().reset);
	for index in 0..FINISHED_TASK_RETENTION * 2 {
		finished(&a, &busy, &format!("busy-{index}"));
	}
	let busy_watch = a.watch(&busy, None).unwrap().0;
	assert!(
		a.state.lock().unwrap().owners[busy.cap.owner].journal_evicted_through > 0,
		"the busy owner's events overflowed the journal"
	);
	let drained = a.drain(&lease).unwrap();
	assert!(!drained.reset, "the idle owner lost no event, so its watcher needs no snapshot");
	assert!(drained.snapshot.is_none());
	assert!(drained.events.is_empty());
	finished(&a, &idle, "idle-again");
	let drained = a.drain(&lease).unwrap();
	assert!(!drained.reset);
	assert_eq!(
		drained.events.iter().filter(|event| event.owner_id == idle.cap.owner_id()).count(),
		drained.events.len()
	);
	assert!(!drained.events.is_empty(), "its own new events still arrive");
	a.dispose_subscription(&lease);
	a.dispose_subscription(&busy_watch);
}

#[test]
fn a_read_only_watcher_that_never_drains_keeps_no_finished_task_7111() {
	let (a, o) = owner();
	let (reader, _) = a.watch_with(&o, None, false).unwrap();
	let (lease, _) = a.watch(&o, None).unwrap();
	// Enough finished tasks that their events outgrow the journal before the reader drains.
	let count = FINISHED_TASK_RETENTION * 4;
	let tasks: Vec<_> = (0..count)
		.map(|index| {
			let task = finished(&a, &o, &format!("op-{index}"));
			a.drain(&lease).unwrap();
			task
		})
		.collect();
	a.drain(&lease).unwrap();
	assert_eq!(retained_ids(&a, &o).len(), FINISHED_TASK_RETENTION, "the reader holds nothing back");
	assert!(
		tasks[..count - FINISHED_TASK_RETENTION].iter().all(|task| a
			.task_ref(task)
			.unwrap_err()
			.code
			== "TaskEvicted")
	);
	let caught_up = a.drain(&reader).unwrap();
	assert!(caught_up.reset, "the reader catches up through a snapshot of what is kept");
	assert_eq!(caught_up.snapshot.unwrap().tasks.len(), FINISHED_TASK_RETENTION);
	a.dispose_subscription(&reader);
	a.dispose_subscription(&lease);
}

/// Finished tasks of owner `owner` that a drain tells a watcher about: a reset's snapshot, or its settlement events.
fn settled_seen(
	drained: &SubscriptionDrain,
	owner: &OwnerLease,
	seen: &mut std::collections::HashSet<String>,
) {
	match &drained.snapshot {
		Some(snapshot) => {
			for task in &snapshot.tasks {
				assert_eq!(
					task.reference.owner_id,
					owner.cap.owner_id(),
					"a reset shows only the watcher's own owner"
				);
				if matches!(task.execution, Execution::Settled { .. }) {
					seen.insert(task.reference.task_id.clone());
				}
			}
		},
		None => {
			for event in &drained.events {
				assert_eq!(
					event.owner_id,
					owner.cap.owner_id(),
					"a drain delivers only the watcher's own owner"
				);
				if matches!(event.payload, TaskEvent::TaskSettled { .. }) {
					seen.insert(event.task_id.clone().unwrap());
				}
			}
		},
	}
}

#[test]
fn two_owners_on_one_overflowing_journal_each_learn_of_every_own_settlement_and_nothing_else_7111()
{
	let (a, mine) = owner();
	let other = another_owner(&a, "other");
	let (first, _) = a.watch(&mine, None).unwrap();
	let (second, _) = a.watch(&mine, None).unwrap();
	let (theirs, _) = a.watch(&other, None).unwrap();
	let mut seen_first = std::collections::HashSet::new();
	let mut seen_second = std::collections::HashSet::new();
	let mut seen_theirs = std::collections::HashSet::new();
	let mut mine_finished = Vec::new();
	let mut other_finished = Vec::new();
	for round in 0..6 {
		for index in 0..FINISHED_TASK_RETENTION / 2 {
			mine_finished
				.push(finished(&a, &mine, &format!("mine-{round}-{index}")).cap.reference().task_id);
			other_finished
				.push(finished(&a, &other, &format!("other-{round}-{index}")).cap.reference().task_id);
		}
		// The first watcher of each owner drains every round; the second watcher of `mine` only every third round, so
		// the journal drops events it has not read and it catches up from a snapshot.
		settled_seen(&a.drain(&first).unwrap(), &mine, &mut seen_first);
		settled_seen(&a.drain(&theirs).unwrap(), &other, &mut seen_theirs);
		if round % 3 == 2 {
			let drained = a.drain(&second).unwrap();
			assert!(drained.reset, "the slow watcher fell behind the journal");
			settled_seen(&drained, &mine, &mut seen_second);
		}
	}
	assert!(a.state.lock().unwrap().owners[mine.cap.owner].journal_evicted_through > 0);
	let retained = retained_ids(&a, &mine);
	for task in &mine_finished {
		assert!(seen_first.contains(task), "the first watcher learned of {task}");
		assert!(
			seen_second.contains(task) || retained.contains(task),
			"{task} went only after the slow watcher learned of it"
		);
	}
	for task in &other_finished {
		assert!(seen_theirs.contains(task), "the other owner's watcher learned of {task}");
	}
	assert!(
		retained.len() < mine_finished.len(),
		"finished tasks of `mine` were evicted along the way"
	);
	for lease in [first, second, theirs] {
		a.dispose_subscription(&lease);
	}
}
