use super::*;
use std::ops::{Index, IndexMut};

/// Finished tasks one owner keeps listed and readable; older finished tasks are evicted, oldest first (#4385).
pub(super) const FINISHED_TASK_RETENTION: usize = 256;
/// Finished tasks one open owner keeps while hosts hold some of them. Past it the oldest go even while held, so
/// completion notices that are never delivered cannot keep their tasks' records and output files forever (#7111).
pub(super) const FINISHED_TASK_HOLD_LIMIT: usize = 4 * FINISHED_TASK_RETENTION;

/// One owner's task records by ordinal. Ordinals are never reused, so a lease or task id that names an
/// ordinal below `next` without a record names a task this owner evicted, not one it never admitted.
#[derive(Default)]
pub(super) struct OwnerTasks {
	records: BTreeMap<usize, Task>,
	next: usize,
	/// Finished tasks still retained, in the order they finished, with the event sequence of that moment.
	finished: VecDeque<(usize, u64)>,
}
impl OwnerTasks {
	pub fn next_ordinal(&self) -> usize {
		self.next
	}
	pub fn push(&mut self, task: Task) {
		self.records.insert(self.next, task);
		self.next += 1;
	}
	pub fn get(&self, ordinal: usize) -> Option<&Task> {
		self.records.get(&ordinal)
	}
	pub fn iter(&self) -> std::collections::btree_map::Values<'_, usize, Task> {
		self.records.values()
	}
	pub fn ordinals(&self) -> Vec<usize> {
		self.records.keys().copied().collect()
	}
	pub fn evicted(&self, ordinal: usize) -> bool {
		ordinal < self.next && !self.records.contains_key(&ordinal)
	}
	fn mark_finished(&mut self, ordinal: usize, sequence: u64) {
		self.finished.push_back((ordinal, sequence));
	}
	/// When the oldest finished task a host does not hold would go once every watcher processed it, as
	/// [`Self::evict_oldest`] chooses it: the event sequence it finished at (#7133).
	pub fn next_eviction(&self, honor_holds: bool, keep: usize) -> Option<u64> {
		if self.finished.len() <= keep {
			return None;
		}
		let honor_holds = honor_holds && self.finished.len() <= FINISHED_TASK_HOLD_LIMIT;
		self
			.finished
			.iter()
			.find(|(ordinal, _)| !(honor_holds && self.records[ordinal].held))
			.map(|(_, finished_at)| *finished_at)
	}
	/// Removes the oldest finished task a host does not hold once more than `keep` are finished, if every watcher
	/// processed it. Holds count only while `honor_holds` and while at most [`FINISHED_TASK_HOLD_LIMIT`] tasks are
	/// finished: a closing owner delivers no more notices, and past the limit the oldest finished task goes even held.
	fn evict_oldest(
		&mut self,
		observed_through: u64,
		honor_holds: bool,
		keep: usize,
	) -> Option<Task> {
		if self.finished.len() <= keep {
			return None;
		}
		let honor_holds = honor_holds && self.finished.len() <= FINISHED_TASK_HOLD_LIMIT;
		let position = self
			.finished
			.iter()
			.position(|(ordinal, _)| !(honor_holds && self.records[ordinal].held))?;
		let (ordinal, finished_at) = self.finished[position];
		if finished_at > observed_through {
			return None;
		}
		self.finished.remove(position);
		self.records.remove(&ordinal)
	}
}
impl Index<usize> for OwnerTasks {
	type Output = Task;
	fn index(&self, ordinal: usize) -> &Task {
		&self.records[&ordinal]
	}
}
impl IndexMut<usize> for OwnerTasks {
	fn index_mut(&mut self, ordinal: usize) -> &mut Task {
		self.records.get_mut(&ordinal).expect("only retained tasks are addressed by ordinal")
	}
}
impl State {
	/// A task finishes once its result settled and its cleanup was reaped; neither ever changes again.
	pub fn note_finished(&mut self, oi: usize, ti: usize) {
		let task = &self.owners[oi].tasks[ti];
		if matches!(task.record.execution, Execution::Settled { .. })
			&& matches!(task.record.cleanup, Cleanup::Reaped {})
		{
			let sequence = self.sequence;
			self.owners[oi].tasks.mark_finished(ti, sequence);
		}
	}
	/// The latest sequence every live watcher of the owner that holds eviction has processed: what it drained before its
	/// latest drain.
	/// A closed owner counts as processed once its host drained the close's settlements and asked for the trim.
	fn observed_through(&self, oi: usize) -> u64 {
		if self.owners[oi].state == "closed" && self.owners[oi].settlements_drained {
			return u64::MAX;
		}
		self
			.subscriptions
			.values()
			.filter(|subscription| subscription.cap.owner == oi && subscription.hold_eviction)
			.map(|subscription| subscription.acknowledged)
			.min()
			.unwrap_or(u64::MAX)
	}
	/// Evicts the oldest finished tasks beyond the retention whose finish every watcher has processed. A closed owner
	/// that a later owner's close superseded keeps none, so closed owners together keep the retention at most, and
	/// each command's output file goes with its record (#7111). Callers drop the returned records after releasing the
	/// actor lock: a command's last reference removes its spool.
	#[must_use]
	/// Whether `sub`'s next drain, which acknowledges what its previous drain delivered, would let a finished task go
	/// that its acknowledgement holds back now (#7133).
	pub fn acknowledgement_frees(&self, sub: &Subscription) -> bool {
		let owner = &self.owners[sub.cap.owner];
		if !sub.hold_eviction || sub.acknowledged >= sub.cursor || (owner.state == "closed" && owner.settlements_drained) {
			return false;
		}
		let keep = if owner.superseded { 0 } else { FINISHED_TASK_RETENTION };
		owner
			.tasks
			.next_eviction(owner.state == "open", keep)
			.is_some_and(|finished_at| sub.acknowledged < finished_at && finished_at <= sub.cursor)
	}
	pub fn retire(&mut self, oi: usize) -> Vec<Task> {
		let keep = if self.owners[oi].superseded { 0 } else { FINISHED_TASK_RETENTION };
		// Within the retention nothing goes, whatever the watchers processed: skip reading every subscription (#7133).
		if self.owners[oi].tasks.finished.len() <= keep {
			return Vec::new();
		}
		let observed = self.observed_through(oi);
		let honor_holds = self.owners[oi].state == "open";
		let mut evicted = Vec::new();
		while let Some(task) = self.owners[oi].tasks.evict_oldest(observed, honor_holds, keep) {
			let reference = task.record.reference.clone();
			self.emit(oi, Some(reference.task_id.clone()), TaskEvent::TaskEvicted { reference });
			evicted.push(task);
		}
		evicted
	}
	/// Whether a task capability of a live owner names a task that owner evicted.
	pub fn evicted(&self, cap: &Cap) -> bool {
		cap.task.is_some_and(|ordinal| {
			self.owners.get(cap.owner).is_some_and(|owner| {
				owner.cap.generation == cap.generation && owner.tasks.evicted(ordinal)
			})
		})
	}
	/// Resolves a task lease, refusing an evicted task with `TaskEvicted` and any other unknown one with `UnknownTask`.
	pub fn known_task(&self, environment: u64, cap: &Cap) -> Door<(usize, usize)> {
		self.task(environment, cap, "UnknownTask").map_err(|error| {
			if cap.environment == environment && self.evicted(cap) {
				fail("TaskEvicted")
			} else {
				error
			}
		})
	}
	/// Resolves a task id of one owner, `task-{environment}-{owner}-{ordinal}`, without scanning its records.
	pub fn lookup(&self, oi: usize, task_id: &JsString) -> Door<TaskLease> {
		let owner = &self.owners[oi];
		let prefix = format!("task-{}-{}-", owner.cap.environment, owner.cap.owner);
		let ordinal = task_id.canonical_ordinal(&prefix).ok_or_else(|| fail("UnknownTask"))?;
		match owner.tasks.get(ordinal) {
			Some(task) => Ok(TaskLease { cap: task.cap.clone() }),
			None if owner.tasks.evicted(ordinal) => Err(fail("TaskEvicted")),
			None => Err(fail("UnknownTask")),
		}
	}
}
impl Actor {
	/// Keeps a task's record past the retention until `release_record`, while a host still reads it.
	pub(super) fn retain_record(&self, task: &TaskLease) -> Door<()> {
		let mut s = self.state.lock().unwrap();
		let (oi, ti) = s.known_task(self.id, &task.cap)?;
		s.owners[oi].tasks[ti].held = true;
		Ok(())
	}
	/// Ends a hold, evicting what the retention no longer covers. An evicted task holds nothing.
	pub(super) fn release_record(&self, task: &TaskLease) -> Door<()> {
		let mut s = self.state.lock().unwrap();
		if task.cap.environment == self.id && s.evicted(&task.cap) {
			return Ok(());
		}
		let (oi, ti) = s.known_task(self.id, &task.cap)?;
		s.owners[oi].tasks[ti].held = false;
		let evicted = s.retire(oi);
		drop(s);
		drop(evicted);
		Ok(())
	}
	/// Trims a closed owner's finished records to the retention once its host has drained every settlement the close
	/// made, without waiting for its other watchers. The owner trimmed before it keeps none from then on, nor their
	/// output files: only the latest closed owner's finished tasks stay listed (#7111). An owner that is not closed is
	/// left alone.
	pub(super) fn trim_closed(&self, owner: &OwnerLease) -> Door<()> {
		let mut s = self.state.lock().unwrap();
		if s.closing {
			return Err(fail("EnvironmentClosing"));
		}
		let oi = s.owner(self.id, &owner.cap, "EnvironmentClosing")?;
		if s.owners[oi].state != "closed" || s.owners[oi].superseded {
			return Ok(());
		}
		s.owners[oi].settlements_drained = true;
		let mut evicted = s.retire(oi);
		if let Some(previous) = s.last_trimmed.replace(oi).filter(|&previous| previous != oi) {
			s.owners[previous].superseded = true;
			evicted.extend(s.retire(previous));
		}
		drop(s);
		drop(evicted);
		Ok(())
	}
}
