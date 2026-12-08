//! Starting the local node when nothing answers on its socket: `kodel daemon run`, as a process of its own that
//! outlives the window (`docs/desktop.md`, "Starting the node"). The app never starts a second node: it starts one
//! only when nothing answers on the socket and the node's record (`<state base>/daemon/<uid>.json`, TASK-JEGN)
//! names no live process, and `kodel daemon` itself refuses (78) while another node of the same state base runs.

use std::ffi::OsString;
use std::fs::{DirBuilder, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::error::{
    CommandError, KODEL_NOT_FOUND, NODE_NOT_ANSWERING, NODE_START_FAILED, NODE_START_TIMEOUT,
};
use crate::kodel::KODEL_ENV;
use crate::node::client;

/// How long the app waits for a node it started (or one that is starting) to answer on its socket.
pub const START_TIMEOUT: Duration = Duration::from_secs(20);
/// How often the socket is asked while the app waits.
const POLL: Duration = Duration::from_millis(150);
/// How long one question on the socket may take.
const PROBE: Duration = Duration::from_secs(1);
/// The longest line of the daemon's error output a message carries.
const LINE_MAX: usize = 300;

/// The program that runs `kodel` and the arguments before `daemon run` (an AppImage runs its kodel as
/// `<image> --kodel`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonCommand {
    pub program: PathBuf,
    pub args: Vec<OsString>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// A node already answered (or came up by itself while the app waited): the app started nothing.
    Running,
    /// The app started `kodel daemon run`, and its node answers.
    Started,
}

/// What `node_start` did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Started {
    pub outcome: Outcome,
    /// The process of the node, when the app knows it: the one it started, or the one the record names.
    pub pid: Option<u32>,
    /// Where the output of a node the app started goes.
    pub log: Option<String>,
}

/// One start at a time: a second call (a reload of the window while the first waits) waits for the first and then
/// finds its node answering.
pub struct Starter {
    timeout: Duration,
    busy: tokio::sync::Mutex<()>,
}

impl Starter {
    pub fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            busy: tokio::sync::Mutex::new(()),
        }
    }

    pub async fn start(
        &self,
        base: &Path,
        socket: &Path,
        command: Option<DaemonCommand>,
    ) -> Result<Started, CommandError> {
        let _one = self.busy.lock().await;
        start(base, socket, command, self.timeout).await
    }
}

/// Whether a node answers on `socket`: any HTTP answer to `GET /healthz` counts; what it says is for the window's
/// own check of the node.
pub async fn answers(socket: &Path, within: Duration) -> bool {
    client::fetch(
        socket,
        client::Outgoing {
            method: "GET",
            target: "/healthz",
            headers: &[],
            body: None,
        },
        within,
    )
    .await
    .is_ok()
}

/// Where the node's record of this user is: `<base>/daemon/<uid>.json` (`packages/local/src/node/record-file.ts`).
pub fn record_path(base: &Path) -> PathBuf {
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    base.join("daemon").join(format!("{uid}.json"))
}

/// The pid the node's record names, when that process is alive. A record of a node that is gone is no node: `kodel
/// daemon` takes it over. (A pid that a dead node left and another process took since counts as alive here; the
/// window then says so with the pid, and `kodel daemon status`, which checks the process's identity, tells.)
pub fn recorded_pid(base: &Path) -> Option<u32> {
    let text = std::fs::read_to_string(record_path(base)).ok()?;
    let record: serde_json::Value = serde_json::from_str(&text).ok()?;
    let pid = u32::try_from(record.get("pid")?.as_u64()?).ok()?;
    alive(pid).then_some(pid)
}

fn alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 only asks whether the process exists; nothing is sent.
    let rc = unsafe { libc::kill(pid, 0) };
    rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Where the output of a node the app starts goes: `<base>/desktop/node.log` (what it prints, kept across starts)
/// and `node.err` (its errors, from this start only: the first line is what the window shows when it exits).
pub fn log_paths(base: &Path) -> (PathBuf, PathBuf) {
    let dir = base.join("desktop");
    (dir.join("node.log"), dir.join("node.err"))
}

/// Where the app notes the pid of the node it started: `<base>/desktop/node.pid`. An update restarts only that node
/// ([`started_by_app`]); one the person runs (by hand, as a service) is theirs.
pub fn mark_path(base: &Path) -> PathBuf {
    base.join("desktop").join("node.pid")
}

fn mark_started(base: &Path, pid: u32) -> std::io::Result<()> {
    let path = mark_path(base);
    if let Some(dir) = path.parent() {
        DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    std::io::Write::write_all(&mut file, format!("{pid}\n").as_bytes())
}

/// The pid of the live node of `base` when the app started it: the record names a live process, and it is the one
/// the app noted when it started it.
pub fn started_by_app(base: &Path) -> Option<u32> {
    let pid = recorded_pid(base)?;
    let marked: u32 = std::fs::read_to_string(mark_path(base))
        .ok()?
        .trim()
        .parse()
        .ok()?;
    (marked == pid).then_some(pid)
}

/// Asks the node `pid` to stop (`SIGTERM`: it finishes the calls in hand, its agents go on, `docs/daemon.md`) and waits
/// until it is gone, at most `within`. Whether it is gone.
pub async fn stop_node(pid: u32, within: Duration) -> bool {
    let Ok(raw) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if raw <= 0 {
        return false;
    }
    // SAFETY: a signal to one process of this user, which the record names; nothing else is touched.
    if unsafe { libc::kill(raw, libc::SIGTERM) } != 0 {
        return !alive(pid);
    }
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if !alive(pid) {
            return true;
        }
        tokio::time::sleep(POLL).await;
    }
    !alive(pid)
}

/// Makes sure a node answers on `socket`; starts `command daemon run` when none runs. See the module's comment.
pub async fn start(
    base: &Path,
    socket: &Path,
    command: Option<DaemonCommand>,
    timeout: Duration,
) -> Result<Started, CommandError> {
    if answers(socket, PROBE).await {
        return Ok(Started {
            outcome: Outcome::Running,
            pid: recorded_pid(base),
            log: None,
        });
    }
    if let Some(pid) = recorded_pid(base) {
        // A node runs: it may still be starting. It is not started again; the app waits for it.
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            tokio::time::sleep(POLL).await;
            if answers(socket, PROBE).await {
                return Ok(Started {
                    outcome: Outcome::Running,
                    pid: Some(pid),
                    log: None,
                });
            }
            if !alive(pid) {
                break;
            }
        }
        if alive(pid) {
            return Err(CommandError::new(
                NODE_NOT_ANSWERING,
                format!(
                    "kodel daemon runs (pid {pid}), but nothing answers on {}: a kodel older than this app does \
                     not listen there. Update kodel, stop that node (kodel daemon stop) and try again",
                    socket.display()
                ),
            ));
        }
        // It went away while the app waited: start one.
    }
    let command = command.ok_or_else(|| {
        CommandError::new(
            KODEL_NOT_FOUND,
            format!("kodel was not found to start the node: install it, or set {KODEL_ENV}"),
        )
    })?;
    let (log, err_log) = log_paths(base);
    let (out, err) = open_logs(&log, &err_log).map_err(|e| {
        CommandError::new(
            NODE_START_FAILED,
            format!(
                "could not write the node's log at {}: {e}",
                log.parent().unwrap_or(base).display()
            ),
        )
    })?;
    let mut child = std::process::Command::new(&command.program);
    child
        .args(&command.args)
        .args(["daemon", "run"])
        // The state base the app watches, said outright: the node's socket and record are the ones the app looks at.
        .env(crate::node::STATE_DIR_ENV, base)
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err)
        // Not the app's folder: the node outlives the app, and an AppImage's folder goes away with it.
        .current_dir("/")
        // A group of its own: a Ctrl-C at the terminal that started the app does not reach the node.
        .process_group(0);
    let child = child.spawn().map_err(|e| {
        CommandError::new(
            KODEL_NOT_FOUND,
            format!(
                "could not start {} daemon run: {e}",
                command.program.display()
            ),
        )
    })?;
    let pid = child.id();
    if let Err(e) = mark_started(base, pid) {
        eprintln!(
            "kodel-desktop: the node's mark is not written ({e}): an update will not restart it"
        );
    }
    let shown_log = Some(log.display().to_string());
    let mut exited = wait_in_background(child);
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        tokio::select! {
            status = &mut exited => {
                // Another node may have come up between the app's look and this start (it refused with 78).
                if answers(socket, PROBE).await {
                    return Ok(Started { outcome: Outcome::Running, pid: recorded_pid(base), log: None });
                }
                let code = match status {
                    Ok(Ok(status)) => describe(status),
                    _ => "an unknown status".to_owned(),
                };
                let line = first_line(&err_log);
                return Err(CommandError::new(
                    NODE_START_FAILED,
                    match line {
                        Some(line) => format!("kodel daemon exited with {code}: {line}"),
                        None => format!("kodel daemon exited with {code}; its log: {}", log.display()),
                    },
                ));
            }
            _ = tokio::time::sleep(POLL) => {
                if answers(socket, PROBE).await {
                    return Ok(Started { outcome: Outcome::Started, pid: Some(pid), log: shown_log });
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(CommandError::new(
                        NODE_START_TIMEOUT,
                        format!(
                            "kodel daemon (pid {pid}) did not answer on {} within {} s; it is left running. A kodel \
                             older than this app does not listen there: update kodel. Its log: {}",
                            socket.display(),
                            timeout.as_secs_f32(),
                            log.display()
                        ),
                    ));
                }
            }
        }
    }
}

/// The log files, in a folder only this user reads: what is printed is kept (appended), the errors are this start's.
fn open_logs(log: &Path, err_log: &Path) -> std::io::Result<(std::fs::File, std::fs::File)> {
    if let Some(dir) = log.parent() {
        DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    let out = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(log)?;
    let err = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(err_log)?;
    Ok((out, err))
}

/// Waits for the child on a thread of its own, so it is reaped when it exits while the app runs; the app does not
/// wait for it when it quits.
fn wait_in_background(
    mut child: std::process::Child,
) -> tokio::sync::oneshot::Receiver<std::io::Result<ExitStatus>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait());
    });
    rx
}

fn describe(status: ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    match (status.code(), status.signal()) {
        (Some(code), _) => format!("code {code}"),
        (None, Some(signal)) => format!("signal {signal}"),
        _ => status.to_string(),
    }
}

/// The first line with text of `path`, cut to [`LINE_MAX`] characters and without control characters.
pub fn first_line(path: &Path) -> Option<String> {
    let text = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&text);
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    let clean: String = line
        .chars()
        .filter(|c| !c.is_control())
        .take(LINE_MAX)
        .collect();
    Some(clean)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kds-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_record_is_named_by_the_uid_under_daemon() {
        let path = record_path(Path::new("/home/a/.kodel"));
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(path.starts_with("/home/a/.kodel/daemon"));
        assert!(name.ends_with(".json"));
        assert!(name.trim_end_matches(".json").parse::<u32>().is_ok());
    }

    #[test]
    fn a_record_counts_only_while_its_process_lives() {
        let base = temp("record");
        assert_eq!(recorded_pid(&base), None, "no record");
        std::fs::create_dir_all(base.join("daemon")).unwrap();
        let me = std::process::id();
        std::fs::write(record_path(&base), format!(r#"{{"v":1,"pid":{me}}}"#)).unwrap();
        assert_eq!(recorded_pid(&base), Some(me));
        // A process that is gone: a child that was waited for.
        let mut gone = std::process::Command::new("true").spawn().unwrap();
        let gone_pid = gone.id();
        gone.wait().unwrap();
        std::fs::write(record_path(&base), format!(r#"{{"v":1,"pid":{gone_pid}}}"#)).unwrap();
        assert_eq!(recorded_pid(&base), None);
        for bad in ["", "{", r#"{"v":1}"#, r#"{"pid":-1}"#, r#"{"pid":0}"#, "[]"] {
            std::fs::write(record_path(&base), bad).unwrap();
            assert_eq!(recorded_pid(&base), None, "{bad:?}");
        }
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn only_the_node_the_app_marked_counts_as_its_own() {
        let base = temp("mark");
        std::fs::create_dir_all(base.join("daemon")).unwrap();
        let me = std::process::id();
        assert_eq!(started_by_app(&base), None, "no record, no mark");
        std::fs::write(record_path(&base), format!(r#"{{"v":1,"pid":{me}}}"#)).unwrap();
        assert_eq!(started_by_app(&base), None, "a node the person started");
        mark_started(&base, me + 1).unwrap();
        assert_eq!(started_by_app(&base), None, "the app started another one");
        mark_started(&base, me).unwrap();
        assert_eq!(started_by_app(&base), Some(me));
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(mark_path(&base))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        std::fs::write(mark_path(&base), "not a pid").unwrap();
        assert_eq!(started_by_app(&base), None);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[tokio::test]
    async fn a_node_asked_to_stop_is_waited_for() {
        let child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id();
        // Reaped as the app reaps the node it started, so a stopped one is gone and not a zombie.
        let _reaped = wait_in_background(child);
        assert!(alive(pid));
        assert!(stop_node(pid, Duration::from_secs(5)).await);
        assert!(!alive(pid));
        assert!(!stop_node(0, Duration::from_secs(1)).await, "no such pid");
    }

    #[test]
    fn the_first_line_of_the_errors_is_clean_and_short() {
        let dir = temp("line");
        let file = dir.join("node.err");
        assert_eq!(first_line(&file), None, "no file");
        std::fs::write(&file, "\n  \nkodel: \u{1b}[31mrefused\n second\n").unwrap();
        assert_eq!(first_line(&file).as_deref(), Some("kodel: [31mrefused"));
        std::fs::write(&file, "x".repeat(LINE_MAX * 2)).unwrap();
        assert_eq!(first_line(&file).unwrap().len(), LINE_MAX);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_logs_keep_the_output_and_start_the_errors_afresh() {
        use std::io::Write;
        let base = temp("logs");
        let (log, err) = log_paths(&base);
        for round in 0..2 {
            let (mut out, mut e) = open_logs(&log, &err).unwrap();
            writeln!(out, "out {round}").unwrap();
            writeln!(e, "err {round}").unwrap();
        }
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "out 0\nout 1\n");
        assert_eq!(std::fs::read_to_string(&err).unwrap(), "err 1\n");
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(log.parent().unwrap())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
        std::fs::remove_dir_all(&base).unwrap();
    }
}
