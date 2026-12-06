//! What waking and draining a task watcher costs, and that it delivers what a full scan of the journal would (#7133).
use super::*;

fn owner(actor: &Actor, session: &str) -> OwnerLease {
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
/// One event of `owner`'s: a task admitted.
fn admit(actor: &Actor, owner: &OwnerLease, operation: &str) {
	actor.start(owner, intent(), operation.into()).unwrap();
}
fn finish(actor: &Actor, owner: &OwnerLease, operation: &str) -> TaskLease {
	let task = actor.start(owner, intent(), operation.into()).unwrap();
	let runner = actor.claim(&task).unwrap();
	actor
		.outcome(
			&runner,
			OutcomeReport {
				report_id: "done".into(),
				result: TaskResult::Failed {
					code: "test".into(),
					message: "done".into(),
					output: None,
					exit_code: None,
				},
			},
		)
		.unwrap();
	actor.acknowledge_cleanup(&runner, Cleanup::Reaped {}).unwrap();
	task
}
fn journal_reads(actor: &Actor) -> usize {
	actor.state.lock().unwrap().journal_reads.swap(0, Ordering::Relaxed)
}
/// Finished tasks the checks of whether a watcher's acknowledgement frees one read, since the last call.
fn finished_reads(actor: &Actor) -> usize {
	actor.state.lock().unwrap().owners.iter().map(|owner| owner.tasks.take_finished_reads()).sum()
}
fn journal_full(actor: &Actor) -> bool {
	let state = actor.state.lock().unwrap();
	state.journal.len() > 10 && state.owners.iter().any(|owner| owner.journal_evicted_through > 0)
}
/// What a drain of `lease` delivers, by a scan of the whole journal as drains read it before (#7133).
fn scanned(actor: &Actor, lease: &SubscriptionLease) -> Option<Vec<u64>> {
	let state = actor.state.lock().unwrap();
	let sub = state.subscriptions.get(&lease.index)?;
	let oi = lease.cap.owner;
	if sub.cursor < state.owners[oi].journal_evicted_through || sub.failed {
		return None;
	}
	Some(
		state
			.journal
			.iter()
			.filter(|(sequence, _, owner, _)| *sequence > sub.cursor && *owner == oi)
			.map(|(.., event)| event.cursor.sequence.parse_u64().unwrap())
			.collect(),
	)
}

#[test]
fn a_watcher_with_nothing_new_drains_without_reading_the_journal_7133() {
	let actor = Actor::new();
	let busy = owner(&actor, "busy");
	let idle = owner(&actor, "idle");
	let (watch, _) = actor.watch(&idle, None).unwrap();
	for index in 0..2_000 {
		admit(&actor, &busy, &format!("op-{index}"));
	}
	assert!(journal_full(&actor), "the busy owner filled the journal");
	journal_reads(&actor);
	for _ in 0..100 {
		let drained = actor.drain(&watch).unwrap();
		assert!(drained.events.is_empty() && !drained.reset);
		assert!(!actor.changed(&watch).unwrap());
	}
	assert_eq!(journal_reads(&actor), 0, "an idle watcher's drains read no journal entry");
}

#[test]
fn a_drain_reads_only_the_journal_after_its_cursor_7133() {
	let actor = Actor::new();
	let busy = owner(&actor, "busy");
	let watched = owner(&actor, "watched");
	let (watch, _) = actor.watch(&watched, None).unwrap();
	for index in 0..2_000 {
		admit(&actor, &busy, &format!("op-{index}"));
	}
	actor.drain(&watch).unwrap();
	journal_reads(&actor);
	admit(&actor, &busy, "busy-1");
	admit(&actor, &watched, "mine");
	admit(&actor, &busy, "busy-2");
	assert!(actor.changed(&watch).unwrap());
	let drained = actor.drain(&watch).unwrap();
	assert_eq!(drained.events.len(), 1);
	assert_eq!(
		journal_reads(&actor),
		3,
		"the drain reads the 3 entries after its cursor, not the whole journal"
	);
	assert!(!actor.changed(&watch).unwrap());
}

#[test]
fn an_event_the_journal_dropped_still_says_the_watcher_has_news_7133() {
	let actor = Actor::new();
	let busy = owner(&actor, "busy");
	let watched = owner(&actor, "watched");
	let (watch, _) = actor.watch(&watched, None).unwrap();
	admit(&actor, &watched, "mine");
	{
		let state = actor.state.lock().unwrap();
		assert!(
			state.latest_event(watch.cap.owner).is_some(),
			"the journal holds the owner's latest event"
		);
	}
	for index in 0..2_000 {
		admit(&actor, &busy, &format!("op-{index}"));
	}
	let state = actor.state.lock().unwrap();
	let sub = state.subscriptions.get(&watch.index).unwrap();
	assert!(state.latest_event(watch.cap.owner).is_none(), "the journal dropped the owner's event");
	assert!(state.has_news(sub), "the wake loop still wakes the watcher, with no hint");
	drop(state);
	assert!(actor.drain(&watch).unwrap().reset, "its drain resets");
	assert!(!actor.changed(&watch).unwrap());
}

#[test]
fn drains_deliver_what_a_full_journal_scan_delivers_7133() {
	// A seeded walk of events of three owners, drains of two watchers of one of them, and failures of those watchers:
	// a wake whose callback threw, or a host that could not apply a drain it ran itself.
	let mut seed: u64 = 7133;
	let mut next = || {
		seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
		(seed >> 33) as usize
	};
	let actor = Actor::new();
	let owners = [owner(&actor, "a"), owner(&actor, "b"), owner(&actor, "c")];
	let watches =
		[actor.watch(&owners[0], None).unwrap().0, actor.watch(&owners[0], None).unwrap().0];
	let mut delivered = 0;
	let mut resets = 0;
	let mut failures = 0;
	for step in 0..20_000 {
		match next() % 100 {
			0 | 1 => {
				let watch = &watches[next() % 2];
				let expected = scanned(&actor, watch);
				let news = actor.changed(watch).unwrap();
				let drained = actor.drain(watch).unwrap();
				let got: Vec<u64> = drained
					.events
					.iter()
					.map(|event| event.cursor.sequence.parse_u64().unwrap())
					.collect();
				match expected {
					None => {
						assert!(news, "step {step}: a watcher that failed or fell behind has news");
						assert!(
							drained.reset,
							"step {step}: a watcher that failed or fell behind resets"
						);
						resets += 1;
					},
					Some(expected) => {
						assert!(!drained.reset, "step {step}");
						assert_eq!(got, expected, "step {step}: the same events, in the same order");
						assert_eq!(
							news,
							!got.is_empty(),
							"step {step}: the check says whether a drain delivers"
						);
						delivered += got.len();
					},
				}
			},
			2 => {
				let watch = &watches[next() % 2];
				if next() % 2 == 0 {
					actor.subscription_failed(watch);
				} else {
					actor.mark_failed(watch).unwrap();
				}
				failures += 1;
			},
			_ => {
				let index = next() % 3;
				admit(&actor, &owners[index], &format!("op-{step}"));
			},
		}
	}
	assert!(
		delivered > 1_000 && resets > 10 && failures > 10,
		"the walk delivered events ({delivered}), resets ({resets}) and failures ({failures})"
	);
}

#[test]
fn a_watcher_is_woken_to_acknowledge_so_finished_tasks_beyond_the_retention_go_7133() {
	use retention::FINISHED_TASK_RETENTION;
	let actor = Actor::new();
	let watched = owner(&actor, "watched");
	let (watch, _) = actor.watch(&watched, None).unwrap();
	for index in 0..FINISHED_TASK_RETENTION + 8 {
		let _ = finish(&actor, &watched, &format!("op-{index}"));
	}
	let kept = || actor.snapshot(&watched).unwrap().tasks.len();
	assert!(actor.changed(&watch).unwrap());
	let delivered = actor.drain(&watch).unwrap();
	assert!(
		!delivered.events.is_empty() || delivered.reset,
		"the finishes are delivered, or a snapshot of them"
	);
	assert_eq!(
		kept(),
		FINISHED_TASK_RETENTION + 8,
		"nothing goes before the watcher acknowledges them"
	);
	// Nothing new for the owner, yet its acknowledgement would let the oldest finished tasks go: it is woken for it.
	assert!(actor.changed(&watch).unwrap(), "the watcher is woken to acknowledge");
	let mut drains = 0;
	while actor.changed(&watch).unwrap() && drains < 10 {
		actor.drain(&watch).unwrap();
		drains += 1;
	}
	assert_eq!(kept(), FINISHED_TASK_RETENTION, "the retention holds once the watcher acknowledged");
	assert!(!actor.changed(&watch).unwrap(), "and the watcher sleeps");
	assert!(
		drains <= 3,
		"a few drains: acknowledge, deliver the evictions, acknowledge them ({drains})"
	);
}

#[test]
fn a_settled_watcher_with_every_finished_task_held_rereads_none_of_them_until_a_hold_ends_7133() {
	use retention::FINISHED_TASK_RETENTION;
	let actor = Actor::new();
	let watched = owner(&actor, "watched");
	let (watch, _) = actor.watch(&watched, None).unwrap();
	let held: Vec<TaskLease> = (0..FINISHED_TASK_RETENTION + 44)
		.map(|index| {
			let task = finish(&actor, &watched, &format!("op-{index}"));
			actor.retain_record(&task).unwrap();
			task
		})
		.collect();
	let kept = || actor.snapshot(&watched).unwrap().tasks.len();
	while actor.changed(&watch).unwrap() {
		actor.drain(&watch).unwrap();
	}
	// Settled with its last delivery not yet acknowledged; every finished task past the retention is held.
	assert_eq!(kept(), FINISHED_TASK_RETENTION + 44);
	finished_reads(&actor);
	for _ in 0..100 {
		assert!(!actor.changed(&watch).unwrap(), "nothing to drain for");
	}
	assert_eq!(finished_reads(&actor), 0, "the checks read no finished task while nothing changed");
	actor.release_record(&held[0]).unwrap();
	assert!(actor.changed(&watch).unwrap(), "an ended hold wakes the watcher to acknowledge");
	while actor.changed(&watch).unwrap() {
		actor.drain(&watch).unwrap();
	}
	assert_eq!(kept(), FINISHED_TASK_RETENTION + 43, "the released task went once acknowledged");
}

#[test]
fn a_remembered_next_eviction_is_what_reading_the_finished_tasks_finds_7133() {
	use retention::{FINISHED_TASK_HOLD_LIMIT, FINISHED_TASK_RETENTION};
	let actor = Actor::new();
	let watched = owner(&actor, "watched");
	let (watch, _) = actor.watch(&watched, None).unwrap();
	let mut seed: u64 = 7133;
	let mut next = move || {
		seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
		(seed >> 33) as usize
	};
	let mut tasks: Vec<TaskLease> = Vec::new();
	let (mut found, mut most) = (0, 0);
	for step in 0..4_000 {
		// Bursts of finishes, holds and ends of holds of recent tasks, and drains that acknowledge: held tasks pile up past
		// the retention, and past the hold limit.
		let recent = tasks.len().min(300);
		match next() % 10 {
			0..=3 => {
				for index in 0..1 + next() % 30 {
					tasks.push(finish(&actor, &watched, &format!("op-{step}-{index}")));
				}
			},
			4..=7 if recent > 0 => {
				let _ = actor.retain_record(&tasks[tasks.len() - 1 - next() % recent]);
			},
			8 if recent > 0 => {
				let _ = actor.release_record(&tasks[tasks.len() - 1 - next() % recent]);
			},
			_ => {
				let _ = actor.drain(&watch);
			},
		}
		let s = actor.state.lock().unwrap();
		let owner_tasks = &s.owners[watched.cap.owner].tasks;
		let remembered = owner_tasks.next_eviction(true, FINISHED_TASK_RETENTION);
		assert_eq!(
			remembered,
			owner_tasks.find_next_eviction(true, FINISHED_TASK_RETENTION),
			"step {step}"
		);
		found += usize::from(remembered.is_some());
		most = most.max(owner_tasks.iter().count());
	}
	assert!(found > 500, "the walk had finished tasks to evict ({found} steps)");
	assert_eq!(most, FINISHED_TASK_HOLD_LIMIT, "held tasks piled up to the hold limit");
}

/// The code a refused call fails with, if it fails.
fn refusal<T>(result: Door<T>) -> Option<String> {
	result.err().map(|failure| failure.code)
}

#[test]
fn a_forged_stale_or_disposed_lease_is_refused_by_the_news_check_as_by_a_drain_7133() {
	let actor = Actor::new();
	let mine = owner(&actor, "mine");
	let other = owner(&actor, "other");
	let (watch, _) = actor.watch(&mine, None).unwrap();
	let (theirs, _) = actor.watch(&other, None).unwrap();
	admit(&actor, &other, "theirs");
	// One owner's capability with another owner's watcher learns nothing about that watcher.
	let forged = SubscriptionLease { cap: watch.cap.clone(), index: theirs.index };
	assert_eq!(refusal(actor.changed(&forged)).as_deref(), Some("OwnerClosed"));
	assert_eq!(refusal(actor.changed(&forged)), refusal(actor.drain(&forged)));
	// A capability of another generation of the owner.
	let stale = SubscriptionLease {
		cap: Cap { generation: watch.cap.generation + 1, ..watch.cap.clone() },
		index: watch.index,
	};
	assert_eq!(refusal(actor.changed(&stale)).as_deref(), Some("StaleGeneration"));
	assert_eq!(refusal(actor.changed(&stale)), refusal(actor.drain(&stale)));
	// A watcher its host disposed.
	actor.dispose_subscription(&watch);
	assert_eq!(refusal(actor.changed(&watch)).as_deref(), Some("OwnerClosed"));
	assert_eq!(refusal(actor.changed(&watch)), refusal(actor.drain(&watch)));
	// The other owner's own watcher still sees its news.
	assert!(actor.changed(&theirs).unwrap());
}

#[test]
fn a_watcher_marked_failed_after_a_drain_it_could_not_apply_resets_on_its_next_drain() {
	let actor = Actor::new();
	let mine = owner(&actor, "mine");
	let (watch, _) = actor.watch(&mine, None).unwrap();
	let (beside, _) = actor.watch(&mine, None).unwrap();
	admit(&actor, &mine, "lost");
	// The host drains the task's admission, then fails to apply it: the event is gone from the journal's view.
	let unapplied = actor.drain(&watch).unwrap();
	assert_eq!(unapplied.events.len(), 1);
	assert!(!actor.changed(&watch).unwrap(), "nothing new after the drain");
	actor.mark_failed(&watch).unwrap();
	assert!(actor.changed(&watch).unwrap(), "a failed watcher has news");
	let recovered = actor.drain(&watch).unwrap();
	assert!(recovered.reset && recovered.failed, "the next drain resets");
	let snapshot = recovered.snapshot.expect("a reset carries the owner's snapshot");
	assert_eq!(
		snapshot.tasks.len(),
		1,
		"the snapshot holds the task whose admission was not applied"
	);
	assert!(!actor.drain(&watch).unwrap().reset, "one reset, then events again");
	// The other watcher of the same owner is not affected.
	let other = actor.drain(&beside).unwrap();
	assert!(!other.reset && other.events.len() == 1);
}

#[test]
fn a_forged_stale_or_disposed_lease_cannot_mark_a_watcher_failed() {
	let actor = Actor::new();
	let mine = owner(&actor, "mine");
	let other = owner(&actor, "other");
	let (watch, _) = actor.watch(&mine, None).unwrap();
	let (theirs, _) = actor.watch(&other, None).unwrap();
	let forged = SubscriptionLease { cap: watch.cap.clone(), index: theirs.index };
	assert_eq!(refusal(actor.mark_failed(&forged)).as_deref(), Some("OwnerClosed"));
	assert_eq!(refusal(actor.mark_failed(&forged)), refusal(actor.drain(&forged)));
	let stale = SubscriptionLease {
		cap: Cap { generation: watch.cap.generation + 1, ..watch.cap.clone() },
		index: watch.index,
	};
	assert_eq!(refusal(actor.mark_failed(&stale)).as_deref(), Some("StaleGeneration"));
	assert_eq!(refusal(actor.mark_failed(&stale)), refusal(actor.drain(&stale)));
	// Neither refusal touched the other owner's watcher: it has nothing new and does not reset.
	assert!(!actor.changed(&theirs).unwrap());
	assert!(!actor.drain(&theirs).unwrap().reset);
	actor.dispose_subscription(&watch);
	assert_eq!(refusal(actor.mark_failed(&watch)).as_deref(), Some("OwnerClosed"));
	assert_eq!(refusal(actor.mark_failed(&watch)), refusal(actor.drain(&watch)));
}

/// `n` wakes of `lease` whose callback returns without draining it, as a host that stopped draining.
fn wakes_return_without_draining(actor: &Actor, lease: &SubscriptionLease, n: u32) {
	for _ in 0..n {
		actor.wake_returned(lease);
	}
}

#[test]
fn a_watcher_that_stops_draining_keeps_at_most_the_hold_limit_of_finished_tasks() {
	use retention::FINISHED_TASK_HOLD_LIMIT;
	let actor = Actor::new();
	let mine = owner(&actor, "mine");
	// A watcher whose host stopped draining it, as a stuck consumer or a leaked subscription: its wakes return
	// without a drain.
	let (stuck, _) = actor.watch(&mine, None).unwrap();
	wakes_return_without_draining(&actor, &stuck, events::STOPPED_AFTER_IDLE_WAKES);
	for index in 0..FINISHED_TASK_HOLD_LIMIT + 500 {
		let _ = finish(&actor, &mine, &format!("op-{index}"));
	}
	assert_eq!(
		actor.snapshot(&mine).unwrap().tasks.len(),
		FINISHED_TASK_HOLD_LIMIT,
		"past the limit the oldest finished tasks go, though the stopped watcher processed none of them"
	);
	// The watcher learns what went when it drains again: a reset to the tasks kept.
	let drained = actor.drain(&stuck).unwrap();
	assert!(drained.reset);
	assert_eq!(drained.snapshot.unwrap().tasks.len(), FINISHED_TASK_HOLD_LIMIT);
}

#[test]
fn a_watcher_whose_wakes_have_not_returned_keeps_every_finish_it_has_not_processed() {
	use retention::FINISHED_TASK_HOLD_LIMIT;
	let actor = Actor::new();
	let mine = owner(&actor, "mine");
	// A watcher that is drained but behind, as on a busy event loop where its wakes have not run yet: one wake short
	// of counting as stopped, and many finishes behind.
	let (behind, _) = actor.watch(&mine, None).unwrap();
	wakes_return_without_draining(&actor, &behind, events::STOPPED_AFTER_IDLE_WAKES - 1);
	for index in 0..FINISHED_TASK_HOLD_LIMIT + 500 {
		let _ = finish(&actor, &mine, &format!("op-{index}"));
	}
	assert_eq!(
		actor.snapshot(&mine).unwrap().tasks.len(),
		FINISHED_TASK_HOLD_LIMIT + 500,
		"nothing goes before the watcher processed it"
	);
	// Its drain resets the count of wakes it left idle: idle wakes after it start again from none.
	let _ = actor.drain(&behind).unwrap();
	wakes_return_without_draining(&actor, &behind, events::STOPPED_AFTER_IDLE_WAKES - 1);
	let _ = finish(&actor, &mine, "one-more");
	assert!(actor.snapshot(&mine).unwrap().tasks.len() > FINISHED_TASK_HOLD_LIMIT + 500);
	// Once its drains acknowledge them, the finished tasks go down to the retention.
	let _ = actor.drain(&behind).unwrap();
	let _ = actor.drain(&behind).unwrap();
	assert_eq!(actor.snapshot(&mine).unwrap().tasks.len(), retention::FINISHED_TASK_RETENTION);
}

#[test]
fn a_watcher_whose_callback_drains_it_on_every_wake_never_counts_as_stopped() {
	use retention::FINISHED_TASK_HOLD_LIMIT;
	let actor = Actor::new();
	let mine = owner(&actor, "mine");
	let (drained, _) = actor.watch(&mine, None).unwrap();
	// Each wake's callback drains the watcher before it returns, many more times than a stopped one may idle.
	for _ in 0..2 * events::STOPPED_AFTER_IDLE_WAKES {
		let _ = actor.drain(&drained).unwrap();
		actor.wake_returned(&drained);
	}
	// A burst of finishes past the limit between two of its drains: none goes before it processed it.
	for index in 0..FINISHED_TASK_HOLD_LIMIT + 500 {
		let _ = finish(&actor, &mine, &format!("op-{index}"));
	}
	assert_eq!(actor.snapshot(&mine).unwrap().tasks.len(), FINISHED_TASK_HOLD_LIMIT + 500);
}

#[test]
fn a_watcher_that_keeps_draining_has_processed_every_finish_before_its_task_goes() {
	use std::collections::HashMap;
	let actor = Actor::new();
	let mine = owner(&actor, "mine");
	let (watch, _) = actor.watch(&mine, None).unwrap();
	// The drain that delivered each task's finish. A drain acknowledges what the one before it delivered, so a task
	// may go only once a later drain acknowledged its finish: its eviction then reaches the watcher two drains later.
	let mut finished_in: HashMap<String, usize> = HashMap::new();
	let mut evictions = 0;
	for drain in 0..120 {
		for index in 0..10 {
			let _ = finish(&actor, &mine, &format!("op-{drain}-{index}"));
		}
		let drained = actor.drain(&watch).unwrap();
		assert!(!drained.reset, "drain {drain}: a watcher that keeps draining is never reset");
		for event in &drained.events {
			match &event.payload {
				TaskEvent::CleanupChanged { reference, .. } => {
					finished_in.insert(reference.task_id.clone(), drain);
				},
				TaskEvent::TaskEvicted { reference } => {
					let finished = finished_in[&reference.task_id];
					assert!(
						finished + 2 <= drain,
						"drain {drain}: a task goes only after the watcher acknowledged its finish (drain {finished})"
					);
					evictions += 1;
				},
				_ => {},
			}
		}
	}
	assert!(evictions > 500, "finished tasks beyond the retention went ({evictions})");
}
