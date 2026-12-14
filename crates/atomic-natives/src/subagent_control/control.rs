use std::{
	collections::HashMap,
	sync::{
		Arc, Mutex, Weak,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	time::Duration,
};

use napi::threadsafe_function::ThreadsafeFunctionCallMode;

use super::{
	AdmissionRefusal, AdmittedChild, AgentStatus, ChildPath, DEFAULT_RESIDENT_RUNTIMES,
	ExecutionGuard, ExecutionLimiter, GRACEFUL_INTERRUPTION_TIMEOUT_MS, Residency, StatusCallback,
	StatusUpdateCallback, TerminationCause,
};
/// Explicit termination causes. Timer/idle/wall-clock causes are intentionally
/// absent, making timer-driven termination unrepresentable.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerminationReceipt {
	pub cause: TerminationCause,
	pub forced: bool,
	pub grace_ms: u64,
}

struct AttemptControl {
	path: ChildPath,
	cooperative_cancel: AtomicBool,
	force_abort: AtomicBool,
	completed: AtomicBool,
	completion_notify: tokio::sync::Notify,
	termination_cause: Mutex<Option<TerminationCause>>,
	guard: Mutex<Option<ExecutionGuard>>,
}

impl AttemptControl {
	fn cancel(&self) {
		self.cooperative_cancel.store(true, Ordering::SeqCst);
	}

	fn complete(&self) {
		self.completed.store(true, Ordering::SeqCst);
		self.completion_notify.notify_waiters();
		if let Ok(mut guard) = self.guard.lock() {
			guard.take();
		}
	}

	fn request_termination(&self, cause: TerminationCause) -> TerminationCause {
		if let Ok(mut requested) = self.termination_cause.lock() {
			if let Some(existing) = *requested {
				return existing;
			}
			*requested = Some(cause);
		}
		cause
	}

	fn requested_cause(&self) -> Option<TerminationCause> {
		self.termination_cause.lock().ok().and_then(|cause| *cause)
	}

	async fn terminate(&self, cause: TerminationCause) -> TerminationReceipt {
		let cause = self.request_termination(cause);
		self.cancel();
		let completed = async {
			while !self.completed.load(Ordering::SeqCst) {
				self.completion_notify.notified().await;
			}
		};
		let cooperative = self.completed.load(Ordering::SeqCst)
			|| tokio::time::timeout(
				Duration::from_millis(GRACEFUL_INTERRUPTION_TIMEOUT_MS),
				completed,
			)
			.await
			.is_ok();
		let forced = !cooperative;
		if forced {
			self.force_abort.store(true, Ordering::SeqCst);
			self.complete();
		}
		TerminationReceipt { cause, forced, grace_ms: GRACEFUL_INTERRUPTION_TIMEOUT_MS }
	}
}

#[derive(Default)]
struct DispatchGate {
	busy: AtomicBool,
}

pub struct DispatchGuard {
	gate: Arc<DispatchGate>,
	released: bool,
}

impl Drop for DispatchGuard {
	fn drop(&mut self) {
		if !self.released {
			self.released = true;
			self.gate.busy.store(false, Ordering::SeqCst);
		}
	}
}

struct ControlState {
	registry: super::AgentRegistry,
	limiter: ExecutionLimiter,
	residency: Residency,
	dispatch: Arc<DispatchGate>,
	attempts: Mutex<HashMap<u64, Arc<AttemptControl>>>,
	termination_receipts: Mutex<HashMap<u64, TerminationReceipt>>,
	next_attempt_id: AtomicU64,
	napi_execution_guards: Mutex<HashMap<u64, ExecutionGuard>>,
	next_napi_guard_id: AtomicU64,
	callbacks: Mutex<HashMap<ChildPath, Vec<Arc<StatusCallback>>>>,
	status_update_callbacks: Mutex<HashMap<ChildPath, Vec<Arc<StatusUpdateCallback>>>>,
}

impl ControlState {
	fn new(running_capacity: Option<usize>, resident_runtimes: usize) -> Self {
		Self {
			registry: super::AgentRegistry::new(),
			limiter: running_capacity
				.map_or_else(ExecutionLimiter::new, ExecutionLimiter::with_capacity),
			residency: Residency::new(resident_runtimes),
			dispatch: Arc::new(DispatchGate::default()),
			attempts: Mutex::new(HashMap::new()),
			termination_receipts: Mutex::new(HashMap::new()),
			next_attempt_id: AtomicU64::new(1),
			napi_execution_guards: Mutex::new(HashMap::new()),
			next_napi_guard_id: AtomicU64::new(1),
			callbacks: Mutex::new(HashMap::new()),
			status_update_callbacks: Mutex::new(HashMap::new()),
		}
	}
}

#[derive(Default)]
pub(crate) struct HostMarker;

/// Cloneable root-scoped control plane. The host edge is weak so child handles
/// cannot create an ownership cycle.
#[derive(Clone)]
pub struct SubagentControl {
	state: Arc<ControlState>,
	host: Weak<HostMarker>,
	parent_path: ChildPath,
}

impl SubagentControl {
	pub fn new(parent_path: impl AsRef<str>) -> Result<Self, String> {
		Self::with_resident_runtimes(parent_path, DEFAULT_RESIDENT_RUNTIMES)
	}

	pub fn with_execution_capacity(
		parent_path: impl AsRef<str>,
		capacity: usize,
	) -> Result<Self, String> {
		Self::with_state(parent_path, ControlState::new(Some(capacity), capacity))
	}

	pub fn with_resident_runtimes(
		parent_path: impl AsRef<str>,
		resident_runtimes: usize,
	) -> Result<Self, String> {
		Self::with_state(parent_path, ControlState::new(None, resident_runtimes))
	}

	fn with_state(parent_path: impl AsRef<str>, state: ControlState) -> Result<Self, String> {
		let parent_path = ChildPath::new(parent_path)?;
		Ok(Self { state: Arc::new(state), host: Weak::new(), parent_path })
	}

	pub(crate) fn with_host(
		parent_path: ChildPath,
		host: &Arc<HostMarker>,
		running_capacity: Option<usize>,
	) -> Self {
		let resident_runtimes = running_capacity.unwrap_or(DEFAULT_RESIDENT_RUNTIMES);
		Self {
			state: Arc::new(ControlState::new(running_capacity, resident_runtimes)),
			host: Arc::downgrade(host),
			parent_path,
		}
	}

	pub fn parent_path(&self) -> &ChildPath {
		&self.parent_path
	}

	pub fn host_is_alive(&self) -> bool {
		self.host.upgrade().is_some()
	}

	pub fn registry(&self) -> super::AgentRegistry {
		self.state.registry.clone()
	}

	pub fn limiter(&self) -> ExecutionLimiter {
		self.state.limiter.clone()
	}

	pub fn residency(&self) -> Residency {
		self.state.residency.clone()
	}

	pub fn register_agent(&self, name: impl Into<String>) {
		self.state.registry.register_agent(name);
	}

	pub fn enter_dispatch(&self) -> Result<DispatchGuard, AdmissionRefusal> {
		self
			.state
			.dispatch
			.busy
			.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
			.map(|_| DispatchGuard { gate: Arc::clone(&self.state.dispatch), released: false })
			.map_err(|_| AdmissionRefusal::DispatchGuardBusy)
	}

	pub fn admit_child_session(
		&self,
		spec: super::ChildSpec,
		parent: super::ParentContext,
	) -> Result<AdmittedChild, AdmissionRefusal> {
		let _dispatch = self.enter_dispatch()?;
		let child_depth = parent.depth.child_with_limit(parent.max_depth)?;
		if let Some(cwd) = spec.cwd.as_deref() {
			super::validate_cwd(cwd).map_err(AdmissionRefusal::InvalidCwd)?;
		}
		let mut reservation = self.state.registry.reserve_spawn_typed(
			parent.path(),
			spec.task_name(),
			child_depth,
			spec.agent_name.as_deref(),
		)?;
		reservation.start().map_err(|error| AdmissionRefusal::InvalidCwd(error.to_string()))?;
		let child =
			reservation.commit().map_err(|error| AdmissionRefusal::InvalidCwd(error.to_string()))?;
		self
			.state
			.residency
			.register(child.path().clone(), false)
			.map_err(|error| AdmissionRefusal::InvalidCwd(error.to_string()))?;
		Ok(child)
	}

	pub fn begin_child_attempt(&self, child: &AdmittedChild) -> Result<u64, AdmissionRefusal> {
		if child.status_watch().current().is_terminal() {
			return Err(AdmissionRefusal::TerminalChild);
		}
		let guard = self.state.limiter.try_acquire()?;
		self
			.state
			.residency
			.ensure_child_loaded(child.path())
			.map_err(|error| AdmissionRefusal::InvalidCwd(error.to_string()))?;
		self
			.state
			.residency
			.set_active_turn(child.path(), true)
			.map_err(|error| AdmissionRefusal::InvalidCwd(error.to_string()))?;
		if !child.status_watch().publish(AgentStatus::Running) {
			self
				.state
				.residency
				.set_active_turn(child.path(), false)
				.map_err(|error| AdmissionRefusal::InvalidCwd(error.to_string()))?;
			return Err(AdmissionRefusal::TerminalChild);
		}
		self.notify_status(child.path(), AgentStatus::Running);
		let id = self.state.next_attempt_id.fetch_add(1, Ordering::Relaxed);
		let attempt = Arc::new(AttemptControl {
			path: child.path().clone(),
			cooperative_cancel: AtomicBool::new(false),
			force_abort: AtomicBool::new(false),
			completed: AtomicBool::new(false),
			completion_notify: tokio::sync::Notify::new(),
			termination_cause: Mutex::new(None),
			guard: Mutex::new(Some(guard)),
		});
		self
			.state
			.attempts
			.lock()
			.map_err(|_| AdmissionRefusal::DispatchGuardBusy)?
			.insert(id, attempt);
		Ok(id)
	}

	pub fn finish_child_attempt(&self, id: u64, status: AgentStatus) -> Result<(), String> {
		if status == AgentStatus::Continued {
			let attempt = self
				.state
				.attempts
				.lock()
				.map_err(|_| "attempt registry unavailable".to_owned())?
				.get(&id)
				.cloned()
				.ok_or_else(|| "unknown attempt".to_owned())?;
			self.state.registry.set_status(&attempt.path, status)?;
			self.notify_status(&attempt.path, status);
			return Ok(());
		}
		if matches!(status, AgentStatus::Pending | AgentStatus::Running) {
			return Err("attempt completion requires a terminal status".to_owned());
		}
		let attempt = self
			.state
			.attempts
			.lock()
			.map_err(|_| "attempt registry unavailable".to_owned())?
			.remove(&id);
		let Some(attempt) = attempt else {
			let terminated = self
				.state
				.termination_receipts
				.lock()
				.map_err(|_| "termination receipt registry unavailable".to_owned())?
				.contains_key(&id);
			return if terminated { Ok(()) } else { Err("unknown attempt".to_owned()) };
		};
		let cause = attempt.requested_cause();
		attempt.complete();
		self
			.state
			.residency
			.set_active_turn(&attempt.path, false)
			.map_err(|error| error.to_string())?;
		self
			.state
			.residency
			.set_terminal(&attempt.path, status.is_terminal())
			.map_err(|error| error.to_string())?;
		self.state.registry.set_status_with_cause(&attempt.path, status, cause)?;
		self.notify_status(&attempt.path, status);
		Ok(())
	}

	pub async fn terminate_child_attempt(
		&self,
		id: u64,
		cause: TerminationCause,
	) -> Result<TerminationReceipt, String> {
		let attempt = self
			.state
			.attempts
			.lock()
			.map_err(|_| "attempt registry unavailable".to_owned())?
			.get(&id)
			.cloned();
		let Some(attempt) = attempt else {
			return self
				.state
				.termination_receipts
				.lock()
				.map_err(|_| "termination receipt registry unavailable".to_owned())?
				.get(&id)
				.copied()
				.ok_or_else(|| "unknown attempt".to_owned());
		};
		let receipt = attempt.terminate(cause).await;
		self
			.state
			.termination_receipts
			.lock()
			.map_err(|_| "termination receipt registry unavailable".to_owned())?
			.insert(id, receipt);
		let removed = self
			.state
			.attempts
			.lock()
			.map_err(|_| "attempt registry unavailable".to_owned())?
			.remove(&id);
		let Some(attempt) = removed else {
			return Ok(receipt);
		};
		let cause = attempt.requested_cause();
		attempt.complete();
		self
			.state
			.residency
			.set_active_turn(&attempt.path, false)
			.map_err(|error| error.to_string())?;
		self.state.residency.set_terminal(&attempt.path, true).map_err(|error| error.to_string())?;
		self.state.registry.set_status_with_cause(&attempt.path, AgentStatus::Interrupted, cause)?;
		self.notify_status(&attempt.path, AgentStatus::Interrupted);
		Ok(receipt)
	}

	pub fn acquire_napi_guard(&self) -> Result<u64, AdmissionRefusal> {
		let guard = self.state.limiter.try_acquire()?;
		let id = self.state.next_napi_guard_id.fetch_add(1, Ordering::Relaxed);
		self
			.state
			.napi_execution_guards
			.lock()
			.map_err(|_| AdmissionRefusal::CapacityExhausted)?
			.insert(id, guard);
		Ok(id)
	}

	pub fn release_napi_guard(&self, id: u64) -> bool {
		self
			.state
			.napi_execution_guards
			.lock()
			.map(|mut guards| guards.remove(&id).is_some())
			.unwrap_or(false)
	}

	pub fn list_children(&self) -> Vec<super::ChildIdentity> {
		let loaded = self.state.residency.clone();
		self
			.state
			.registry
			.list()
			.into_iter()
			.map(|mut identity| {
				if let Ok(path) = ChildPath::new(&identity.path) {
					identity.loaded = loaded.is_loaded(&path).unwrap_or(false);
				}
				identity
			})
			.collect()
	}

	pub fn publish_status(&self, path: impl AsRef<str>, status: AgentStatus) -> Result<(), String> {
		let path = ChildPath::new(path).map_err(|error| error.to_string())?;
		self.state.registry.set_status(&path, status)?;
		self.notify_status(&path, status);
		Ok(())
	}

	fn notify_status(&self, path: &ChildPath, _status: AgentStatus) {
		let Some(child) = self.state.registry.get(path) else {
			return;
		};
		let update = child.status_watch().current_update();
		let callbacks = self
			.state
			.callbacks
			.lock()
			.ok()
			.and_then(|callbacks| callbacks.get(path).cloned())
			.unwrap_or_default();
		for callback in callbacks {
			callback.call(update.status.as_str().to_owned(), ThreadsafeFunctionCallMode::NonBlocking);
		}
		let update_callbacks = self
			.state
			.status_update_callbacks
			.lock()
			.ok()
			.and_then(|callbacks| callbacks.get(path).cloned())
			.unwrap_or_default();
		for callback in update_callbacks {
			callback.call(
				super::NativeStatusUpdate { status: update.status, cause: update.cause },
				ThreadsafeFunctionCallMode::NonBlocking,
			);
		}
	}

	pub(crate) fn subscribe_status(
		&self,
		path: ChildPath,
		callback: StatusCallback,
	) -> Result<(), String> {
		let child = self.state.registry.get(&path).ok_or_else(|| "unknown child path".to_owned())?;
		let callback = Arc::new(callback);
		callback.call(
			child.status_watch().current().as_str().to_owned(),
			ThreadsafeFunctionCallMode::NonBlocking,
		);
		self
			.state
			.callbacks
			.lock()
			.map_err(|_| "status callback registry unavailable".to_owned())?
			.entry(path)
			.or_default()
			.push(callback);
		Ok(())
	}

	pub(crate) fn subscribe_status_with_cause(
		&self,
		path: ChildPath,
		callback: StatusUpdateCallback,
	) -> Result<(), String> {
		let child = self.state.registry.get(&path).ok_or_else(|| "unknown child path".to_owned())?;
		let callback = Arc::new(callback);
		let update = child.status_watch().current_update();
		callback.call(
			super::NativeStatusUpdate { status: update.status, cause: update.cause },
			ThreadsafeFunctionCallMode::NonBlocking,
		);
		self
			.state
			.status_update_callbacks
			.lock()
			.map_err(|_| "status callback registry unavailable".to_owned())?
			.entry(path)
			.or_default()
			.push(callback);
		Ok(())
	}
}

pub(crate) fn refusal_kind(refusal: &AdmissionRefusal) -> super::AdmissionRefusalKind {
	match refusal {
		AdmissionRefusal::DepthExceeded(_) => super::AdmissionRefusalKind::DepthExceeded,
		AdmissionRefusal::CapacityExhausted => super::AdmissionRefusalKind::CapacityExhausted,
		AdmissionRefusal::DispatchGuardBusy => super::AdmissionRefusalKind::DispatchGuardBusy,
		AdmissionRefusal::InvalidCwd(_) => super::AdmissionRefusalKind::InvalidCwd,
		AdmissionRefusal::UnknownAgent => super::AdmissionRefusalKind::UnknownAgent,
		AdmissionRefusal::TerminalChild => super::AdmissionRefusalKind::TerminalChild,
	}
}
#[cfg(test)]
mod tests {
	use std::time::Instant;

	use super::super::{
		AgentRegistry, ChildPath, ChildSpec, Depth, LifecycleEvent, ParentContext, ReservationError,
		ResidencyError, StatusWatch,
	};
	use super::*;

	fn path(value: &str) -> ChildPath {
		ChildPath::new(value).expect("valid child path")
	}

	#[test]
	fn canonical_paths_start_at_one_and_increment_per_parent_and_task() {
		let registry = AgentRegistry::new();
		let mut first = registry.reserve_spawn("parent", "analysis", 0).expect("reserve first");
		assert_eq!(first.path().as_str(), "parent/analysis_1");
		first.start().expect("start first");
		let first = first.commit().expect("commit first");
		assert_eq!(first.path().as_str(), "parent/analysis_1");
		let mut second = registry.reserve_spawn("parent", "analysis", 0).expect("reserve second");
		assert_eq!(second.path().as_str(), "parent/analysis_2");
		second.start().expect("start second");
		let _second = second.commit().expect("commit second");
		let mut different = registry.reserve_spawn("parent", "review", 0).expect("reserve different");
		assert_eq!(different.path().as_str(), "parent/review_1");
		different.start().expect("start different");
		different.commit().expect("commit different");
	}

	#[test]
	fn reservation_drop_releases_every_uncommitted_interleaving() {
		let registry = AgentRegistry::new();
		let reservation = registry.reserve_spawn("parent", "analysis", 0).expect("reserve");
		assert_eq!(registry.pending_reservations(), 1);
		drop(reservation);
		assert_eq!(registry.pending_reservations(), 0);
		assert!(registry.list().is_empty());
		let reservation = registry.reserve_spawn("parent", "analysis", 0).expect("reserve");
		assert!(matches!(reservation.commit(), Err(ReservationError::NotStarted)));
		assert_eq!(registry.pending_reservations(), 0);
		assert!(registry.list().is_empty());

		let mut reservation = registry.reserve_spawn("parent", "analysis", 0).expect("reserve");
		assert_eq!(reservation.path().as_str(), "parent/analysis_1");
		reservation.start().expect("start");
		assert_eq!(registry.pending_reservations(), 1);
		drop(reservation);
		assert_eq!(registry.pending_reservations(), 0);
		assert!(registry.list().is_empty());

		let mut reservation = registry.reserve_spawn("parent", "analysis", 0).expect("reserve");
		assert_eq!(reservation.path().as_str(), "parent/analysis_1");
		reservation.start().expect("start");
		let _committed = reservation.commit().expect("commit");
		assert_eq!(registry.pending_reservations(), 0);
		assert_eq!(registry.list().len(), 1);
	}

	#[test]
	fn a_default_limiter_starts_every_turn_at_once() {
		let limiter = ExecutionLimiter::default();
		assert_eq!(limiter.capacity(), None);
		let guards: Vec<_> =
			(0..1_001).map(|_| limiter.try_acquire().expect("every turn starts")).collect();
		assert_eq!(limiter.active(), 1_001);
		drop(guards);
		assert_eq!(limiter.active(), 0);
	}

	#[test]
	fn configured_execution_guards_are_turn_scoped() {
		let limiter = ExecutionLimiter::with_capacity(4);
		assert_eq!(limiter.capacity(), Some(4));
		let mut guards: Vec<_> =
			(0..4).map(|_| limiter.try_acquire().expect("capacity slot")).collect();
		assert_eq!(limiter.active(), 4);
		assert!(matches!(limiter.try_acquire(), Err(AdmissionRefusal::CapacityExhausted)));
		drop(guards.remove(0));
		assert_eq!(limiter.active(), 3);
		let guard = limiter.try_acquire().expect("slot released between turns");
		assert_eq!(limiter.active(), 4);
		drop(guard);
	}

	#[test]
	fn configured_execution_guards_use_the_requested_capacity() {
		let limiter = ExecutionLimiter::with_capacity(100);
		let guards: Vec<_> = (0..100).map(|_| limiter.try_acquire().expect("slot")).collect();
		assert_eq!(limiter.active(), 100);
		assert!(matches!(limiter.try_acquire(), Err(AdmissionRefusal::CapacityExhausted)));
		drop(guards);
		assert_eq!(limiter.active(), 0);
	}

	#[test]
	fn configured_control_sizes_execution_and_residency_together() {
		let control = SubagentControl::with_execution_capacity("parent", 8).expect("control");
		let parent = ParentContext::new("parent", 0).expect("parent");
		let mut attempts = Vec::new();
		for index in 0..=8 {
			let child = control
				.admit_child_session(ChildSpec::new(format!("task-{index}")), parent.clone())
				.expect("child");
			let attempt = control.begin_child_attempt(&child);
			if index < 8 {
				attempts.push(attempt.expect("configured slot"));
			} else {
				assert_eq!(attempt, Err(AdmissionRefusal::CapacityExhausted));
			}
		}
		assert_eq!(control.residency().loaded_count(), 8);
		for attempt in attempts {
			control.finish_child_attempt(attempt, AgentStatus::Ok).expect("finish");
		}
		assert_eq!(control.limiter().active(), 0);
	}

	#[test]
	fn a_third_active_turn_starts_past_two_resident_runtimes_and_idle_ones_unload() {
		let control = SubagentControl::with_resident_runtimes("parent", 2).expect("control");
		let parent = ParentContext::new("parent", 0).expect("parent");
		let children: Vec<_> = (0..4)
			.map(|index| {
				control
					.admit_child_session(ChildSpec::new(format!("task-{index}")), parent.clone())
					.expect("child")
			})
			.collect();
		let attempts: Vec<_> = children[..3]
			.iter()
			.map(|child| control.begin_child_attempt(child).expect("the turn starts at once"))
			.collect();
		let residency = control.residency();
		assert_eq!(control.limiter().active(), 3);
		assert_eq!(residency.loaded_count(), 3);

		control.finish_child_attempt(attempts[0], AgentStatus::Ok).expect("finish first");
		assert_eq!(residency.loaded_count(), 2);
		assert!(!residency.is_loaded(children[0].path()).expect("first state"));

		control.finish_child_attempt(attempts[1], AgentStatus::Ok).expect("finish second");
		control.finish_child_attempt(attempts[2], AgentStatus::Error).expect("finish third");
		assert_eq!(residency.loaded_count(), 2);

		let fourth = control.begin_child_attempt(&children[3]).expect("fourth turn");
		assert_eq!(residency.loaded_count(), 2);
		assert!(!residency.is_loaded(children[1].path()).expect("second state"));
		assert!(residency.is_loaded(children[2].path()).expect("third state"));
		control.finish_child_attempt(fourth, AgentStatus::Ok).expect("finish fourth");
		assert_eq!(control.limiter().active(), 0);
		assert_eq!(residency.loaded_count(), 2);
		residency.assert_indexes_match_entries();
	}

	#[tokio::test(flavor = "current_thread")]
	async fn an_interrupted_turn_frees_its_runtime_for_unloading() {
		let control = SubagentControl::with_resident_runtimes("parent", 1).expect("control");
		let parent = ParentContext::new("parent", 0).expect("parent");
		let first =
			control.admit_child_session(ChildSpec::new("first"), parent.clone()).expect("first");
		let second = control.admit_child_session(ChildSpec::new("second"), parent).expect("second");
		let first_attempt = control.begin_child_attempt(&first).expect("first turn");
		let second_attempt = control.begin_child_attempt(&second).expect("second turn");
		assert_eq!(control.residency().loaded_count(), 2);
		control
			.terminate_child_attempt(first_attempt, TerminationCause::Interrupt)
			.await
			.expect("interrupt first");
		assert_eq!(control.residency().loaded_count(), 1);
		assert!(!control.residency().is_loaded(first.path()).expect("first state"));
		assert!(control.residency().is_loaded(second.path()).expect("second state"));
		control.finish_child_attempt(second_attempt, AgentStatus::Ok).expect("finish second");
	}

	#[test]
	fn native_running_capacity_is_unset_when_missing_or_zero() {
		assert_eq!(super::super::resolve_running_capacity(None), None);
		assert_eq!(super::super::resolve_running_capacity(Some(0)), None);
		assert_eq!(super::super::resolve_running_capacity(Some(100)), Some(100));
	}

	#[test]
	fn residency_requires_terminal_idle_and_delivered_before_unload() {
		let residency = Residency::new(2);
		let child = path("parent/analysis_1");
		residency.register(child.clone(), true).expect("register");
		assert_eq!(residency.unload(&child), Err(ResidencyError::NotUnloadable));
		residency.set_terminal(&child, true).expect("terminal");
		residency.set_active_turn(&child, true).expect("active");
		assert_eq!(residency.unload(&child), Err(ResidencyError::NotUnloadable));
		residency.set_active_turn(&child, false).expect("idle");
		residency.set_pending_delivery(&child, true).expect("pending delivery");
		assert_eq!(residency.unload(&child), Err(ResidencyError::NotUnloadable));
		residency.set_pending_delivery(&child, false).expect("delivered");
		residency.unload(&child).expect("unloadable");
		assert!(!residency.is_loaded(&child).expect("state"));
		residency.assert_indexes_match_entries();
	}

	#[test]
	fn residency_evicts_lru_and_protects_load_slot() {
		let residency = Residency::new(2);
		let first = path("parent/analysis_1");
		let second = path("parent/analysis_2");
		let cold = path("parent/analysis_3");
		residency.register(first.clone(), true).expect("first");
		residency.register(second.clone(), true).expect("second");
		residency.register(cold.clone(), false).expect("cold");
		for child in [&first, &second] {
			residency.set_terminal(child, true).expect("terminal");
		}
		residency.touch(&second).expect("touch second");
		assert_eq!(residency.evict_lru(), Some(first.clone()));
		assert!(!residency.is_loaded(&first).expect("first state"));

		residency.ensure_child_loaded(&first).expect("load first");
		assert!(residency.is_loaded(&first).expect("first loaded"));
		let protected = residency.protect_for_load(&cold).expect("protect cold slot");
		assert_eq!(residency.evict_lru(), Some(second));
		drop(protected);
		residency.assert_indexes_match_entries();
	}

	#[test]
	fn residency_unloads_an_idle_runtime_once_its_protection_ends() {
		let residency = Residency::new(1);
		let idle = path("parent/analysis_1");
		let busy = path("parent/analysis_2");
		residency.register(idle.clone(), true).expect("idle");
		let protected = residency.protect_for_load(&idle).expect("protect idle");
		residency.set_terminal(&idle, true).expect("idle terminal");
		residency.register(busy.clone(), true).expect("busy");
		residency.set_active_turn(&busy, true).expect("busy active");
		assert_eq!(residency.loaded_count(), 2, "a protected runtime stays loaded");
		drop(protected);
		assert_eq!(residency.loaded_count(), 1);
		assert!(!residency.is_loaded(&idle).expect("idle state"));
		residency.assert_indexes_match_entries();
	}

	#[test]
	fn a_burst_of_100_000_child_turns_unloads_each_idle_runtime_once() {
		const CHILDREN: usize = 100_000;
		const RESIDENT: usize = 1_000;
		let residency = Residency::new(RESIDENT);
		let children: Vec<_> =
			(1..=CHILDREN).map(|index| path(&format!("parent/analysis_{index}"))).collect();
		let mut unloads = 0;
		for child in &children {
			residency.register(child.clone(), false).expect("register");
			let before = residency.loaded_count();
			residency.ensure_child_loaded(child).expect("load");
			unloads += before + 1 - residency.loaded_count();
			residency.set_active_turn(child, true).expect("active");
			residency.set_active_turn(child, false).expect("idle");
			residency.set_terminal(child, true).expect("terminal");
			assert!(residency.loaded_count() <= RESIDENT);
		}
		assert_eq!(unloads, CHILDREN - RESIDENT);
		assert_eq!(residency.loaded_count(), RESIDENT);
		assert!(!residency.is_loaded(&children[CHILDREN - RESIDENT - 1]).expect("older state"));
		assert!(residency.is_loaded(&children[CHILDREN - RESIDENT]).expect("newer state"));
		residency.assert_indexes_match_entries();
	}

	#[test]
	fn residency_loads_past_its_size_while_every_runtime_is_busy_and_shrinks_when_one_idles() {
		let residency = Residency::new(1);
		let first = path("parent/analysis_1");
		let second = path("parent/analysis_2");
		let loaded_at_registration = path("parent/analysis_3");
		residency.register(first.clone(), false).expect("first");
		residency.register(second.clone(), false).expect("second");
		residency.ensure_child_loaded(&first).expect("load first");
		residency.set_active_turn(&first, true).expect("first active");
		residency.ensure_child_loaded(&second).expect("load second while first is busy");
		residency.set_active_turn(&second, true).expect("second active");
		residency
			.register(loaded_at_registration.clone(), true)
			.expect("register a loaded runtime while both are busy");
		assert_eq!(residency.loaded_count(), 3);

		residency.set_active_turn(&first, false).expect("first idle");
		assert_eq!(residency.loaded_count(), 3, "a runtime that is not terminal stays loaded");
		residency.set_terminal(&first, true).expect("first terminal");
		assert_eq!(residency.loaded_count(), 2);
		assert!(!residency.is_loaded(&first).expect("first state"));

		residency.set_pending_delivery(&loaded_at_registration, true).expect("third undelivered");
		residency.set_terminal(&loaded_at_registration, true).expect("third terminal");
		assert_eq!(residency.loaded_count(), 2, "an undelivered runtime stays loaded");
		residency.set_pending_delivery(&loaded_at_registration, false).expect("third delivered");
		assert_eq!(residency.loaded_count(), 1);
		assert!(residency.is_loaded(&second).expect("an active runtime stays loaded"));
		residency.assert_indexes_match_entries();
	}

	#[test]
	fn status_watch_reduces_to_each_contract_status() {
		for (event, expected) in [
			(LifecycleEvent::Pending, AgentStatus::Pending),
			(LifecycleEvent::Running, AgentStatus::Running),
			(LifecycleEvent::Ok, AgentStatus::Ok),
			(LifecycleEvent::Error, AgentStatus::Error),
			(LifecycleEvent::Interrupted, AgentStatus::Interrupted),
			(LifecycleEvent::Continued, AgentStatus::Continued),
		] {
			let watch = StatusWatch::new();
			assert_eq!(watch.reduce(event), expected);
			assert_eq!(watch.current(), expected);
		}
	}

	#[test]
	fn continued_attempt_keeps_identity_and_turn_guard_until_terminal_completion() {
		let control = SubagentControl::new("parent").expect("control");
		let parent = ParentContext::new("parent", 0).expect("parent");
		let child =
			control.admit_child_session(ChildSpec::new("analysis"), parent).expect("admit child");
		let attempt = control.begin_child_attempt(&child).expect("begin attempt");
		control.finish_child_attempt(attempt, AgentStatus::Continued).expect("continue attempt");
		assert_eq!(control.limiter().active(), 1);
		assert_eq!(child.status_watch().current(), AgentStatus::Continued);
		control.finish_child_attempt(attempt, AgentStatus::Ok).expect("finish attempt");
		assert_eq!(control.limiter().active(), 0);
		assert_eq!(child.status_watch().current(), AgentStatus::Ok);
	}

	#[test]
	fn ok_and_error_children_refuse_new_attempts_and_keep_their_terminal_status() {
		for terminal_status in [AgentStatus::Ok, AgentStatus::Error] {
			let control = SubagentControl::new("parent").expect("control");
			let parent = ParentContext::new("parent", 0).expect("parent");
			let child = control
				.admit_child_session(
					ChildSpec::new(format!("task-{}", terminal_status.as_str())),
					parent,
				)
				.expect("admit child");
			let attempt = control.begin_child_attempt(&child).expect("begin attempt");
			control.finish_child_attempt(attempt, terminal_status).expect("finish attempt");

			assert_eq!(control.begin_child_attempt(&child), Err(AdmissionRefusal::TerminalChild));
			control
				.publish_status(child.path().as_str(), AgentStatus::Running)
				.expect("publish ignored");
			assert_eq!(child.status_watch().current(), terminal_status);
		}
	}

	#[tokio::test(flavor = "current_thread")]
	async fn interrupted_child_refuses_a_new_attempt_and_stays_interrupted() {
		let control = SubagentControl::new("parent").expect("control");
		let parent = ParentContext::new("parent", 0).expect("parent");
		let child =
			control.admit_child_session(ChildSpec::new("analysis"), parent).expect("admit child");
		let attempt = control.begin_child_attempt(&child).expect("begin attempt");
		control
			.terminate_child_attempt(attempt, TerminationCause::Interrupt)
			.await
			.expect("interrupt attempt");

		assert_eq!(control.begin_child_attempt(&child), Err(AdmissionRefusal::TerminalChild));
		control.publish_status(child.path().as_str(), AgentStatus::Running).expect("publish ignored");
		assert_eq!(child.status_watch().current(), AgentStatus::Interrupted);
		assert_eq!(child.status_watch().current_cause(), Some(TerminationCause::Interrupt));
	}

	#[tokio::test(flavor = "current_thread")]
	async fn cancellation_waits_for_literal_grace_then_forces() {
		let limiter = ExecutionLimiter::default();
		let guard = limiter.try_acquire().expect("guard");
		let attempt = AttemptControl {
			path: path("parent/analysis_1"),
			cooperative_cancel: AtomicBool::new(false),
			force_abort: AtomicBool::new(false),
			completed: AtomicBool::new(false),
			completion_notify: tokio::sync::Notify::new(),
			termination_cause: Mutex::new(None),
			guard: Mutex::new(Some(guard)),
		};
		let started = Instant::now();
		let receipt = attempt.terminate(TerminationCause::Interrupt).await;
		assert!(started.elapsed() >= Duration::from_millis(GRACEFUL_INTERRUPTION_TIMEOUT_MS));
		assert_eq!(receipt.grace_ms, 100);
		assert!(receipt.forced);
		assert!(attempt.cooperative_cancel.load(Ordering::SeqCst));
		assert!(attempt.force_abort.load(Ordering::SeqCst));
	}

	#[tokio::test(flavor = "current_thread")]
	async fn cancellation_completes_cooperatively_inside_literal_grace() {
		let limiter = ExecutionLimiter::default();
		let guard = limiter.try_acquire().expect("guard");
		let attempt = Arc::new(AttemptControl {
			path: path("parent/analysis_1"),
			cooperative_cancel: AtomicBool::new(false),
			force_abort: AtomicBool::new(false),
			completed: AtomicBool::new(false),
			completion_notify: tokio::sync::Notify::new(),
			termination_cause: Mutex::new(None),
			guard: Mutex::new(Some(guard)),
		});
		let completer = Arc::clone(&attempt);
		let completion_task = tokio::spawn(async move {
			tokio::time::sleep(Duration::from_millis(10)).await;
			completer.complete();
		});
		let receipt = attempt.terminate(TerminationCause::Interrupt).await;
		completion_task.await.expect("completion task");
		assert!(!receipt.forced);
		assert!(!attempt.force_abort.load(Ordering::SeqCst));
	}

	#[tokio::test(flavor = "current_thread")]
	async fn termination_cause_is_recorded_in_registry_and_status_watch() {
		for cause in [
			TerminationCause::Abort,
			TerminationCause::Interrupt,
			TerminationCause::FailFastSkip,
			TerminationCause::ParentShutdown,
		] {
			let control = SubagentControl::new("parent").expect("control");
			let parent = ParentContext::new("parent", 0).expect("parent");
			let child =
				control.admit_child_session(ChildSpec::new("analysis"), parent).expect("admit child");
			let path = child.path().to_string();
			let attempt = control.begin_child_attempt(&child).expect("begin attempt");
			let receipt =
				control.terminate_child_attempt(attempt, cause).await.expect("terminate child attempt");
			assert_eq!(receipt.cause, cause);
			let identity = control
				.list_children()
				.into_iter()
				.find(|identity| identity.path == path)
				.expect("child identity");
			assert_eq!(identity.status, AgentStatus::Interrupted);
			assert_eq!(identity.cause, Some(cause));
			assert_eq!(child.status_watch().current_update().cause, Some(cause));
		}
	}

	#[tokio::test(flavor = "current_thread")]
	async fn terminated_attempt_completion_is_idempotent_but_unknown_ids_are_refused() {
		let control = SubagentControl::new("parent").expect("control");
		let parent = ParentContext::new("parent", 0).expect("parent");
		let child =
			control.admit_child_session(ChildSpec::new("analysis"), parent).expect("admit child");
		let attempt = control.begin_child_attempt(&child).expect("begin attempt");
		let receipt = control
			.terminate_child_attempt(attempt, TerminationCause::Interrupt)
			.await
			.expect("terminate attempt");

		assert_eq!(control.finish_child_attempt(attempt, AgentStatus::Interrupted), Ok(()));
		assert_eq!(
			control
				.terminate_child_attempt(attempt, TerminationCause::Interrupt)
				.await
				.expect("repeat termination"),
			receipt
		);
		assert_eq!(
			control.finish_child_attempt(attempt + 1_000_000, AgentStatus::Interrupted),
			Err("unknown attempt".to_owned())
		);
		assert_eq!(
			control.terminate_child_attempt(attempt + 1_000_000, TerminationCause::Interrupt).await,
			Err("unknown attempt".to_owned())
		);
	}

	#[test]
	fn termination_cause_is_exhaustive_without_timer_variant() {
		fn label(cause: TerminationCause) -> &'static str {
			match cause {
				TerminationCause::Abort => "abort",
				TerminationCause::Interrupt => "interrupt",
				TerminationCause::FailFastSkip => "fail-fast-skip",
				TerminationCause::ParentShutdown => "parent-shutdown",
			}
		}
		assert_eq!(label(TerminationCause::Abort), "abort");
		assert_eq!(label(TerminationCause::Interrupt), "interrupt");
		assert_eq!(label(TerminationCause::FailFastSkip), "fail-fast-skip");
		assert_eq!(label(TerminationCause::ParentShutdown), "parent-shutdown");
	}

	#[test]
	fn default_depth_limit_and_other_refusals_are_typed() {
		assert_eq!(Depth::new(4), Err(AdmissionRefusal::DepthExceeded(3)));
		let control = SubagentControl::new("parent").expect("control");
		let _dispatch = control.enter_dispatch().expect("dispatch");
		assert!(matches!(control.enter_dispatch(), Err(AdmissionRefusal::DispatchGuardBusy)));
		let limiter = ExecutionLimiter::with_capacity(4);
		let _guards: Vec<_> = (0..4).map(|_| limiter.try_acquire().expect("guard")).collect();
		assert!(matches!(limiter.try_acquire(), Err(AdmissionRefusal::CapacityExhausted)));
		assert_eq!(
			super::super::validate_cwd("../untrusted"),
			Err("cwd must not contain a parent traversal component".to_owned())
		);
		let registry = control.registry();
		assert!(matches!(
			registry.reserve_spawn("parent", "analysis", 4),
			Err(AdmissionRefusal::DepthExceeded(3))
		));
		assert!(matches!(
			registry.reserve_spawn_typed(
				&path("parent"),
				"analysis",
				Depth::new(0).unwrap(),
				Some("missing")
			),
			Err(AdmissionRefusal::UnknownAgent)
		));
	}

	#[test]
	fn admitted_depth_is_derived_and_persisted() {
		let control = SubagentControl::new("parent").expect("control");
		let parent = ParentContext::new("parent", 2).expect("parent depth");
		let child = control
			.admit_child_session(ChildSpec::new("analysis"), parent)
			.expect("admit depth three");
		assert_eq!(child.depth().value(), 3);
		assert_eq!(
			Depth(u8::MAX).child_with_limit(u8::MAX),
			Err(AdmissionRefusal::DepthExceeded(u8::MAX))
		);
		let too_deep = ParentContext::with_limit("parent", 1, 1).expect("parent depth");
		assert!(matches!(
			control.admit_child_session(ChildSpec::new("analysis"), too_deep),
			Err(AdmissionRefusal::DepthExceeded(1))
		));
	}
}
