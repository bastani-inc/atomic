//! Owner-bound agent task authority. JavaScript capabilities never enter the actor store.
use napi::{
	Env, Status,
	bindgen_prelude::{JsObjectValue, Object, PromiseRaw, ToNapiValue, Unknown},
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use std::{
	cell::RefCell,
	collections::{BTreeMap, VecDeque},
	sync::{
		Arc, Mutex,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	time::Duration,
};
mod events;
mod owner;
mod process;
mod report_identity;
mod retention;
#[cfg(test)]
mod retention_tests;
mod strings;
mod task;
#[cfg(test)]
mod tests;
mod waits;
#[cfg(test)]
mod watch_tests;
pub use events::*;
pub use owner::*;
pub use process::{
	CommandIntent, CommandOutputSink, CommandResourceOptions, CommandShell, CommandTaskKind,
	CommandTerminal, InputData, InputReceipt, OutputPage, OutputRange, StdinLease,
};
use report_identity::{TASK_REPORT_IDENTITY_WINDOW, activity_hash};
use retention::OwnerTasks;
use strings::JsString;
pub use task::*;
pub use waits::*;

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskFailure {
	pub code: String,
	pub message: String,
}
type Door<T> = std::result::Result<T, TaskFailure>;
fn fail(code: &str) -> TaskFailure {
	TaskFailure { code: code.into(), message: code.into() }
}
/// Converts domain refusals into discriminated records, never thrown N-API errors.
pub struct DoorValue<T>(Door<T>);
impl<T: ToNapiValue> ToNapiValue for DoorValue<T> {
	unsafe fn to_napi_value(
		env: napi::sys::napi_env,
		value: Self,
	) -> napi::Result<napi::sys::napi_value> {
		let env = Env::from_raw(env);
		let mut object = Object::new(&env)?;
		match value.0 {
			Ok(value) => {
				object.set_named_property("ok", true)?;
				object.set_named_property("value", value)?;
			},
			Err(error) => {
				object.set_named_property("ok", false)?;
				object.set_named_property("error", error)?;
			},
		}
		unsafe { ToNapiValue::to_napi_value(env.raw(), object) }
	}
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct Cap {
	environment: u64,
	owner: usize,
	generation: u64,
	task: Option<usize>,
	attempt: u64,
}
impl Cap {
	fn owner_id(&self) -> String {
		format!("owner-{}-{}", self.environment, self.owner)
	}
	fn reference(&self) -> NativeTaskRef {
		NativeTaskRef {
			owner_id: self.owner_id(),
			task_id: format!("task-{}-{}-{}", self.environment, self.owner, self.task.unwrap()),
			attempt_id: format!(
				"attempt-{}-{}-{}-{}",
				self.environment,
				self.owner,
				self.task.unwrap(),
				self.attempt
			),
			generation: self.generation.to_string(),
		}
	}
}
#[napi]
#[derive(Clone, Debug)]
pub struct HostSession {
	environment: u64,
	scope: OwnerScope,
}
#[napi]
#[derive(Clone, Debug)]
pub struct OwnerLease {
	cap: Cap,
}
#[napi]
#[derive(Clone, Debug)]
pub struct TaskLease {
	cap: Cap,
}
#[napi]
#[derive(Clone, Debug)]
pub struct RunnerLease {
	cap: Cap,
}
#[napi]
#[derive(Clone, Debug)]
pub struct WaitLease {
	cap: Cap,
	index: u64,
	record: Arc<Mutex<Wait>>,
}
#[napi]
#[derive(Clone, Debug)]
pub struct SubscriptionLease {
	cap: Cap,
	index: u64,
}
#[napi]
impl WaitLease {
	#[napi(getter)]
	pub fn wait_id(&self) -> String {
		self.id()
	}
}
/// How [`TaskSupervisor::watch_owner_tasks`] watches an owner.
#[napi(object, object_to_js = false)]
#[derive(Clone, Copy, Debug, Default)]
pub struct WatchOwnerTasksOptions {
	/// Watch without holding back eviction and without wake callbacks: the host drains the watcher only when it
	/// reads it, as an on-demand index of the owner's records does. Default `false`.
	pub read_only: Option<bool>,
}
#[napi(object, object_from_js = false)]
pub struct NativeTaskSubscription {
	pub lease: SubscriptionLease,
	pub snapshot: OwnerSnapshot,
	pub cursor: Cursor,
}

#[derive(Default)]
struct State {
	closing: bool,
	owners: Vec<Owner>,
	waits: BTreeMap<u64, std::sync::Weak<Mutex<Wait>>>,
	next_wait: u64,
	sequence: u64,
	/// Recent events of every owner: sequence, accounted size, owner index and event.
	journal: VecDeque<(u64, usize, usize, NativeEvent)>,
	journal_bytes: usize,
	/// Journal entries drains examined, for tests of what a drain costs.
	#[cfg(test)]
	journal_reads: std::sync::atomic::AtomicUsize,
	/// The closed owner trimmed last: the only closed owner that keeps finished tasks (#7111).
	last_trimmed: Option<usize>,
	subscriptions: BTreeMap<u64, Subscription>,
	next_subscription: u64,
	/// Distinguishes this environment from every earlier process. Owner and task numbers
	/// restart in each process, but completion ids are persisted in session history that
	/// outlives it, so they must not repeat an earlier process's ids.
	incarnation: String,
}
/// A random token unique to one native environment; time and process id if randomness fails.
fn environment_incarnation() -> String {
	let mut random = [0u8; 16];
	if getrandom::fill(&mut random).is_err() {
		let nanos = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_or(0, |elapsed| elapsed.as_nanos());
		random = (nanos ^ (u128::from(std::process::id()) << 96)).to_be_bytes();
	}
	format!("{:032x}", u128::from_be_bytes(random))
}
struct Actor {
	id: u64,
	state: Mutex<State>,
	changed: napi::tokio::sync::Notify,
	subscription_tasks: Mutex<Vec<napi::tokio::task::JoinHandle<()>>>,
}
impl Actor {
	fn new() -> Arc<Self> {
		static NEXT: AtomicU64 = AtomicU64::new(1);
		Arc::new(Self {
			id: NEXT.fetch_add(1, Ordering::Relaxed),
			state: Mutex::new(State { incarnation: environment_incarnation(), ..State::default() }),
			changed: napi::tokio::sync::Notify::new(),
			subscription_tasks: Mutex::new(Vec::new()),
		})
	}
}
thread_local! {static ENVIRONMENTS:RefCell<BTreeMap<usize,Arc<Actor>>>=const {RefCell::new(BTreeMap::new())};}
fn environment_actor(env: &Env) -> napi::Result<Arc<Actor>> {
	let key = env.raw() as usize;
	ENVIRONMENTS.with(|environments| {
		if let Some(actor) = environments.borrow().get(&key) {
			return Ok(actor.clone());
		}
		let actor = Actor::new();
		let cleanup = actor.clone();
		env.add_env_cleanup_hook(key, move |key| {
			cleanup.shutdown();
			ENVIRONMENTS.with(|environments| {
				environments.borrow_mut().remove(&key);
			});
		})?;
		environments.borrow_mut().insert(key, actor.clone());
		Ok(actor)
	})
}
type EventCallback = ThreadsafeFunction<
	Option<NativeEvent>,
	Unknown<'static>,
	Option<NativeEvent>,
	Status,
	false,
	true,
	1,
>;
/// A single serialized native actor is shared by all instances in this environment.
#[napi(js_name = "TaskSupervisor")]
pub struct NapiTaskSupervisor {
	actor: Arc<Actor>,
}
impl NapiTaskSupervisor {
	fn check(&self, env: &Env, code: &str) -> Door<()> {
		ENVIRONMENTS.with(|e| {
			if e.borrow().get(&(env.raw() as usize)).is_some_and(|a| Arc::ptr_eq(a, &self.actor)) {
				Ok(())
			} else {
				Err(fail(code))
			}
		})
	}
	/// Opens a watcher; `wake_without_event` also wakes it, with `None`, for an event the journal already dropped.
	fn watch(
		&self,
		env: &Env,
		owner: &OwnerLease,
		callback: EventCallback,
		cursor: Option<Cursor>,
		options: Option<WatchOwnerTasksOptions>,
		wake_without_event: bool,
	) -> Door<NativeTaskSubscription> {
		self.check(env, "EnvironmentClosing")?;
		let read_only = options.and_then(|options| options.read_only) == Some(true);
		let (lease, snapshot) = self.actor.watch_with(owner, cursor, !read_only)?;
		// Nothing drains a read-only watcher on a wake: waking it would repeat the same event every poll (#7111).
		if !read_only {
			spawn_subscription(&self.actor, lease.clone(), callback, wake_without_event);
		}
		Ok(NativeTaskSubscription { lease, cursor: snapshot.cursor.clone(), snapshot })
	}
}
#[napi]
impl NapiTaskSupervisor {
	#[napi(constructor)]
	pub fn new(env: Env) -> napi::Result<Self> {
		Ok(Self { actor: environment_actor(&env)? })
	}
	/// Trusted-host seam only. Host authorization must run before admission.
	#[napi]
	pub fn bind_host_session(&self, env: Env, scope: OwnerScope) -> napi::Result<HostSession> {
		self.check(&env, "ScopeMismatch").map_err(|e| napi::Error::from_reason(e.message))?;
		Ok(self.actor.bind(scope))
	}
	#[napi(ts_return_type = "{ok:true,value:OwnerLease}|{ok:false,error:TaskFailure}")]
	pub fn open_task_owner(
		&self,
		env: Env,
		host: &HostSession,
		scope: OwnerScope,
	) -> DoorValue<OwnerLease> {
		DoorValue(self.check(&env, "ScopeMismatch").and_then(|()| self.actor.open(host, scope)))
	}
	#[napi(ts_return_type = "{ok:true,value:TaskLease}|{ok:false,error:TaskFailure}")]
	pub fn start_agent_task(
		&self,
		env: Env,
		owner: &OwnerLease,
		intent: AgentIntent,
		#[napi(ts_arg_type = "string")] operation: JsString,
	) -> DoorValue<TaskLease> {
		DoorValue(
			self.check(&env, "OwnerClosing").and_then(|()| self.actor.start(owner, intent, operation)),
		)
	}
	/// Admits one owned command; waiting for this setup never imposes an execution deadline.
	#[napi(ts_return_type = "Promise<{ok:true,value:TaskLease}|{ok:false,error:TaskFailure}>")]
	pub fn start_command_task<'env>(
		&self,
		env: &'env Env,
		owner: &OwnerLease,
		intent: CommandIntent,
		#[napi(ts_arg_type = "string")] operation: JsString,
		options: Option<CommandResourceOptions>,
	) -> napi::Result<PromiseRaw<'env, DoorValue<TaskLease>>> {
		let check = self.check(env, "OwnerClosing");
		let actor = self.actor.clone();
		let owner = owner.clone();
		env.spawn_future(async move {
			let result = napi::tokio::task::spawn_blocking(move || {
				check.and_then(|()| {
					actor.start_command_configured(
						&owner,
						intent,
						operation,
						options.unwrap_or_default(),
					)
				})
			})
			.await
			.map_err(|error| napi::Error::from_reason(error.to_string()))?;
			Ok(DoorValue(result))
		})
	}
	/// Starts a command admitted with `deferStart`; see `CommandResourceOptions.deferStart`.
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn release_command_task(&self, env: Env, task: &TaskLease) -> DoorValue<()> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.release_command(task)))
	}
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn resize_task_terminal(
		&self,
		env: Env,
		task: &TaskLease,
		columns: u16,
		rows: u16,
	) -> DoorValue<()> {
		DoorValue(
			self
				.check(&env, "UnknownTask")
				.and_then(|()| self.actor.resize_command(task, columns, rows)),
		)
	}
	#[napi(ts_return_type = "{ok:true,value:StdinLease}|{ok:false,error:TaskFailure}")]
	pub fn task_stdin(&self, env: Env, task: &TaskLease) -> DoorValue<StdinLease> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.stdin_lease(task)))
	}
	#[napi(ts_return_type = "Promise<{ok:true,value:InputReceipt}|{ok:false,error:TaskFailure}>")]
	pub fn write_task_input<'env>(
		&self,
		env: &'env Env,
		input: &StdinLease,
		#[napi(ts_arg_type = "string")] operation: JsString,
		data: InputData,
	) -> napi::Result<PromiseRaw<'env, DoorValue<InputReceipt>>> {
		let check = self.check(env, "TaskTerminal");
		let actor = self.actor.clone();
		let input = input.clone();
		env.spawn_future(async move {
			let result = napi::tokio::task::spawn_blocking(move || {
				check.and_then(|()| actor.input(&input, operation, data))
			})
			.await
			.map_err(|error| napi::Error::from_reason(error.to_string()))?;
			Ok(DoorValue(result))
		})
	}
	#[napi(ts_return_type = "Promise<{ok:true,value:OutputPage}|{ok:false,error:TaskFailure}>")]
	pub fn read_task_output<'env>(
		&self,
		env: &'env Env,
		task: &TaskLease,
		range: OutputRange,
	) -> napi::Result<PromiseRaw<'env, DoorValue<OutputPage>>> {
		let check = self.check(env, "UnknownTask");
		let actor = self.actor.clone();
		let task = task.clone();
		env.spawn_future(async move {
			let result = napi::tokio::task::spawn_blocking(move || {
				check.and_then(|()| actor.output_page(&task, range))
			})
			.await
			.map_err(|error| napi::Error::from_reason(error.to_string()))?;
			Ok(DoorValue(result))
		})
	}
	/// Claim once after host dispatch setup; operation replay never grants a second runner.
	#[napi(ts_return_type = "{ok:true,value:RunnerLease}|{ok:false,error:TaskFailure}")]
	pub fn claim_task_runner(&self, env: Env, task: &TaskLease) -> DoorValue<RunnerLease> {
		DoorValue(self.check(&env, "RunnerUnavailable").and_then(|()| self.actor.claim(task)))
	}
	/// Claim responsibility for cleanup at admission without marking a queued task as started.
	#[napi(ts_return_type = "{ok:true,value:RunnerLease}|{ok:false,error:TaskFailure}")]
	pub fn reserve_task_runner(&self, env: Env, task: &TaskLease) -> DoorValue<RunnerLease> {
		DoorValue(
			self
				.check(&env, "RunnerUnavailable")
				.and_then(|()| self.actor.claim_or_reserve(task, true)),
		)
	}
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn dispatch_reserved_runner(&self, env: Env, runner: &RunnerLease) -> DoorValue<()> {
		DoorValue(
			self.check(&env, "RunnerUnavailable").and_then(|()| self.actor.dispatch_reserved(runner)),
		)
	}
	/// Reserve the notice identity without publishing settlement. The cursor identifies this observation,
	/// not a terminal event: watchers and waits receive the final cursor only after cleanup.
	#[napi(ts_return_type = "{ok:true,value:SettlementReceipt}|{ok:false,error:TaskFailure}")]
	pub fn mark_runner_finishing(
		&self,
		env: Env,
		runner: &RunnerLease,
		result: TaskResult,
	) -> DoorValue<SettlementReceipt> {
		DoorValue(
			self
				.check(&env, "StaleAttempt")
				.and_then(|()| self.actor.runner_finishing(runner, result)),
		)
	}
	/// The runner released its owned resources; only the batch's directory work still delays publication.
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn handoff_runner_directory(&self, env: Env, runner: &RunnerLease) -> DoorValue<()> {
		DoorValue(
			self.check(&env, "StaleAttempt").and_then(|()| self.actor.handoff_directory(runner)),
		)
	}
	#[napi(ts_return_type = "{ok:true,value:NativeTaskRef}|{ok:false,error:TaskFailure}")]
	pub fn task_reference(&self, env: Env, task: &TaskLease) -> DoorValue<NativeTaskRef> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.task_ref(task)))
	}
	/// Read-only identity of a Unix command's process group. It grants no signal authority.
	#[napi(ts_return_type = "{ok:true,value:number|null}|{ok:false,error:TaskFailure}")]
	pub fn task_process_group(&self, env: Env, task: &TaskLease) -> DoorValue<Option<i32>> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.process_group(task)))
	}
	/// Identity of a Unix background command's own private output spool file (initializing the spool if unspilled).
	#[napi(ts_return_type = "{ok:true,value:SpoolProvenance|null}|{ok:false,error:TaskFailure}")]
	pub fn task_spool_provenance(
		&self,
		env: Env,
		task: &TaskLease,
	) -> DoorValue<Option<SpoolProvenance>> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.spool_provenance(task)))
	}
	/// Read the retained terminal receipt without registering an observation or replaying execution.
	#[napi(ts_return_type = "{ok:true,value:SettlementReceipt}|{ok:false,error:TaskFailure}")]
	pub fn task_settlement(&self, env: Env, task: &TaskLease) -> DoorValue<SettlementReceipt> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.task_settlement(task)))
	}
	/// Keeps a task's record past the finished-task retention until released, while an open owner's host still
	/// reads it, for example to build its completion notice. A closing owner's holds no longer count, and an owner
	/// with 1024 finished tasks evicts its oldest even while held.
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn retain_task_record(&self, env: Env, task: &TaskLease) -> DoorValue<()> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.retain_record(task)))
	}
	/// Ends a retainTaskRecord hold. Releasing a task the owner already evicted is a no-op.
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn release_task_record(&self, env: Env, task: &TaskLease) -> DoorValue<()> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.release_record(task)))
	}
	#[napi(ts_return_type = "{ok:true,value:TaskLease}|{ok:false,error:TaskFailure}")]
	pub fn lookup_task(
		&self,
		env: Env,
		owner: &OwnerLease,
		#[napi(ts_arg_type = "string")] task_id: JsString,
	) -> DoorValue<TaskLease> {
		DoorValue((|| {
			self.check(&env, "ScopeMismatch")?;
			let s = self.actor.state.lock().unwrap();
			let oi = s.owner(self.actor.id, &owner.cap, "ScopeMismatch")?;
			s.lookup(oi, &task_id)
		})())
	}
	/// Registers the observation before returning. Await observeTaskWait separately.
	/// Accepts the host-resolved numeric budget without u32 narrowing; omission arms no timer.
	#[napi(ts_return_type = "{ok:true,value:WaitLease}|{ok:false,error:TaskFailure}")]
	pub fn wait_for_task(
		&self,
		env: Env,
		task: &TaskLease,
		budget_ms: Option<f64>,
		designation: Option<&HostSession>,
	) -> DoorValue<WaitLease> {
		DoorValue(
			self
				.check(&env, "ScopeMismatch")
				.and_then(|()| self.actor.wait(task, designation, false))
				.inspect(|wait| self.actor.arm_timer(wait.clone(), budget_ms)),
		)
	}
	#[napi(ts_return_type = "{ok:true,value:WaitLease}|{ok:false,error:TaskFailure}")]
	pub fn foreground_task(
		&self,
		env: Env,
		task: &TaskLease,
		host: &HostSession,
		budget_ms: Option<f64>,
	) -> DoorValue<WaitLease> {
		DoorValue(
			self
				.check(&env, "UnknownTask")
				.and_then(|()| self.actor.wait(task, Some(host), true))
				.inspect(|wait| self.actor.arm_timer(wait.clone(), budget_ms)),
		)
	}
	#[napi(ts_return_type = "Promise<{ok:true,value:WaitOutcome}|{ok:false,error:TaskFailure}>")]
	pub fn observe_task_wait<'env>(
		&self,
		env: &'env Env,
		wait: &WaitLease,
	) -> napi::Result<PromiseRaw<'env, DoorValue<WaitOutcome>>> {
		let check = self.check(env, "StaleGeneration");
		let actor = self.actor.clone();
		let wait = wait.clone();
		env.spawn_future(async move {
			Ok(DoorValue(match check {
				Ok(()) => actor.observe(wait).await,
				Err(e) => Err(e),
			}))
		})
	}
	#[napi(ts_return_type = "{ok:true,value:WaitOutcome}|{ok:false,error:TaskFailure}")]
	pub fn yield_task_wait(
		&self,
		env: Env,
		wait: &WaitLease,
		reason: YieldReason,
	) -> DoorValue<WaitOutcome> {
		DoorValue(
			self.check(&env, "StaleGeneration").and_then(|()| self.actor.yield_wait(wait, reason)),
		)
	}
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn dispose_task_wait(&self, env: Env, wait: &WaitLease) -> DoorValue<()> {
		DoorValue(self.check(&env, "StaleGeneration").and_then(|()| self.actor.dispose_wait(wait)))
	}
	#[napi(ts_return_type = "{ok:true,value:CancelReceipt}|{ok:false,error:TaskFailure}")]
	pub fn cancel_task(
		&self,
		env: Env,
		task: &TaskLease,
		cause: CancelCause,
	) -> DoorValue<CancelReceipt> {
		DoorValue(self.check(&env, "UnknownTask").and_then(|()| self.actor.cancel(task, cause)))
	}
	/// Trims a closed owner's finished records to the 256-task retention once its host has drained every settlement
	/// the close made, without waiting for its other watchers. Until then a closed owner keeps every settlement its
	/// watchers have not processed. The closed owner trimmed before it then keeps none, nor their output files, so
	/// closed owners keep 256 finished tasks at most between them. An owner that is not closed is left alone.
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn trim_closed_task_owner(&self, env: Env, owner: &OwnerLease) -> DoorValue<()> {
		DoorValue(self.check(&env, "EnvironmentClosing").and_then(|()| self.actor.trim_closed(owner)))
	}
	/// Seals synchronously, then awaits independent runner cleanup acknowledgements.
	#[napi(
		ts_return_type = "Promise<{ok:true,value:OwnerCloseReceipt}|{ok:false,error:TaskFailure}>"
	)]
	pub fn close_task_owner<'env>(
		&self,
		env: &'env Env,
		owner: &OwnerLease,
		_cause: OwnerCloseCause,
	) -> napi::Result<PromiseRaw<'env, DoorValue<OwnerCloseReceipt>>> {
		let begin =
			self.check(env, "EnvironmentClosing").and_then(|()| self.actor.begin_close(owner));
		let actor = self.actor.clone();
		let owner = owner.clone();
		env.spawn_future(async move {
			let result = async {
				begin?;
				loop {
					let notified = actor.changed.notified();
					napi::tokio::pin!(notified);
					notified.as_mut().enable();
					if let Some(receipt) = actor.close_receipt(&owner)? {
						return Ok(receipt);
					}
					notified.await;
				}
			}
			.await;
			Ok(DoorValue(result))
		})
	}
	/// Retains the latest 256 accepted activity IDs with SHA-256 hashes and receipts per task.
	/// Identical replay is duplicate; conflicts emit no events and neither refreshes retention.
	/// Evicted IDs are fresh reports subject to terminal/owner guards. Terminal receipts never expire
	/// while the task record exists; this is not a total task-history byte cap or persistence layer.
	#[napi(ts_return_type = "{ok:true,value:ReportReceipt}|{ok:false,error:TaskFailure}")]
	pub fn report_task_activity(
		&self,
		env: Env,
		runner: &RunnerLease,
		report: ActivityReport,
	) -> DoorValue<ReportReceipt> {
		DoorValue(self.check(&env, "StaleAttempt").and_then(|()| self.actor.activity(runner, report)))
	}
	#[napi(ts_return_type = "{ok:true,value:SettlementReceipt}|{ok:false,error:TaskFailure}")]
	pub fn report_task_outcome(
		&self,
		env: Env,
		runner: &RunnerLease,
		report: OutcomeReport,
	) -> DoorValue<SettlementReceipt> {
		DoorValue(self.check(&env, "StaleAttempt").and_then(|()| self.actor.outcome(runner, report)))
	}
	/// Private trusted-runner support, not a model/facade domain door.
	/// Allocates an unused terminal report ID atomically within the bounded activity window.
	/// Caller report IDs are never reserved or rewritten. Replay retains the terminal receipt;
	/// conflicting results and cancellation still use the report_task_outcome acceptance rules.
	#[napi(ts_return_type = "{ok:true,value:SettlementReceipt}|{ok:false,error:TaskFailure}")]
	pub fn report_runner_outcome(
		&self,
		env: Env,
		runner: &RunnerLease,
		result: TaskResult,
	) -> DoorValue<SettlementReceipt> {
		DoorValue(
			self.check(&env, "StaleAttempt").and_then(|()| self.actor.runner_outcome(runner, result)),
		)
	}
	/// Private trusted-runner support, not a model/facade domain door. Outcome is not cleanup.
	#[napi(ts_return_type = "{ok:true,value:Cleanup}|{ok:false,error:TaskFailure}")]
	pub fn acknowledge_task_cleanup(
		&self,
		env: Env,
		runner: &RunnerLease,
		cleanup: Cleanup,
	) -> DoorValue<Cleanup> {
		DoorValue(
			self
				.check(&env, "StaleAttempt")
				.and_then(|()| self.actor.acknowledge_cleanup(runner, cleanup)),
		)
	}
	/// The callback wakes a drain, with the owner's latest event as a hint. The host must also keep one bounded
	/// reconciliation poll until disposal: an event the bounded journal already dropped has no wake payload, so it wakes
	/// no watcher of this kind. `watchOwnerTaskChanges` wakes for those too.
	/// A finished task is evicted only after every watcher processed it, except one opened with
	/// `{ readOnly: true }`: such a watcher, drained only when its host reads it, never keeps finished tasks past the
	/// retention and never calls `callback`. Past 1,024 finished tasks a watcher whose callback returned 100 wakes in a
	/// row without draining it no longer counts either. A host of this kind that stops its reconciliation poll gets no
	/// wake for events the journal dropped, so its watcher never counts as stopped and can keep every finished task.
	#[napi(ts_return_type = "{ok:true,value:NativeTaskSubscription}|{ok:false,error:TaskFailure}")]
	pub fn watch_owner_tasks(
		&self,
		env: Env,
		owner: &OwnerLease,
		#[napi(ts_arg_type = "(event: NativeEvent) => void")] callback: EventCallback,
		cursor: Option<Cursor>,
		options: Option<WatchOwnerTasksOptions>,
	) -> DoorValue<NativeTaskSubscription> {
		DoorValue(self.watch(&env, owner, callback, cursor, options, false))
	}
	/// Watches an owner as `watchOwnerTasks` does, except that the callback wakes a drain whenever `ownerTasksChanged`
	/// would answer `true`, also for an event of the owner that the bounded journal already dropped: the callback then
	/// gets `null` instead of the event, and the drain resets. The host needs no reconciliation poll; it may keep a slow
	/// safety check with `ownerTasksChanged` until disposal (#7133).
	#[napi(ts_return_type = "{ok:true,value:NativeTaskSubscription}|{ok:false,error:TaskFailure}")]
	pub fn watch_owner_task_changes(
		&self,
		env: Env,
		owner: &OwnerLease,
		#[napi(ts_arg_type = "(event: NativeEvent | null) => void")] callback: EventCallback,
		cursor: Option<Cursor>,
		options: Option<WatchOwnerTasksOptions>,
	) -> DoorValue<NativeTaskSubscription> {
		DoorValue(self.watch(&env, owner, callback, cursor, options, true))
	}
	/// Whether `lease` should drain now: its owner has an event after its cursor, it fell behind the journal, its last
	/// wake failed, or the drain's acknowledgement of its last delivery would let a finished task go. Reads no event, so
	/// a host may ask it often (#7133).
	#[napi(ts_return_type = "{ok:true,value:boolean}|{ok:false,error:TaskFailure}")]
	pub fn owner_tasks_changed(&self, env: Env, lease: &SubscriptionLease) -> DoorValue<bool> {
		DoorValue(self.check(&env, "StaleGeneration").and_then(|()| self.actor.changed(lease)))
	}
	/// Makes the next drain of `lease` a reset, with the owner's snapshot instead of events, as after a wake whose
	/// callback threw. For a host that could not apply a drain it ran itself, such as one from a timer: the events of
	/// that drain are then not lost (#7133). Refuses what `drainOwnerTasks` refuses.
	#[napi(ts_return_type = "{ok:true,value:undefined}|{ok:false,error:TaskFailure}")]
	pub fn mark_subscription_failed(&self, env: Env, lease: &SubscriptionLease) -> DoorValue<()> {
		DoorValue(self.check(&env, "StaleGeneration").and_then(|()| self.actor.mark_failed(lease)))
	}
	#[napi(ts_return_type = "{ok:true,value:SubscriptionDrain}|{ok:false,error:TaskFailure}")]
	pub fn drain_owner_tasks(
		&self,
		env: Env,
		lease: &SubscriptionLease,
	) -> DoorValue<SubscriptionDrain> {
		DoorValue(self.check(&env, "StaleGeneration").and_then(|()| self.actor.drain(lease)))
	}
	#[napi]
	pub fn dispose_subscription(&self, env: Env, lease: &SubscriptionLease) {
		if self.check(&env, "StaleGeneration").is_ok() {
			self.actor.dispose_subscription(lease);
		}
	}
}
fn spawn_subscription(
	actor: &Arc<Actor>,
	lease: SubscriptionLease,
	callback: EventCallback,
	wake_without_event: bool,
) {
	let weak = Arc::downgrade(actor);
	let pending = Arc::new(AtomicBool::new(false));
	let task = napi::bindgen_prelude::spawn(async move {
		loop {
			napi::tokio::time::sleep(Duration::from_millis(10)).await;
			let Some(actor) = weak.upgrade() else {
				return;
			};
			let event = {
				let s = actor.state.lock().unwrap();
				let Some(sub) = s.subscriptions.get(&lease.index) else {
					return;
				};
				if s.closing {
					return;
				}
				// Only this owner's events wake its watcher: other owners' activity leaves it asleep (#7111). The owner's
				// latest sequence says so without reading the journal. An event the journal already dropped wakes only a
				// watcher of task changes, with no hint: its drain then resets. A closed owner's watcher keeps waking for the
				// evictions its host's trim makes, until the host disposes it (#7133).
				if !s.has_news(sub) {
					None
				} else {
					match s.latest_event(lease.cap.owner) {
						Some(event) => Some(Some(event.clone())),
						None if wake_without_event => Some(None),
						None => None,
					}
				}
			};
			let Some(event) = event else {
				continue;
			};
			if pending.swap(true, Ordering::AcqRel) {
				continue;
			}
			let completed = pending.clone();
			let recovery = Arc::downgrade(&actor);
			let sub = lease.clone();
			let status = callback.call_with_return_value(
				event,
				ThreadsafeFunctionCallMode::NonBlocking,
				move |result, _env| {
					if let Some(actor) = recovery.upgrade() {
						if result.is_err() {
							actor.subscription_failed(&sub);
						}
						actor.wake_returned(&sub);
					}
					completed.store(false, Ordering::Release);
					Ok(())
				},
			);
			if !subscription_call_status(&actor, &lease, &pending, status) {
				return;
			}
		}
	});
	let mut tasks = actor.subscription_tasks.lock().unwrap();
	// Finished tasks have already dropped their TSFN; do not retain historical watches.
	tasks.retain(|task| !task.is_finished());
	tasks.push(task);
}

// Return whether the bounded wake loop may continue; JS is never invoked under the actor lock.
fn subscription_call_status(
	actor: &Actor,
	lease: &SubscriptionLease,
	pending: &AtomicBool,
	status: Status,
) -> bool {
	match status {
		Status::Ok => true,
		Status::Closing => {
			actor.dispose_subscription(lease);
			false
		},
		_ => {
			pending.store(false, Ordering::Release);
			actor.subscription_failed(lease);
			true
		},
	}
}
