//! Events: Enigma publishes them, and each screen connection gets the
//! topics that it subscribed to ("fs.*" matches "fs.changed").

use serde::Serialize;
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::broadcast;

#[derive(Debug, Clone, Serialize)]
pub struct EventFrame {
    pub event: String,
    pub seq: u64,
    pub data: Value,
    /// The connections that get this event, or None for every connection that subscribed
    /// to its topic. The screens never see this field.
    #[serde(skip)]
    pub to: Option<Arc<[u64]>>,
}

pub struct Bus {
    tx: broadcast::Sender<EventFrame>,
    seq: AtomicU64,
}

impl Default for Bus {
    fn default() -> Self {
        Self::new()
    }
}

impl Bus {
    pub fn new() -> Self {
        // A slow screen loses old events rather than slowing Enigma down.
        let (tx, _) = broadcast::channel(8192);
        Self { tx, seq: AtomicU64::new(0) }
    }

    pub fn publish(&self, event: &str, data: Value) {
        self.send(event, data, None);
    }

    /// An event for some connections only, for example the output of a terminal for the
    /// screens that show it.
    pub fn publish_to(&self, event: &str, data: Value, conns: &[u64]) {
        if !conns.is_empty() {
            self.send(event, data, Some(conns.into()));
        }
    }

    fn send(&self, event: &str, data: Value, to: Option<Arc<[u64]>>) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        // No receiver is fine: nobody listens yet.
        let _ = self.tx.send(EventFrame { event: event.to_owned(), seq, data, to });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<EventFrame> {
        self.tx.subscribe()
    }
}

/// The subscriptions of one connection. Each has an id and its topics; the
/// connection gets an event when any subscription matches it.
#[derive(Debug, Default, Clone)]
pub struct Topics(Arc<RwLock<Subscriptions>>);

#[derive(Debug, Default)]
struct Subscriptions {
    next: u64,
    list: Vec<(String, Vec<String>)>,
}

/// Subscriptions of one connection, at most (as Rumi).
pub const MAX_SUBSCRIPTIONS: usize = 10;
/// Topics of one subscription, at most (as Rumi).
pub const MAX_TOPICS: usize = 32;

impl Topics {
    /// A new subscription, with its id. None when the connection has too many.
    pub fn add(&self, topics: &[String]) -> Option<String> {
        let mut subs = self.0.write().unwrap_or_else(|e| e.into_inner());
        if subs.list.len() >= MAX_SUBSCRIPTIONS {
            return None;
        }
        subs.next += 1;
        let id = format!("s{}", subs.next);
        subs.list.push((id.clone(), topics.to_vec()));
        Some(id)
    }

    /// End a subscription. False when no subscription has this id.
    pub fn remove(&self, id: &str) -> bool {
        let mut subs = self.0.write().unwrap_or_else(|e| e.into_inner());
        let before = subs.list.len();
        subs.list.retain(|(sid, _)| sid != id);
        subs.list.len() != before
    }

    pub fn matches(&self, event: &str) -> bool {
        let subs = self.0.read().unwrap_or_else(|e| e.into_inner());
        subs.list.iter().any(|(_, topics)| topics.iter().any(|p| topic_matches(p, event)))
    }
}

pub fn topic_matches(pattern: &str, event: &str) -> bool {
    if pattern == event || pattern == "*" {
        return true;
    }
    match pattern.strip_suffix(".*") {
        Some(prefix) => event.len() > prefix.len() + 1 && event.starts_with(prefix) && event.as_bytes()[prefix.len()] == b'.',
        None => false,
    }
}

/// A topic that a screen may name: letters, digits, "." and a last "*".
pub fn valid_topic(t: &str) -> bool {
    !t.is_empty()
        && t.len() <= 64
        && t.chars().enumerate().all(|(i, c)| {
            c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' || (c == '*' && i == t.len() - 1)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patterns() {
        assert!(topic_matches("fs.*", "fs.changed"));
        assert!(topic_matches("fs.*", "fs.scan.done"));
        assert!(!topic_matches("fs.*", "fsx.changed"));
        assert!(!topic_matches("fs.*", "fs."));
        assert!(topic_matches("repo.access", "repo.access"));
        assert!(!topic_matches("repo.access", "repo.accessx"));
    }

    #[test]
    fn frames_for_some_connections() {
        let bus = Bus::new();
        let mut rx = bus.subscribe();
        bus.publish_to("term.data", serde_json::json!({}), &[2, 5]);
        bus.publish_to("term.data", serde_json::json!({}), &[]);
        let frame = rx.try_recv().unwrap();
        assert_eq!(frame.to.as_deref(), Some(&[2u64, 5][..]));
        assert!(rx.try_recv().is_err(), "an event for no connection is not sent");
        assert!(!serde_json::to_string(&frame).unwrap().contains("\"to\""));
    }

    #[test]
    fn subscriptions_end_one_at_a_time() {
        let topics = Topics::default();
        let main = topics.add(&["repo.*".into(), "clone.*".into()]).unwrap();
        let extra = topics.add(&["clone.progress".into()]).unwrap();
        assert!(topics.remove(&extra));
        assert!(topics.matches("clone.progress"), "the main subscription still has it");
        assert!(!topics.remove(&extra));
        assert!(topics.remove(&main));
        assert!(!topics.matches("repo.mounted"));
        for _ in 0..MAX_SUBSCRIPTIONS {
            assert!(topics.add(&["fs.*".into()]).is_some());
        }
        assert!(topics.add(&["fs.*".into()]).is_none());
    }

    #[test]
    fn topic_names() {
        assert!(valid_topic("term.*"));
        assert!(!valid_topic("te*rm"));
        assert!(!valid_topic(""));
    }
}
