use std::sync::{Arc, Mutex, PoisonError};

use super::AdmissionRefusal;

#[derive(Clone)]
pub struct ExecutionLimiter {
	active: Arc<Mutex<usize>>,
	capacity: Option<usize>,
}

impl Default for ExecutionLimiter {
	fn default() -> Self {
		Self::new()
	}
}

impl ExecutionLimiter {
	pub fn new() -> Self {
		Self { active: Arc::new(Mutex::new(0)), capacity: None }
	}

	pub fn with_capacity(capacity: usize) -> Self {
		Self { active: Arc::new(Mutex::new(0)), capacity: Some(capacity) }
	}

	pub fn capacity(&self) -> Option<usize> {
		self.capacity
	}

	pub fn active(&self) -> usize {
		*self.active.lock().unwrap_or_else(PoisonError::into_inner)
	}

	pub fn try_acquire(&self) -> Result<ExecutionGuard, AdmissionRefusal> {
		let mut active = self.active.lock().unwrap_or_else(PoisonError::into_inner);
		if self.capacity.is_some_and(|capacity| *active >= capacity) {
			return Err(AdmissionRefusal::CapacityExhausted);
		}
		*active += 1;
		Ok(ExecutionGuard { limiter: self.clone(), released: false })
	}

	fn release(&self) {
		let mut active = self.active.lock().unwrap_or_else(PoisonError::into_inner);
		*active = active.saturating_sub(1);
	}
}

/// A turn-scoped execution lease. Dropping it always frees a slot.
pub struct ExecutionGuard {
	limiter: ExecutionLimiter,
	released: bool,
}

impl ExecutionGuard {
	pub fn release(mut self) {
		self.released = true;
		self.limiter.release();
	}
}

impl Drop for ExecutionGuard {
	fn drop(&mut self) {
		if !self.released {
			self.released = true;
			self.limiter.release();
		}
	}
}
