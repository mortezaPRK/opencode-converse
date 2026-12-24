//! Shared cancellation fence, also exercised by the model-free speech fixture.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

pub struct Generation {
    epoch: u64,
    token: Arc<AtomicBool>,
}
impl Default for Generation {
    fn default() -> Self {
        Self {
            epoch: 0,
            token: Arc::new(AtomicBool::new(true)),
        }
    }
}
impl Generation {
    pub fn cancel(&mut self, epoch: u64) {
        self.token.store(true, Ordering::Release);
        self.epoch = epoch;
        self.token = Arc::new(AtomicBool::new(true));
    }
    pub fn can_drain(&self, epoch: u64) -> bool {
        self.epoch == epoch
    }
    pub fn token(&mut self, epoch: u64) -> Option<Arc<AtomicBool>> {
        if self.epoch != epoch {
            return None;
        }
        if self.token.load(Ordering::Acquire) {
            self.token = Arc::new(AtomicBool::new(false));
        }
        Some(self.token.clone())
    }
    pub fn allows(&self, epoch: u64, token: &AtomicBool) -> bool {
        self.epoch == epoch && !token.load(Ordering::Acquire)
    }
    #[cfg(feature = "native-audio")]
    pub fn busy(&self) -> bool {
        !self.token.load(Ordering::Acquire)
    }
    #[cfg(feature = "native-audio")]
    pub fn active_token(&self, epoch: u64) -> Option<Arc<AtomicBool>> {
        (self.can_drain(epoch) && self.busy()).then(|| self.token.clone())
    }
    pub fn finish(&self) {
        self.token.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_cannot_be_undone_by_an_old_queued_chunk() {
        let mut fence = Generation::default();
        fence.cancel(1);
        let old = fence.token(1).unwrap();
        fence.cancel(2);
        assert!(fence.token(1).is_none());
        let new = fence.token(2).unwrap();
        assert!(fence.allows(2, &new));
        assert!(!fence.allows(1, &old));
        assert!(!fence.allows(2, &old));
    }
}
