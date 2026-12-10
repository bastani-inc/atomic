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

	fn evictable(&self) -> bool {
		self.unloadable() && !self.protected
	}
}

/// Every entry by path, plus two indexes kept in step with it on each change:
/// how many entries are loaded, and the evictable ones by `last_used` (each
/// clock tick goes to one entry, so the keys are unique).
#[derive(Default)]
struct ResidencyInner {
	entries: BTreeMap<ChildPath, ResidencyEntry>,
	clock: u64,
	loaded: usize,
	evictable: BTreeMap<u64, ChildPath>,
}

impl ResidencyInner {
	fn tick(&mut self) -> u64 {
		self.clock = self.clock.saturating_add(1);
		self.clock
	}

	fn change(
		&mut self,
		path: &ChildPath,
		change: impl FnOnce(&mut ResidencyEntry),
	) -> Result<(), ResidencyError> {
		let Self { entries, loaded, evictable, .. } = self;
		let entry = entries.get_mut(path).ok_or(ResidencyError::UnknownChild)?;
		let was_loaded = entry.loaded;
		if entry.evictable() {
			evictable.remove(&entry.last_used);
		}
		change(entry);
		if entry.evictable() {
			evictable.insert(entry.last_used, path.clone());
		}
		match (was_loaded, entry.loaded) {
			(false, true) => *loaded += 1,
			(true, false) => *loaded -= 1,
			_ => {},
		}
		Ok(())
	}

	fn unload_least_recently_used(&mut self, keep: Option<&ChildPath>) -> Option<ChildPath> {
		let candidate = self.evictable.values().find(|path| Some(*path) != keep).cloned()?;
		self.change(&candidate, |entry| entry.loaded = false).ok()?;
		Some(candidate)
	}

	fn shrink_to(&mut self, capacity: usize, keep: Option<&ChildPath>) {
		while self.loaded > capacity && self.unload_least_recently_used(keep).is_some() {}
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
		inner.change(path, change)?;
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
			path.clone(),
			ResidencyEntry {
				loaded: false,
				terminal: false,
				active_turn: false,
				pending_delivery: false,
				last_used,
				protected: false,
			},
		);
		if loaded {
			inner.change(&path, |entry| entry.loaded = true)?;
			inner.shrink_to(self.capacity, None);
		}
		Ok(())
	}

	pub fn contains(&self, path: &ChildPath) -> bool {
		self.inner.lock().map(|inner| inner.entries.contains_key(path)).unwrap_or(false)
	}

	pub fn is_loaded(&self, path: &ChildPath) -> Result<bool, ResidencyError> {
		self.lock()?.entries.get(path).map(|entry| entry.loaded).ok_or(ResidencyError::UnknownChild)
	}

	pub fn loaded_count(&self) -> usize {
		self.inner.lock().map(|inner| inner.loaded).unwrap_or(0)
	}

	pub fn touch(&self, path: &ChildPath) -> Result<(), ResidencyError> {
		let mut inner = self.lock()?;
		let clock = inner.tick();
		inner.change(path, |entry| entry.last_used = clock)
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
		let entry = inner.entries.get(path).ok_or(ResidencyError::UnknownChild)?;
		if !entry.unloadable() {
			return Err(ResidencyError::NotUnloadable);
		}
		inner.change(path, |entry| {
			entry.loaded = false;
			entry.protected = false;
		})
	}

	pub fn evict_lru(&self) -> Option<ChildPath> {
		self.inner.lock().ok()?.unload_least_recently_used(None)
	}

	pub fn protect_for_load(
		&self,
		path: &ChildPath,
	) -> Result<ProtectedResidencySlot, ResidencyError> {
		let mut inner = self.lock()?;
		let entry = inner.entries.get(path).ok_or(ResidencyError::UnknownChild)?;
		if entry.protected {
			return Err(ResidencyError::AlreadyProtected);
		}
		inner.change(path, |entry| entry.protected = true)?;
		Ok(ProtectedResidencySlot { residency: self.clone(), path: path.clone() })
	}

	pub fn ensure_child_loaded(&self, path: &ChildPath) -> Result<(), ResidencyError> {
		let mut inner = self.lock()?;
		let clock = inner.tick();
		inner.change(path, |entry| {
			entry.last_used = clock;
			entry.loaded = true;
		})?;
		inner.shrink_to(self.capacity, Some(path));
		Ok(())
	}

	#[cfg(test)]
	pub(super) fn assert_indexes_match_entries(&self) {
		let inner = self.inner.lock().expect("residency lock");
		let loaded = inner.entries.values().filter(|entry| entry.loaded).count();
		let evictable: BTreeMap<u64, ChildPath> = inner
			.entries
			.iter()
			.filter(|(_, entry)| entry.evictable())
			.map(|(path, entry)| (entry.last_used, path.clone()))
			.collect();
		assert_eq!(inner.loaded, loaded, "loaded count");
		assert_eq!(inner.evictable, evictable, "evictable index");
	}
}

/// Keeps a cold slot out of LRU eviction while its runtime is loaded.
pub struct ProtectedResidencySlot {
	residency: Residency,
	path: ChildPath,
}

impl Drop for ProtectedResidencySlot {
	fn drop(&mut self) {
		if let Ok(mut inner) = self.residency.inner.lock()
			&& inner.change(&self.path, |entry| entry.protected = false).is_ok()
		{
			inner.shrink_to(self.residency.capacity, None);
		}
	}
}
