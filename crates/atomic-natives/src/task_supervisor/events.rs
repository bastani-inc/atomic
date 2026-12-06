use super::*;

/// The most the journal holds, in the size of its events' debug text: about 2,000 events of a few hundred bytes.
/// Watchers drain at most every 50 ms (#7111), an engine busy with a swarm can be later still, and an owner that
/// evicts many finished tasks at once writes an event for each: a watcher that falls behind the journal resets, and
/// its host loses the activity reports a snapshot does not hold.
pub(super) const JOURNAL_BYTES: usize = 1024 * 1024;
#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cursor {
	#[napi(ts_type = "string")]
	pub generation: JsString,
	#[napi(ts_type = "string")]
	pub sequence: JsString,
}
#[napi(discriminant = "kind", discriminant_case = "kebab-case")]
#[derive(Clone, Debug, PartialEq)]
// napi-rs structured wire enums require owned fields rather than Box<TaskRecord>.
#[allow(clippy::large_enum_variant)]
pub enum TaskEvent {
	TaskAdmitted {
		task: TaskRecord,
	},
	TaskStarted {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
	},
	WaitYielded {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
		wait_id: String,
		reason: YieldReason,
	},
	WaitStarted {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
		wait_id: String,
		observer: String,
	},
	HostObservationChanged {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
		observation: HostObservation,
	},
	TaskActivity {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
		activity: ActivityReport,
	},
	TaskCancelling {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
		cause: CancelCause,
	},
	TaskSettled {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
		result: TaskResult,
		completion_id: String,
	},
	CleanupChanged {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
		cleanup: Cleanup,
	},
	/// A finished task's record left the owner's retention (#4385); later lookups of it refuse with `TaskEvicted`.
	TaskEvicted {
		#[napi(js_name = "ref")]
		reference: NativeTaskRef,
	},
	OwnerClosing {},
	OwnerClosed {},
}
#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct NativeEvent {
	pub schema_version: u32,
	pub cursor: Cursor,
	pub owner_id: String,
	pub task_id: Option<String>,
	pub payload: TaskEvent,
}
#[napi(object)]
#[derive(Clone, Debug)]
pub struct SubscriptionDrain {
	pub reset: bool,
	pub snapshot: Option<OwnerSnapshot>,
	pub cursor: Cursor,
	pub events: Vec<NativeEvent>,
	pub failed: bool,
}
pub(super) struct Subscription {
	pub cap: Cap,
	pub cursor: u64,
	pub failed: bool,
	/// The cursor of this watcher's previous delivery: everything through it has been processed.
	pub acknowledged: u64,
	/// Whether a finished task stays until this watcher has processed it.
	pub hold_eviction: bool,
	/// Wakes whose callback returned since this watcher last drained. A callback that drains it leaves one: the
	/// wake it returned from.
	pub idle_wakes: u32,
}
impl Subscription {
	/// Whether this watcher's host stopped draining it: its callback returned [`STOPPED_AFTER_IDLE_WAKES`] times with no
	/// drain in between. A host whose callback has not run yet, as on a busy event loop, is not counted.
	pub fn stopped(&self) -> bool {
		self.idle_wakes >= STOPPED_AFTER_IDLE_WAKES
	}
}
/// Wakes a watcher's callback may return without draining it before the watcher counts as stopped: about one second
/// of wakes, which come every 10 ms while it has news (#7133).
pub(super) const STOPPED_AFTER_IDLE_WAKES: u32 = 100;
impl State {
	/// The journal's entries with a sequence after `cursor`, found by binary search: the journal is in sequence order.
	pub fn journal_after(
		&self,
		cursor: u64,
	) -> std::collections::vec_deque::Iter<'_, (u64, usize, usize, NativeEvent)> {
		let start = self.journal.partition_point(|(sequence, ..)| *sequence <= cursor);
		#[cfg(test)]
		{
			self.journal_reads.fetch_add(self.journal.len() - start, Ordering::Relaxed);
		}
		self.journal.range(start..)
	}
	/// Owner `oi`'s latest event while the journal still holds it.
	pub fn latest_event(&self, oi: usize) -> Option<&NativeEvent> {
		let latest = self.owners[oi].latest_sequence;
		let at = self.journal.partition_point(|(sequence, ..)| *sequence < latest);
		self
			.journal
			.get(at)
			.filter(|(sequence, _, owner, _)| *sequence == latest && *owner == oi)
			.map(|(.., event)| event)
	}
	/// Whether `sub` should drain: it failed, fell behind an eviction, its owner has a newer event, or the drain's
	/// acknowledgement of its last delivery would let a finished task go, which nothing else would drain it for.
	pub fn has_news(&self, sub: &Subscription) -> bool {
		let owner = &self.owners[sub.cap.owner];
		sub.failed
			|| sub.cursor < owner.journal_evicted_through
			|| owner.latest_sequence > sub.cursor
			|| self.acknowledgement_frees(sub)
	}
	pub fn cursor(&self, oi: usize) -> Cursor {
		Cursor {
			generation: self.owners[oi].cap.generation.to_string().into(),
			sequence: self.sequence.to_string().into(),
		}
	}
	pub fn emit(&mut self, oi: usize, task_id: Option<String>, payload: TaskEvent) -> Cursor {
		self.sequence = self.sequence.checked_add(1).expect("task event sequence exhausted");
		let cursor = self.cursor(oi);
		let event = NativeEvent {
			schema_version: 1,
			cursor: cursor.clone(),
			owner_id: self.owners[oi].cap.owner_id(),
			task_id,
			payload,
		};
		let bytes = format!("{event:?}").len();
		self.owners[oi].latest_sequence = self.sequence;
		self.journal.push_back((self.sequence, bytes, oi, event));
		self.journal_bytes += bytes;
		while self.journal_bytes > JOURNAL_BYTES {
			if let Some((sequence, bytes, owner, _)) = self.journal.pop_front() {
				// Only a watcher of the owner whose event went needs a snapshot to catch up (#7111).
				self.owners[owner].journal_evicted_through = sequence;
				self.journal_bytes -= bytes;
			}
		}
		cursor
	}
}
impl Actor {
	#[cfg(test)]
	pub(super) fn watch(
		&self,
		owner: &OwnerLease,
		cursor: Option<Cursor>,
	) -> Door<(SubscriptionLease, OwnerSnapshot)> {
		self.watch_with(owner, cursor, true)
	}
	/// A watcher that does not `hold_eviction` never keeps a finished task past the retention: it reads the owner's
	/// records when it drains, and learns of a task evicted meanwhile from its eviction event or a reset (#7111).
	pub(super) fn watch_with(
		&self,
		owner: &OwnerLease,
		cursor: Option<Cursor>,
		hold_eviction: bool,
	) -> Door<(SubscriptionLease, OwnerSnapshot)> {
		let mut s = self.state.lock().unwrap();
		if s.closing {
			return Err(fail("EnvironmentClosing"));
		}
		let oi = s.owner(self.id, &owner.cap, "StaleGeneration")?;
		if s.owners[oi].state != "open" {
			return Err(fail("OwnerClosed"));
		}
		if let Some(cursor) = cursor {
			if !cursor.generation.equals_str(&owner.cap.generation.to_string()) {
				return Err(fail("StaleGeneration"));
			}
			cursor
				.sequence
				.parse_u64()
				.filter(|n| *n <= s.sequence)
				.ok_or_else(|| fail("StaleGeneration"))?;
		}
		// Every watch returns a current snapshot, including stale-cursor recovery.
		// Only facts strictly after that snapshot may be drained as deltas.
		let sequence = s.sequence;
		let index = s.next_subscription;
		s.next_subscription += 1;
		let lease = SubscriptionLease { cap: owner.cap.clone(), index };
		s.subscriptions.insert(
			index,
			Subscription {
				cap: owner.cap.clone(),
				cursor: sequence,
				failed: false,
				acknowledged: 0,
				hold_eviction,
				idle_wakes: 0,
			},
		);
		let snapshot = s.snapshot(oi);
		Ok((lease, snapshot))
	}
	pub(super) fn drain(&self, lease: &SubscriptionLease) -> Door<SubscriptionDrain> {
		let mut s = self.state.lock().unwrap();
		let oi = s.owner(self.id, &lease.cap, "StaleGeneration")?;
		let sub = s
			.subscriptions
			.get(&lease.index)
			.filter(|sub| sub.cap == lease.cap)
			.ok_or_else(|| fail("OwnerClosed"))?;
		let reset = sub.cursor < s.owners[oi].journal_evicted_through || sub.failed;
		let failed = sub.failed;
		// Only entries after the cursor can be new, and none are when the owner's latest event is not after it: the
		// journal is ordered by sequence, so a drain reads no more of it than it delivers from (#7133).
		let events = if reset || s.owners[oi].latest_sequence <= sub.cursor {
			vec![]
		} else {
			s.journal_after(sub.cursor)
				.filter(|(_, _, owner, _)| *owner == oi)
				.map(|(_, _, _, event)| event.clone())
				.collect()
		};
		let snapshot = reset.then(|| s.snapshot(oi));
		let cursor = s.cursor(oi);
		let sequence = s.sequence;
		let sub = s.subscriptions.get_mut(&lease.index).unwrap();
		sub.acknowledged = sub.cursor;
		sub.cursor = sequence;
		sub.failed = false;
		sub.idle_wakes = 0;
		let evicted = s.retire(oi);
		drop(s);
		drop(evicted);
		Ok(SubscriptionDrain { reset, snapshot, cursor, events, failed })
	}
	/// Whether draining `lease` now would deliver anything, without draining it or reading the journal (#7133).
	pub(super) fn changed(&self, lease: &SubscriptionLease) -> Door<bool> {
		let s = self.state.lock().unwrap();
		s.owner(self.id, &lease.cap, "StaleGeneration")?;
		let sub = s
			.subscriptions
			.get(&lease.index)
			.filter(|sub| sub.cap == lease.cap)
			.ok_or_else(|| fail("OwnerClosed"))?;
		Ok(s.has_news(sub))
	}
	/// Marks `lease` failed, as a wake whose callback threw: its next drain resets. Refuses what a drain refuses.
	pub(super) fn mark_failed(&self, lease: &SubscriptionLease) -> Door<()> {
		let mut s = self.state.lock().unwrap();
		s.owner(self.id, &lease.cap, "StaleGeneration")?;
		let sub = s
			.subscriptions
			.get_mut(&lease.index)
			.filter(|sub| sub.cap == lease.cap)
			.ok_or_else(|| fail("OwnerClosed"))?;
		sub.failed = true;
		Ok(())
	}
	/// Records that a wake's callback returned: one more wake since the watcher last drained.
	pub(super) fn wake_returned(&self, lease: &SubscriptionLease) {
		let mut s = self.state.lock().unwrap();
		if let Some(sub) = s.subscriptions.get_mut(&lease.index) {
			sub.idle_wakes = sub.idle_wakes.saturating_add(1);
		}
	}
	pub(super) fn subscription_failed(&self, lease: &SubscriptionLease) {
		let mut s = self.state.lock().unwrap();
		if let Some(sub) = s.subscriptions.get_mut(&lease.index) {
			sub.failed = true;
		}
	}
	pub(super) fn dispose_subscription(&self, lease: &SubscriptionLease) {
		let mut s = self.state.lock().unwrap();
		if lease.cap.environment == self.id && s.subscriptions.remove(&lease.index).is_some() {
			let evicted = s.retire(lease.cap.owner);
			drop(s);
			drop(evicted);
		}
	}
}
