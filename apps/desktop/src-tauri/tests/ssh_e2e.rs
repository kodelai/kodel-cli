//! The SSH installer and transport against real servers (TASK-NSHZ): Linux distributions in containers with systemd as
//! PID 1 and sshd (`apps/desktop/e2e-ssh/`, started by `apps/desktop/scripts/ssh-e2e.sh`). For each server: the probe
//! gets in with the app's batch-mode ssh and reads what the server has; the installer, as the app runs it, sets up a
//! node reached through SSH (Node downloaded and checked against `kodel-bundle.json`, the `systemd --user` unit,
//! linger); the app's forward reaches the node's socket; then the installer runs again, now for an address, goes
//! through what is done, and the app pairs with the node's code.
//!
//! The script sets `KODEL_DESKTOP_SSH_CONFIG` (the servers' aliases, ports and `known_hosts`: nothing of the person's
//! `~/.ssh` is read or written) and `KODEL_SSH_E2E_TARGETS` (`alias:port,…`, the port each node listens at on this
//! machine). Without them the test says it skipped; `KODEL_REQUIRE_SSH=1` makes that a failure.

use std::time::Duration;

use kodel_desktop::node::Target;
use kodel_desktop::node::client;
use kodel_desktop::node::remote::{self, Address};
use kodel_desktop::node::ssh::{self, INSTALL_SCRIPT, Install, InstallLine, Read, SSH, Server};
use kodel_desktop::node::ssh_tunnel::SshTunnels;

const INSTALL_TIMEOUT: Duration = Duration::from_secs(900);

fn targets() -> Option<Vec<(String, u16)>> {
    let text = std::env::var("KODEL_SSH_E2E_TARGETS").ok()?;
    std::env::var(ssh::CONFIG_ENV).ok()?;
    Some(
        text.split(',')
            .filter_map(|t| {
                let (alias, port) = t.trim().split_once(':')?;
                Some((alias.to_owned(), port.parse().ok()?))
            })
            .collect(),
    )
}

/// What one run of the installer said.
#[derive(Default, Debug)]
struct Outcome {
    steps: Vec<(String, String, String)>,
    code: Option<String>,
    socket: Option<String>,
    log: Vec<String>,
}

async fn install(server: &Server, install: &Install) -> Outcome {
    let script = install.script().expect("the installer is made");
    assert!(script.ends_with(INSTALL_SCRIPT));
    let mut args = server.args(&[]);
    args.extend(["sh".to_owned(), "-s".to_owned()]);
    let ran = ssh::run(SSH, &args, Some(&script), INSTALL_TIMEOUT)
        .await
        .expect("ssh runs");
    let mut outcome = Outcome::default();
    for line in ran.stdout.lines().chain(ran.stderr.lines()) {
        match ssh::read_line(line) {
            Read::Code(code) => outcome.code = Some(code),
            Read::Socket(socket) => outcome.socket = Some(socket),
            Read::Line(InstallLine::Step { step, state, text }) => {
                outcome.steps.push((step, state, text));
            }
            Read::Line(InstallLine::Log { line }) => outcome.log.push(line),
        }
    }
    assert!(
        ran.ok,
        "{}: the installer failed: {:?}\n{}",
        server.shown(),
        outcome.steps,
        outcome.log.join("\n")
    );
    outcome
}

/// The last word of each step.
fn finals(outcome: &Outcome) -> Vec<(String, String)> {
    let mut last: Vec<(String, String)> = Vec::new();
    for (step, state, _) in &outcome.steps {
        if state == "run" {
            continue;
        }
        last.retain(|(s, _)| s != step);
        last.push((step.clone(), state.clone()));
    }
    last
}

async fn check(alias: &str, port: u16) {
    let server = Server::parse(alias).unwrap();

    // The probe gets in, with no key and no password asked, and reads the server.
    let mut args = server.args(&[]);
    args.extend(["sh".to_owned(), "-s".to_owned()]);
    let ran = ssh::run(SSH, &args, Some(ssh::FACTS_SCRIPT), ssh::PROBE_TIMEOUT)
        .await
        .unwrap();
    assert!(ran.ok, "{alias}: the probe did not get in: {}", ran.stderr);
    let facts = ssh::facts_of(&ran.stdout);
    assert_eq!(facts.os, "Linux", "{alias}: {facts:?}");
    assert!(
        facts.systemd,
        "{alias}: systemd --user does not answer: {facts:?}"
    );
    assert_eq!(facts.user, "deploy");

    let version = std::env::var("KODEL_SSH_E2E_VERSION").unwrap_or_else(|_| "0.1.0".to_owned());
    let (node_version, sha_x64, sha_arm64) = ssh::bundled_node().unwrap();
    let mut plan = Install {
        kodel_spec: version.clone(),
        channel: None,
        listen_host: None,
        port: 4317,
        linger: true,
        node_version,
        sha_x64,
        sha_arm64,
    };

    // Through SSH: the node listens only on the server, and names its socket.
    let first = install(&server, &plan).await;
    let steps = finals(&first);
    eprintln!("{alias}: {facts:?}\n{alias}: through SSH: {steps:?}");
    for step in ["node", "kodel", "service", "answer"] {
        assert!(
            steps.iter().any(|(s, state)| s == step && state == "ok"),
            "{alias}: step {step} is not ok: {:?}\n{}",
            first.steps,
            first.log.join("\n")
        );
    }
    assert!(
        steps
            .iter()
            .any(|(s, state)| s == "linger" && (state == "ok" || state == "warn")),
        "{alias}: {steps:?}"
    );
    assert!(first.code.is_none(), "no pairing through SSH");
    let socket = first.socket.clone().expect("the node names its socket");
    assert!(
        kodel_desktop::node::ssh_tunnel::remote_socket_ok(&socket),
        "{socket}"
    );

    // The app's forward reaches it: the same calls as to this machine's node.
    let tunnels = SshTunnels::default();
    let local = tunnels
        .socket(&format!("e2e-{alias}"), &server, &socket)
        .await
        .unwrap_or_else(|e| panic!("{alias}: the forward did not come up: {}", e.message));
    for path in ["/healthz", "/v1/projects"] {
        let (head, _) = client::fetch_from(
            &Target::Local(local.clone()),
            client::Outgoing {
                method: "GET",
                target: path,
                headers: &[],
                body: None,
            },
            Duration::from_secs(10),
        )
        .await
        .unwrap_or_else(|e| panic!("{alias}: {path} through the forward: {}", e.message));
        assert_eq!(head.status, 200, "{alias}: {path}");
    }
    tunnels.stop(&format!("e2e-{alias}")).await;
    assert!(!local.exists(), "the socket goes with the forward");

    // Again, now at an address: what is done is gone through, and the node issues a pairing code.
    plan.listen_host = Some("0.0.0.0".into());
    let second = install(&server, &plan).await;
    let steps = finals(&second);
    eprintln!("{alias}: at an address: {steps:?}");
    assert!(
        second
            .steps
            .iter()
            .any(|(s, state, text)| s == "node" && state == "ok" && text.contains("is there")),
        "{alias}: Node is downloaded once: {:?}",
        second.steps
    );
    assert!(
        steps.iter().any(|(s, state)| s == "pair" && state == "ok"),
        "{alias}: {steps:?}\n{}",
        second.log.join("\n")
    );
    let code = second.code.expect("a pairing code");
    let address = Address::parse(&format!("http://127.0.0.1:{port}")).unwrap();
    let paired = remote::pair(
        &address,
        &code,
        "Kodel desktop e2e",
        Duration::from_secs(20),
    )
    .await
    .unwrap_or_else(|e| panic!("{alias}: the pairing failed: {}", e.message));
    assert!(!paired.device.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tasknshz_a_node_is_installed_and_reached_over_ssh_on_each_distribution() {
    let Some(targets) = targets() else {
        let required = std::env::var("KODEL_REQUIRE_SSH").is_ok_and(|v| v == "1");
        assert!(
            !required,
            "KODEL_REQUIRE_SSH=1 but no servers: run apps/desktop/scripts/ssh-e2e.sh"
        );
        eprintln!("skipped: no test servers (apps/desktop/scripts/ssh-e2e.sh starts them)");
        return;
    };
    assert!(!targets.is_empty());
    let runs: Vec<_> = targets
        .into_iter()
        .map(|(alias, port)| tokio::spawn(async move { check(&alias, port).await }))
        .collect();
    for run in runs {
        run.await.expect("a server's check");
    }
}
