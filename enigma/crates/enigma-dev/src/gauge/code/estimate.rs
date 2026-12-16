//! The estimates of time and space (`estimate.ts` of Rumi). Each function, method, class and React
//! component that has a loop, a sort, a call to itself or a growth gets one estimate. A class takes the
//! cost of its costliest method. A class field that only grows makes the space "no limit".

use super::cost::{Event, big_o, letters, rank, tone_of};
use super::risks::{grows_risk, queue_risk, with_article};
use super::scan::{Scan, Store, Unit, UnitKind};
use crate::gauge::types::{CodeLanguage, Estimate, EstimateKind, Risk, Tone};

pub const MAX_ESTIMATES: usize = 300;

const TIMES: [&str; 6] = ["zero times", "one time", "two times", "three times", "four times", "five times"];

/// The time and the space of a unit, with the calls to itself.
fn finish(u: &Unit) -> (Option<Event>, Option<Event>) {
    let mut time = u.time.clone();
    let mut space = u.space.clone();
    if let Some(&first) = u.self_calls.first() {
        let count = u.self_calls.len();
        let exp = count >= 2 && !u.memo && !u.tree_walk;
        let rec = if exp {
            Event {
                factors: vec!["(depth)".to_owned()],
                log: None,
                exp: true,
                line: first,
                why: format!(
                    "{} calls itself {} with no memo (line {first})",
                    u.self_name,
                    TIMES.get(count).map_or_else(|| format!("{count} times"), |t| (*t).to_owned())
                ),
                fix: Some("Keep the results in a memo. Then it is O(n).".to_owned()),
                bonus: 0,
            }
        } else {
            Event {
                factors: vec!["(depth)".to_owned()],
                log: None,
                exp: false,
                line: first,
                why: if u.tree_walk {
                    format!("{} calls itself for each child (line {first})", u.self_name)
                } else {
                    format!("{} calls itself (line {first})", u.self_name)
                },
                fix: None,
                bonus: 0,
            }
        };
        if rank(Some(&rec)) > rank(time.as_ref()) {
            time = Some(rec);
        }
        let stack = Event {
            factors: vec!["(depth)".to_owned()],
            log: None,
            exp: false,
            line: first,
            why: format!("each call of {} waits on the stack (line {first})", u.self_name),
            fix: None,
            bonus: 0,
        };
        if rank(Some(&stack)) > rank(space.as_ref()) {
            space = Some(stack);
        }
    }
    (time, space)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unbounded {
    Grows,
    Queue,
}

/// A store that only grows, or a queue with no limit.
pub fn unbounded(store: &Store) -> Option<Unbounded> {
    store.grow.as_ref()?;
    if store.check {
        return None;
    }
    if store.take {
        return Some(Unbounded::Queue);
    }
    if store.shrink { None } else { Some(Unbounded::Grows) }
}

fn store_name(store: &Store) -> String {
    match &store.owner {
        Some(owner) => format!("{owner}.{}", store.name),
        None => store.name.clone(),
    }
}

fn queue_fix(lang: CodeLanguage) -> &'static str {
    match lang {
        CodeLanguage::Ts | CodeLanguage::Js => "Set a limit, and wait or refuse new jobs when the queue is full.",
        CodeLanguage::Python => "Set a maxlen, for example deque(maxlen=1000).",
        CodeLanguage::Java => "Use a bounded queue, for example new ArrayBlockingQueue<>(1000).",
        CodeLanguage::Go => "Use a buffered channel as the queue.",
    }
}

/// The no-limit risks of the stores of one file.
pub fn store_risks(scan: &Scan<'_>) -> Vec<Risk> {
    let mut out = Vec::new();
    for store in &scan.stores {
        let Some(state) = unbounded(store) else { continue };
        let Some(grow) = &store.grow else { continue };
        let init = match state {
            Unbounded::Grows => grows_risk(
                &store_name(store),
                &store.kind,
                grow.noun.as_deref().unwrap_or("call"),
                store.line,
                grow.line,
            ),
            Unbounded::Queue => queue_risk(&store_name(store), store.line, queue_fix(scan.lang())),
        };
        out.push(init.into_risk(scan.lang(), &scan.src.path));
    }
    out
}

struct Base {
    name: String,
    kind: EstimateKind,
    line: u32,
}

fn estimate_of(scan: &Scan<'_>, base: Base, time: Option<&Event>, space: Option<&Event>) -> Option<Estimate> {
    let top = if rank(time) >= rank(space) { time } else { space }?;
    let names = letters(&[time, space]);
    Some(Estimate {
        name: base.name,
        kind: base.kind,
        language: scan.lang(),
        file: scan.src.path.clone(),
        line: base.line,
        time: big_o(time, &names),
        space: big_o(space, &names),
        time_tone: tone_of(time),
        space_tone: tone_of(space),
        why: top.why.clone(),
        fix: top.fix.clone(),
        hot_line: top.line,
    })
}

fn starts_upper(name: &str) -> bool {
    name.chars().next().is_some_and(|c| c.is_ascii_uppercase())
}

/// The estimates of one file: its functions, methods, components and classes.
pub fn file_estimates(scan: &Scan<'_>) -> Vec<Estimate> {
    let mut out = Vec::new();
    let mut done: Vec<(&Unit, Option<Event>, Option<Event>)> = Vec::new();
    for u in &scan.units {
        let (time, space) = finish(u);
        if u.costly {
            let component = u.jsx && u.kind == UnitKind::Function && starts_upper(&u.self_name);
            let kind = if component {
                EstimateKind::Component
            } else if u.kind == UnitKind::Method {
                EstimateKind::Method
            } else {
                EstimateKind::Function
            };
            if let Some(e) = estimate_of(scan, Base { name: u.name.clone(), kind, line: u.line }, time.as_ref(), space.as_ref()) {
                out.push(e);
            }
        }
        done.push((u, time, space));
    }
    for cls in &scan.classes {
        let mut time: Option<&Event> = None;
        let mut space: Option<&Event> = None;
        let mut costly = false;
        for (u, t, s) in &done {
            if u.owner.as_deref() != Some(cls.name.as_str()) {
                continue;
            }
            if u.costly {
                costly = true;
            }
            if rank(t.as_ref()) > rank(time) {
                time = t.as_ref();
            }
            if rank(s.as_ref()) > rank(space) {
                space = s.as_ref();
            }
        }
        let growing = scan.stores.iter().find(|s| s.owner.as_deref() == Some(cls.name.as_str()) && unbounded(s).is_some());
        if let Some((store, grow)) = growing.and_then(|s| s.grow.as_ref().map(|g| (s, g))) {
            let names = letters(&[time]);
            let why = if unbounded(store) == Some(Unbounded::Queue) {
                format!("a queue with no limit (line {})", grow.line)
            } else {
                format!(
                    "{} that grows with each {} (line {})",
                    with_article(&store.kind),
                    grow.noun.as_deref().unwrap_or("call"),
                    grow.line
                )
            };
            out.push(Estimate {
                name: cls.name.clone(),
                kind: EstimateKind::Class,
                language: scan.lang(),
                file: scan.src.path.clone(),
                line: cls.line,
                time: big_o(time, &names),
                space: "no limit".to_owned(),
                time_tone: tone_of(time),
                space_tone: Tone::Heavy,
                why,
                fix: Some("Set a size limit.".to_owned()),
                hot_line: grow.line,
            });
            continue;
        }
        if !costly {
            continue;
        }
        if let Some(e) = estimate_of(scan, Base { name: cls.name.clone(), kind: EstimateKind::Class, line: cls.line }, time, space) {
            out.push(e);
        }
    }
    out
}

fn tone_rank(e: &Estimate) -> u8 {
    let r = |t: Tone| match t {
        Tone::Heavy => 0,
        Tone::Grows => 1,
        Tone::Ok => 2,
    };
    r(e.time_tone).min(r(e.space_tone))
}

/// The heaviest first, then by file and line. At most 300.
pub fn finish_estimates(mut list: Vec<Estimate>) -> Vec<Estimate> {
    list.sort_by(|a, b| tone_rank(a).cmp(&tone_rank(b)).then_with(|| a.file.cmp(&b.file)).then_with(|| a.line.cmp(&b.line)));
    list.truncate(MAX_ESTIMATES);
    list
}
