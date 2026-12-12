//! The app's watch on every node it knows (`docs/desktop.md`, "Notifications and the tray"): one stream of events of
//! each node (`/v1/events`), whatever windows are open, so what waits for the person on any node is counted in the
//! tray and told in a system notification while a window shows another node, or none (hidden in the tray). The
//! windows hear the counts and whether each node's stream is up on a channel of their own (`nodes_watch_listen`),
//! and are told when the list of nodes changed. A window's own screens keep their own stream of the node they show.
//!
//! What the person is told: once for each new thing that waits for them at a gate or a pause, for each run whose
//! background agent ended outside a wait, and for each run that failed. Never twice for the same wait or failure, and
//! not for what already waited or had failed when the app started: the first snapshot of each project is only taken
//! in. A wait is the run, what it waits for and since when, so a run that waits again later is a new wait.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};

use crate::commands::notify::{Notifications, Target};
use crate::node::Node;
use crate::node::client::{self, Utf8Chunks};
use crate::node::remotes::{LOCAL_ID, LocalSetup};

/// How long the opening of a node's stream may take.
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
/// The pause before a stream that ended or failed is opened again: it doubles up to [`RETRY_MAX`].
const RETRY_MIN: Duration = Duration::from_secs(3);
const RETRY_MAX: Duration = Duration::from_secs(30);

/// What a window hears on its channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WatchMessage {
    /// What waits on each watched node, and whether its stream is up.
    Counts { nodes: Vec<NodeCount> },
    /// The list of nodes changed (a node paired, forgotten, set up): the window reads `nodes_list` again.
    Nodes,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NodeCount {
    pub node: String,
    /// What waits for the person in every project of the node.
    pub waiting: u32,
    /// Its stream is up: the node answers.
    pub live: bool,
}

#[derive(Default)]
struct Inner {
    /// The app follows its nodes only once [`Watch::enable`]d (the app's setup); the tests of the commands do not.
    enabled: bool,
    tasks: HashMap<String, tokio::task::AbortHandle>,
    /// By node, then project.
    counts: HashMap<String, HashMap<String, u32>>,
    live: HashSet<String>,
    notes: HashMap<String, WaitNotes>,
    listeners: HashMap<String, Channel<WatchMessage>>,
}

/// The watch, as the app's state.
#[derive(Default)]
pub struct Watch {
    inner: Mutex<Inner>,
}

impl Watch {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The counts as a window hears them, in the order of `order`.
    fn counts(&self, order: &[String]) -> Vec<NodeCount> {
        let inner = self.lock();
        order
            .iter()
            .filter(|id| inner.tasks.contains_key(*id))
            .map(|id| NodeCount {
                node: id.clone(),
                waiting: inner.counts.get(id).map(|c| c.values().sum()).unwrap_or(0),
                live: inner.live.contains(id),
            })
            .collect()
    }

    fn total(&self) -> u32 {
        self.lock().counts.values().flat_map(|c| c.values()).sum()
    }

    /// Window `label` hears the counts from now on, and at once.
    pub fn listen(&self, label: &str, channel: Channel<WatchMessage>, order: &[String]) {
        let nodes = self.counts(order);
        let _ = channel.send(WatchMessage::Counts { nodes });
        self.lock().listeners.insert(label.to_owned(), channel);
    }

    /// Window `label` closed.
    pub fn unlisten(&self, label: &str) {
        self.lock().listeners.remove(label);
    }

    fn tell_all(&self, message: WatchMessage) {
        let mut inner = self.lock();
        inner
            .listeners
            .retain(|_, channel| channel.send(message.clone()).is_ok());
    }

    /// From now on the app follows its nodes ([`sync`]).
    pub fn enable(&self) {
        self.lock().enabled = true;
    }

    /// Stops every stream (the app quits).
    pub fn stop(&self) {
        for (_, task) in self.lock().tasks.drain() {
            task.abort();
        }
    }
}

/// The nodes the app watches, in the order of the list: this machine's when it is set up, and every remote one.
fn watched(node: &Node) -> Vec<String> {
    let mut ids = Vec::new();
    if node.remotes().local() == Some(LocalSetup::On) {
        ids.push(LOCAL_ID.to_owned());
    }
    ids.extend(node.remotes().list().into_iter().map(|r| r.id));
    ids
}

/// Watches exactly the nodes the app knows now: opens a stream of each new one, stops those no longer known.
pub fn sync<R: Runtime>(app: &AppHandle<R>) {
    let node = app.state::<Node>();
    let watch = app.state::<Watch>();
    if !watch.lock().enabled {
        return;
    }
    let ids = watched(&node);
    let keep: HashSet<&String> = ids.iter().collect();
    let mut started = Vec::new();
    {
        let mut inner = watch.lock();
        let gone: Vec<String> = inner
            .tasks
            .keys()
            .filter(|id| !keep.contains(id))
            .cloned()
            .collect();
        for id in gone {
            if let Some(task) = inner.tasks.remove(&id) {
                task.abort();
            }
            inner.counts.remove(&id);
            inner.live.remove(&id);
            inner.notes.remove(&id);
        }
        for id in &ids {
            if !inner.tasks.contains_key(id) {
                started.push(id.clone());
            }
        }
        for id in &started {
            let handle = app.clone();
            let node_id = id.clone();
            let task = tauri::async_runtime::spawn(async move { follow(handle, node_id).await });
            inner.tasks.insert(id.clone(), task.inner().abort_handle());
        }
    }
    publish(app);
}

/// The list of nodes changed: the watch follows it, and every window reads the list again.
pub fn nodes_changed<R: Runtime>(app: &AppHandle<R>) {
    let Some(watch) = app.try_state::<Watch>() else {
        return;
    };
    sync(app);
    watch.tell_all(WatchMessage::Nodes);
}

/// Hands the counts to the windows and the tray.
fn publish<R: Runtime>(app: &AppHandle<R>) {
    let node = app.state::<Node>();
    let watch = app.state::<Watch>();
    let nodes = watch.counts(&watched(&node));
    watch.tell_all(WatchMessage::Counts { nodes });
    let total = watch.total();
    app.state::<crate::tray::Waiting>().set(total);
    if let Err(e) = crate::tray::show_waiting(app, total) {
        eprintln!("kodel-desktop: {}", e.message);
    }
}

/// Follows node `id`'s stream until the watch stops it: opens it, reads its events, and opens it again after a pause
/// when it ends or fails (from the last event it read).
async fn follow<R: Runtime>(app: AppHandle<R>, id: String) {
    let mut last_id: Option<String> = None;
    let mut pause = RETRY_MIN;
    loop {
        let read = read_stream(&app, &id, &mut last_id).await;
        {
            let watch = app.state::<Watch>();
            let mut inner = watch.lock();
            inner.live.remove(&id);
            // A node that went away is not known to wait for anything until it is back.
            inner.counts.remove(&id);
        }
        publish(&app);
        pause = if read {
            RETRY_MIN
        } else {
            (pause * 2).min(RETRY_MAX)
        };
        tokio::time::sleep(pause).await;
    }
}

/// Reads one stream of node `id` to its end. Whether it opened.
async fn read_stream<R: Runtime>(
    app: &AppHandle<R>,
    id: &str,
    last_id: &mut Option<String>,
) -> bool {
    let target = match app.state::<Node>().target(Some(id)).await {
        Ok(target) => target,
        Err(_) => return false,
    };
    let mut headers = vec![("accept".to_owned(), "text/event-stream".to_owned())];
    if let Some(last) = last_id.as_ref() {
        headers.push(("last-event-id".to_owned(), last.clone()));
    }
    let Ok(open) = client::send_to(
        &target,
        client::Outgoing {
            method: "GET",
            target: "/v1/events",
            headers: &headers,
            body: None,
        },
        OPEN_TIMEOUT,
    )
    .await
    else {
        return false;
    };
    if open.head.status != 200 {
        return false;
    }
    app.state::<Watch>().lock().live.insert(id.to_owned());
    publish(app);
    let mut body = open.body;
    let mut text = Utf8Chunks::default();
    let mut events = EventReader::default();
    while let Some(Ok(data)) = body.chunk().await {
        for event in events.push(&text.push(&data)) {
            if let Some(eid) = event.id {
                *last_id = Some(eid);
            }
            if event.name == "runs" {
                on_runs(app, id, &event.data);
            }
        }
    }
    true
}

/// A `runs` event of node `node`: the project's count for the tray, and what is new for a notification.
fn on_runs<R: Runtime>(app: &AppHandle<R>, node: &str, data: &str) {
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        return;
    };
    let Some(project) = value.get("project").and_then(Value::as_str) else {
        return;
    };
    let sessions: Vec<Value> = value
        .get("sessions")
        .and_then(Value::as_array)
        .map(|s| s.iter().filter(|v| v.is_object()).cloned().collect())
        .unwrap_or_default();
    let waiting = sessions.iter().filter(|s| waits_for_person(s)).count() as u32;
    let notes = {
        let watch = app.state::<Watch>();
        let mut inner = watch.lock();
        inner
            .counts
            .entry(node.to_owned())
            .or_default()
            .insert(project.to_owned(), waiting);
        inner
            .notes
            .entry(node.to_owned())
            .or_default()
            .next(project, &sessions)
    };
    publish(app);
    let sink = app.state::<Notifications>();
    for note in notes {
        let target = Target {
            node: node.to_owned(),
            run: note.run,
        };
        if let Err(e) = crate::commands::notify::show(
            app,
            &sink,
            clip(
                &clean(&note.title, false),
                crate::commands::notify::TITLE_MAX,
            ),
            clip(&clean(&note.body, true), crate::commands::notify::BODY_MAX),
            Some(target),
        ) {
            eprintln!("kodel-desktop: {}", e.message);
        }
    }
}

/// One event of a stream: its name (`message` when it has none), its data and its id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub name: String,
    pub data: String,
    pub id: Option<String>,
}

/// Reads server-sent events from text that comes in pieces.
#[derive(Default)]
pub struct EventReader {
    line: String,
    name: Option<String>,
    data: Vec<String>,
    id: Option<String>,
}

impl EventReader {
    /// The events that `text` completes.
    pub fn push(&mut self, text: &str) -> Vec<Event> {
        let mut events = Vec::new();
        for c in text.chars() {
            if c != '\n' {
                self.line.push(c);
                continue;
            }
            let line = std::mem::take(&mut self.line);
            let line = line.strip_suffix('\r').unwrap_or(&line);
            if line.is_empty() {
                if !self.data.is_empty() || self.name.is_some() {
                    events.push(Event {
                        name: self.name.take().unwrap_or_else(|| "message".to_owned()),
                        data: std::mem::take(&mut self.data).join("\n"),
                        id: self.id.take(),
                    });
                }
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            let (field, value) = match line.split_once(':') {
                Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
                None => (line, ""),
            };
            match field {
                "event" => self.name = Some(value.to_owned()),
                "data" => self.data.push(value.to_owned()),
                "id" => self.id = Some(value.to_owned()),
                _ => {}
            }
        }
        events
    }
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Whether a run waits for the person (`waitsForPerson` of `@kodel-ai/node-client`): at a gate, a pause or another
/// decision, or running with its agent ended outside a wait or stopped at its step.
pub fn waits_for_person(s: &Value) -> bool {
    let status = text(s, "status");
    status == "waiting"
        || (status == "running"
            && (s.get("agentExited").is_some_and(|v| !v.is_null())
                || s.get("agentStopped").is_some_and(|v| !v.is_null())))
}

/// A running run whose background agent ended outside a wait: nothing drives it until the person acts.
fn exited(s: &Value) -> bool {
    text(s, "status") == "running" && s.get("agentExited").is_some_and(Value::is_object)
}

/// The needs a notification is for: a gate to decide, a paused run; and failures and ended agents.
fn told(s: &Value) -> bool {
    let status = text(s, "status");
    (status == "waiting" && matches!(text(s, "need"), "approve" | "paused"))
        || status == "failed"
        || exited(s)
}

fn key_of(s: &Value) -> String {
    if exited(s) {
        let gone = &s["agentExited"];
        return format!(
            "{}\u{0}exited\u{0}{}\u{0}{}",
            text(s, "id"),
            text(gone, "agent"),
            gone.get("at").map(Value::to_string).unwrap_or_default()
        );
    }
    let what = if text(s, "status") == "failed" {
        "failed"
    } else {
        text(s, "need")
    };
    format!(
        "{}\u{0}{what}\u{0}{}",
        text(s, "id"),
        s.get("since").map(Value::to_string).unwrap_or_default()
    )
}

/// What the person is told about a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Note {
    pub title: String,
    pub body: String,
    pub run: String,
}

fn note_of(project: &str, s: &Value) -> Note {
    let mut lines = vec![format!("{project} · {}", text(s, "step"))];
    let title = text(s, "title");
    let run = text(s, "id").to_owned();
    if text(s, "status") == "failed" {
        let reason = text(s, "reason");
        if !reason.is_empty() && reason != text(s, "step") {
            lines.push(reason.to_owned());
        }
        return Note {
            title: format!("Failed: {title}"),
            body: lines.join("\n"),
            run,
        };
    }
    if exited(s) {
        let gone = &s["agentExited"];
        let line = text(gone, "line");
        if !line.is_empty() {
            lines.push(line.to_owned());
        }
        let label = match text(gone, "label") {
            "" => "ended",
            label => label,
        };
        return Note {
            title: format!("Agent {label}: {title}"),
            body: lines.join("\n"),
            run,
        };
    }
    let what = if text(s, "need") == "paused" {
        "Paused"
    } else {
        "Waits for your decision"
    };
    let headline = text(s, "headline");
    if !headline.is_empty() {
        lines.push(headline.to_owned());
    }
    Note {
        title: format!("{what}: {title}"),
        body: lines.join("\n"),
        run,
    }
}

/// Remembers the waits and failures it saw, per project, for as long as the app runs.
#[derive(Default)]
pub struct WaitNotes {
    seen: HashMap<String, HashSet<String>>,
}

impl WaitNotes {
    /// The notes for what waits or failed in `sessions` of `project` and was not seen before; none for a project's
    /// first look.
    pub fn next(&mut self, project: &str, sessions: &[Value]) -> Vec<Note> {
        let waits: Vec<&Value> = sessions.iter().filter(|s| told(s)).collect();
        let Some(seen) = self.seen.get_mut(project) else {
            self.seen.insert(
                project.to_owned(),
                waits.iter().map(|s| key_of(s)).collect(),
            );
            return Vec::new();
        };
        let mut notes = Vec::new();
        for s in waits {
            if seen.insert(key_of(s)) {
                notes.push(note_of(project, s));
            }
        }
        notes
    }
}

/// `text` without control characters (a body keeps its line breaks).
fn clean(text: &str, body: bool) -> String {
    text.chars()
        .map(|c| {
            if body && c == '\n' {
                c
            } else if c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .to_owned()
}

/// `text` cut to `max` characters, with an ellipsis where it was cut.
fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut cut: String = text.chars().take(max.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn waiting(id: &str, need: &str, since: u64) -> Value {
        json!({ "id": id, "status": "waiting", "need": need, "since": since, "title": "T", "step": "review" })
    }

    #[test]
    fn tasknshz_the_first_look_is_taken_in_and_only_new_waits_are_told() {
        let mut notes = WaitNotes::default();
        assert!(notes.next("p", &[waiting("r1", "approve", 1)]).is_empty());
        assert!(notes.next("p", &[waiting("r1", "approve", 1)]).is_empty());
        let told = notes.next(
            "p",
            &[waiting("r1", "approve", 1), waiting("r2", "paused", 5)],
        );
        assert_eq!(told.len(), 1);
        assert_eq!(told[0].title, "Paused: T");
        assert_eq!(told[0].body, "p · review");
        assert_eq!(told[0].run, "r2");
        // The same run waiting again later is a new wait.
        let again = notes.next("p", &[waiting("r1", "approve", 9)]);
        assert_eq!(again[0].title, "Waits for your decision: T");
        // A wait for something not told (a question) is counted but not told.
        assert!(notes.next("p", &[waiting("r3", "answer", 1)]).is_empty());
    }

    #[test]
    fn tasknshz_failures_and_ended_agents_are_told_with_their_words() {
        let mut notes = WaitNotes::default();
        notes.next("p", &[]);
        let failed = json!({ "id": "r1", "status": "failed", "title": "T", "step": "tests failed", "reason": "exit 1", "since": 3 });
        let gone = json!({ "id": "r2", "status": "running", "title": "U", "step": "build",
            "agentExited": { "agent": "kw-r2", "at": 7, "label": "exited", "line": "the agent stopped" } });
        let told = notes.next("p", &[failed, gone.clone()]);
        assert_eq!(told[0].title, "Failed: T");
        assert_eq!(told[0].body, "p · tests failed\nexit 1");
        assert_eq!(told[1].title, "Agent exited: U");
        assert_eq!(told[1].body, "p · build\nthe agent stopped");
        assert!(waits_for_person(&gone));
        assert!(notes.next("p", &[gone]).is_empty());
    }

    #[test]
    fn tasknshz_events_are_read_from_pieces() {
        let mut reader = EventReader::default();
        assert!(reader.push("id: 4\nevent: ru").is_empty());
        let events = reader.push("ns\ndata: {\"a\":1}\n\n: ping\n\ndata: x\ndata: y\n\n");
        assert_eq!(
            events,
            vec![
                Event {
                    name: "runs".into(),
                    data: "{\"a\":1}".into(),
                    id: Some("4".into())
                },
                Event {
                    name: "message".into(),
                    data: "x\ny".into(),
                    id: None
                },
            ]
        );
    }

    #[test]
    fn tasknshz_a_note_is_one_clean_line_of_bounded_length() {
        assert_eq!(clean("a\tb\nc", false), "a b c");
        assert_eq!(clean("a\nb\u{7}", true), "a\nb");
        assert_eq!(clip("abcdef", 4), "abc…");
        assert_eq!(clip("abc", 4), "abc");
    }
}
