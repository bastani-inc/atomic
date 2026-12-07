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

/// `AbortSignal.any([signal])` for a real `AbortSignal`: a signal of its own that aborts when `signal` does, whatever
/// `signal`'s handlers do with its `abort` event. `None` for an object that is not an `AbortSignal`, or where the
/// runtime has no `AbortSignal.any`.
fn dependent_signal<'env>(env: &'env Env, signal: Object<'env>) -> Result<Option<Object<'env>>> {
	let Ok(abort_signal) =
		env.get_global()?.get_named_property::<Function<(), Unknown>>("AbortSignal")
	else {
		return Ok(None);
	};
	if !signal.instanceof(abort_signal)? {
		return Ok(None);
	}
	let constructor = abort_signal.coerce_to_object()?;
	let Ok(any) = constructor.get_named_property::<Function<FnArgs<(Array,)>, Object>>("any") else {
		return Ok(None);
	};
	any.apply(constructor, (Array::from_vec(env, vec![signal])?,).into()).map(Some)
}

/// Clears a JavaScript exception a failed call into a caller's signal left pending, so it does not surface later as an
/// error of a call that had nothing to do with it.
fn clear_pending_exception(env: &Env) {
	let mut pending = false;
	// SAFETY: `env` is the live environment of the JavaScript thread this runs on.
	unsafe {
		if napi::sys::napi_is_exception_pending(env.raw(), &mut pending) == napi::sys::Status::napi_ok
			&& pending
		{
			let mut exception = std::ptr::null_mut();
			napi::sys::napi_get_and_clear_last_exception(env.raw(), &mut exception);
		}
	}
}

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
			let env = Env::from_raw(signal.value().env);
			// A signal that is not an object, or that cannot be listened to, is ignored, as before; what it threw does not
			// reach the caller.
			if token.listen(&env, &signal).is_err() {
				clear_pending_exception(&env);
			}
		}
		token
	}

	/// Follows the caller's signal with a listener of its own, on a signal of the call's own that aborts with the caller's
	/// (`AbortSignal.any([signal])`): napi's `AbortSignal` would assign the caller's `onabort` and replace a handler the
	/// caller set there, and a listener on the caller's signal would miss an abort whose event a handler of the caller's
	/// stops with `stopImmediatePropagation()`. A signal already aborted cancels at once; a signal that is not an
	/// `AbortSignal` but has `addEventListener` is listened to directly. Nothing is kept unless the listener was added.
	fn listen(&self, env: &Env, signal: &Unknown) -> Result<()> {
		if signal.get_type()? != ValueType::Object {
			return Ok(());
		}
		let object = signal.coerce_to_object()?;
		let already: Unknown = object.get_named_property("aborted")?;
		// SAFETY: `already` was just checked to be a boolean.
		if already.get_type()? == ValueType::Boolean && unsafe { already.cast::<bool>() }? {
			self.aborted.store(true, Ordering::SeqCst);
			return Ok(());
		}
		let target = dependent_signal(env, object)?.unwrap_or(object);
		let add_event_listener: AddEventListener = target.get_named_property("addEventListener")?;
		let aborted = Arc::clone(&self.aborted);
		let on_abort = env.create_function_from_closure::<(), (), _>("onAbort", move |_| {
			aborted.store(true, Ordering::SeqCst);
			Ok(())
		})?;
		let listener = on_abort.create_ref()?;
		let mut options = Object::new(env)?;
		options.set_named_property("once", true)?;
		add_event_listener.apply(target, ("abort", on_abort, options).into())?;
		// Rooted only once it listens, so a signal that could not be listened to is not kept alive.
		let signal = target.create_ref()?;
		if let Ok(mut slot) = self.listener.lock() {
			*slot = Some(SignalListener { signal, listener });
		} else {
			signal.unref(env)?;
		}
		Ok(())
	}

	/// Takes this call's listener off the signal it listens to, and lets that signal go. Runs on the JavaScript thread
	/// once the call is over, after its promise has settled: what the signal's `removeEventListener` throws stays here.
	pub fn release(&self, env: &Env) {
		let Some(SignalListener { signal, listener }) =
			self.listener.lock().ok().and_then(|mut slot| slot.take())
		else {
			return;
		};
		let removed = signal.get_value(env).and_then(|object| {
			let remove: RemoveEventListener = object.get_named_property("removeEventListener")?;
			remove.apply(object, ("abort", listener.borrow_back(env)?).into())
		});
		if removed.is_err() {
			clear_pending_exception(env);
		}
		let _ = signal.unref(env);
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

	/// Whether the caller's signal aborted, leaving the deadline out: a result that is ready is not given up for time.
	pub fn abort_requested(&self) -> bool {
		self.aborted.load(Ordering::SeqCst)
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
		// The caller's abort reached the call on this thread before its result did: the call is cancelled, as it is when the
		// work sees the abort itself. Work that ends between two of its checks (a small search ends after its first) would
		// otherwise answer a caller that had already given up on it.
		if self.cancel_token.abort_requested() {
			return Err(Error::from_reason("Operation aborted"));
		}
		Ok(output)
	}

	fn finally(self, env: napi::Env) -> Result<()> {
		self.cancel_token.release(&env);
		Ok(())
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
