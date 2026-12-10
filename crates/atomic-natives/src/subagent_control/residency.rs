use std::{
	collections::BTreeMap,
	sync::{Arc, Mutex, MutexGuard},
};

use super::{ChildPath, DEFAULT_RESIDENT_RUNTIMES};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResidencyError {
	UnknownChild,
	NotUnloadable,
	AlreadyProtected,
}

impl std::fmt::Display for ResidencyError {
	fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		formatter.write_str(match self {
			Self::UnknownChild => "child is not registered with residency",
			Self::NotUnloadable => "child is not terminal, idle, and delivered",
			Self::AlreadyProtected => "child already has a protected residency slot",
		})
	}
}

#[derive(Clone)]
struct ResidencyEntry {
	loaded: bool,
	terminal: bool,
	active_turn: bool,
	pending_delivery: bool,
	last_used: u64,
	protected: bool,
}

impl ResidencyEntry {
	fn unloadable(&self) -> bool {
		self.loaded && self.terminal && !self.active_turn && !self.pending_delivery
	}
}

#[derive(Default)]
struct ResidencyInner {
	entries: BTreeMap<ChildPath, ResidencyEntry>,
	clock: u64,
}

impl ResidencyInner {
	fn tick(&mut self) -> u64 {
		self.clock = self.clock.saturating_add(1);
		self.clock
	}

	fn unload_least_recently_used(&mut self, keep: Option<&ChildPath>) -> Option<ChildPath> {
		let candidate = self
			.entries
			.iter()
			.filter(|(path, entry)| entry.unloadable() && !entry.protected && Some(*path) != keep)
			.min_by_key(|(_, entry)| entry.last_used)
			.map(|(path, _)| path.clone())?;
		if let Some(entry) = self.entries.get_mut(&candidate) {
			entry.loaded = false;
		}
		Some(candidate)
	}

	fn shrink_to(&mut self, capacity: usize, keep: Option<&ChildPath>) {
		let mut loaded = loaded_count(self);
		while loaded > capacity && self.unload_least_recently_used(keep).is_some() {
			loaded -= 1;
		}
	}
}

/// LRU residency for loaded child runtimes. A load never waits: past
/// `capacity`, idle runtimes unload least recently used first, and busy ones
/// stay loaded until they become idle.
#[derive(Clone)]
pub struct Residency {
	inner: Arc<Mutex<ResidencyInner>>,
	capacity: usize,
}

impl Default for Residency {
	fn default() -> Self {
		Self::new(DEFAULT_RESIDENT_RUNTIMES)
	}
}

impl Residency {
	pub fn new(capacity: usize) -> Self {
		Self { inner: Arc::new(Mutex::new(ResidencyInner::default())), capacity }
	}

	pub fn capacity(&self) -> usize {
		self.capacity
	}

	fn lock(&self) -> Result<MutexGuard<'_, ResidencyInner>, ResidencyError> {
		self.inner.lock().map_err(|_| ResidencyError::UnknownChild)
	}

	fn update(
		&self,
		path: &ChildPath,
		change: impl FnOnce(&mut ResidencyEntry),
	) -> Result<(), ResidencyError> {
		let mut inner = self.lock()?;
		change(inner.entries.get_mut(path).ok_or(ResidencyError::UnknownChild)?);
		inner.shrink_to(self.capacity, None);
		Ok(())
	}

	pub fn register(&self, path: ChildPath, loaded: bool) -> Result<(), ResidencyError> {
		let mut inner = self.lock()?;
		if inner.entries.contains_key(&path) {
			return Ok(());
		}
		let last_used = inner.tick();
		inner.entries.insert(
			path,
			ResidencyEntry {
				loaded,
				terminal: false,
				active_turn: false,
				pending_delivery: false,
				last_used,
				protected: false,
			},
		);
		inner.shrink_to(self.capacity, None);
		Ok(())
	}

	pub fn contains(&self, path: &ChildPath) -> bool {
		self.inner.lock().map(|inner| inner.entries.contains_key(path)).unwrap_or(false)
	}

	pub fn is_loaded(&self, path: &ChildPath) -> Result<bool, ResidencyError> {
		self.lock()?.entries.get(path).map(|entry| entry.loaded).ok_or(ResidencyError::UnknownChild)
	}

	pub fn loaded_count(&self) -> usize {
		self.inner.lock().map(|inner| loaded_count(&inner)).unwrap_or(0)
	}

	pub fn touch(&self, path: &ChildPath) -> Result<(), ResidencyError> {
		let mut inner = self.lock()?;
		let clock = inner.tick();
		inner.entries.get_mut(path).ok_or(ResidencyError::UnknownChild)?.last_used = clock;
		Ok(())
	}

	pub fn set_terminal(&self, path: &ChildPath, terminal: bool) -> Result<(), ResidencyError> {
		self.update(path, |entry| entry.terminal = terminal)
	}

	pub fn set_active_turn(&self, path: &ChildPath, active: bool) -> Result<(), ResidencyError> {
		self.update(path, |entry| entry.active_turn = active)
	}

	pub fn set_pending_delivery(
		&self,
		path: &ChildPath,
		pending: bool,
	) -> Result<(), ResidencyError> {
		self.update(path, |entry| entry.pending_delivery = pending)
	}

	pub fn is_unloadable(&self, path: &ChildPath) -> Result<bool, ResidencyError> {
		let inner = self.lock()?;
		let entry = inner.entries.get(path).ok_or(ResidencyError::UnknownChild)?;
		Ok(entry.unloadable())
	}

	pub fn unload(&self, path: &ChildPath) -> Result<(), ResidencyError> {
		let mut inner = self.lock()?;
		let entry = inner.entries.get_mut(path).ok_or(ResidencyError::UnknownChild)?;
		if !entry.unloadable() {
			return Err(ResidencyError::NotUnloadable);
		}
		entry.loaded = false;
		entry.protected = false;
		Ok(())
	}

	pub fn evict_lru(&self) -> Option<ChildPath> {
		self.inner.lock().ok()?.unload_least_recently_used(None)
	}

	pub fn protect_for_load(
		&self,
		path: &ChildPath,
	) -> Result<ProtectedResidencySlot, ResidencyError> {
		let mut inner = self.lock()?;
		let entry = inner.entries.get_mut(path).ok_or(ResidencyError::UnknownChild)?;
		if entry.protected {
			return Err(ResidencyError::AlreadyProtected);
		}
		entry.protected = true;
		Ok(ProtectedResidencySlot { residency: self.clone(), path: path.clone() })
	}

	pub fn ensure_child_loaded(&self, path: &ChildPath) -> Result<(), ResidencyError> {
		let mut inner = self.lock()?;
		let clock = inner.tick();
		let entry = inner.entries.get_mut(path).ok_or(ResidencyError::UnknownChild)?;
		entry.last_used = clock;
		if !entry.loaded {
			entry.loaded = true;
			inner.shrink_to(self.capacity, Some(path));
		}
		Ok(())
	}
}

fn loaded_count(inner: &ResidencyInner) -> usize {
	inner.entries.values().filter(|entry| entry.loaded).count()
}

/// Keeps a cold slot out of LRU eviction while its runtime is loaded.
pub struct ProtectedResidencySlot {
	residency: Residency,
	path: ChildPath,
}

impl Drop for ProtectedResidencySlot {
	fn drop(&mut self) {
		if let Ok(mut inner) = self.residency.inner.lock()
			&& let Some(entry) = inner.entries.get_mut(&self.path)
		{
			entry.protected = false;
		}
	}
}
