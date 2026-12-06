use std::{
	panic::{AssertUnwindSafe, catch_unwind},
	sync::{
		Arc, Mutex,
		atomic::{AtomicBool, Ordering},
	},
	thread,
	time::{Duration, Instant},
};

use napi::{Error, Result, Task, bindgen_prelude::*};

#[derive(Clone, Default)]
pub struct CancelToken {
	deadline: Option<Instant>,
	aborted: Arc<AtomicBool>,
	listener: Arc<Mutex<Option<SignalListener>>>,
}

/// The listener a call put on its caller's signal, for the call to take off again once it is over: a signal the caller
/// reuses for many calls would otherwise collect one listener per call.
struct SignalListener {
	signal: ObjectRef<false>,
	listener: FunctionRef<(), ()>,
}

/// `EventTarget.addEventListener(type, listener, options)`. `FnArgs` spreads the tuple into its three arguments, where
/// a bare tuple would be passed as one array.
type AddEventListener<'env> =
	Function<'env, FnArgs<(&'static str, Function<'env, (), ()>, Object<'env>)>, Unknown<'env>>;

/// `EventTarget.removeEventListener(type, listener)`.
type RemoveEventListener<'env> =
	Function<'env, FnArgs<(&'static str, Function<'env, (), ()>)>, Unknown<'env>>;

impl From<()> for CancelToken {
	fn from((): ()) -> Self {
		Self::default()
	}
}

impl CancelToken {
	pub fn new(timeout_ms: Option<u32>, signal: Option<Unknown>) -> Self {
		let token = Self {
			deadline: timeout_ms.map(|ms| Instant::now() + Duration::from_millis(u64::from(ms))),
			aborted: Arc::new(AtomicBool::new(false)),
			listener: Arc::default(),
		};
		if let Some(signal) = signal {
			// A signal that is not an object, or has no `addEventListener`, is ignored, as before.
			let _ = token.listen(&signal);
		}
		token
	}

	/// Follows the caller's signal with a listener of its own, next to the caller's: napi's `AbortSignal` would assign
	/// the signal's `onabort` instead, and replace a handler the caller set there. A signal already aborted cancels at
	/// once.
	fn listen(&self, signal: &Unknown) -> Result<()> {
		if signal.get_type()? != ValueType::Object {
			return Ok(());
		}
		let object = signal.coerce_to_object()?;
		if object.get_named_property::<bool>("aborted").unwrap_or(false) {
			self.aborted.store(true, Ordering::SeqCst);
			return Ok(());
		}
		let env = Env::from_raw(signal.value().env);
		let aborted = Arc::clone(&self.aborted);
		let on_abort = env.create_function_from_closure::<(), (), _>("onAbort", move |_| {
			aborted.store(true, Ordering::SeqCst);
			Ok(())
		})?;
		let mut options = Object::new(&env)?;
		options.set_named_property("once", true)?;
		let listener =
			SignalListener { signal: object.create_ref()?, listener: on_abort.create_ref()? };
		let add_event_listener: AddEventListener = object.get_named_property("addEventListener")?;
		add_event_listener.apply(object, ("abort", on_abort, options).into())?;
		if let Ok(mut slot) = self.listener.lock() {
			*slot = Some(listener);
		}
		Ok(())
	}

	/// Takes this call's listener off the caller's signal. Runs on the JavaScript thread once the call is over.
	pub fn release(&self, env: &Env) -> Result<()> {
		let Some(SignalListener { signal, listener }) =
			self.listener.lock().ok().and_then(|mut slot| slot.take())
		else {
			return Ok(());
		};
		let object = signal.get_value(env)?;
		let removed = object
			.get_named_property::<RemoveEventListener>("removeEventListener")
			.and_then(|remove| remove.apply(object, ("abort", listener.borrow_back(env)?).into()));
		signal.unref(env)?;
		removed.map(|_| ())
	}

	pub fn heartbeat(&self) -> Result<()> {
		if self.aborted.load(Ordering::SeqCst) {
			return Err(Error::from_reason("Operation aborted"));
		}
		if self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
			return Err(Error::from_reason("Operation timed out"));
		}
		Ok(())
	}

	pub async fn wait(&self) {
		loop {
			if self.heartbeat().is_err() {
				return;
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
	}

	pub fn aborted(&self) -> bool {
		self.heartbeat().is_err()
	}
}

pub struct Blocking<T>
where
	T: Send + 'static,
{
	cancel_token: CancelToken,
	work: Option<Box<dyn FnOnce(CancelToken) -> Result<T> + Send>>,
}

fn panic_message(payload: Box<dyn std::any::Any + Send>) -> String {
	if let Some(message) = payload.downcast_ref::<&str>() {
		return (*message).to_owned();
	}
	if let Some(message) = payload.downcast_ref::<String>() {
		return message.clone();
	}
	"native worker panicked".to_owned()
}

impl<T> Task for Blocking<T>
where
	T: ToNapiValue + Send + 'static + TypeName,
{
	type JsValue = T;
	type Output = T;

	fn compute(&mut self) -> Result<Self::Output> {
		let work =
			self.work.take().ok_or_else(|| Error::from_reason("Blocking task already consumed"))?;
		match catch_unwind(AssertUnwindSafe(|| work(self.cancel_token.clone()))) {
			Ok(result) => result,
			Err(payload) => {
				Err(Error::from_reason(format!("Native worker panicked: {}", panic_message(payload))))
			},
		}
	}

	fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> Result<Self::JsValue> {
		Ok(output)
	}

	fn finally(self, env: napi::Env) -> Result<()> {
		self.cancel_token.release(&env)
	}
}

pub type Promise<T> = AsyncTask<Blocking<T>>;

pub fn blocking<T, F>(
	_tag: &'static str,
	cancel_token: impl Into<CancelToken>,
	work: F,
) -> AsyncTask<Blocking<T>>
where
	F: FnOnce(CancelToken) -> Result<T> + Send + 'static,
	T: ToNapiValue + TypeName + Send + 'static,
{
	AsyncTask::new(Blocking { cancel_token: cancel_token.into(), work: Some(Box::new(work)) })
}

pub fn sleep_briefly() {
	thread::sleep(Duration::from_millis(1));
}
