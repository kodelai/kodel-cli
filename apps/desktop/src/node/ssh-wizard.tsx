/** @jsxImportSource preact */
/**
 * Installing a node on a server over SSH (`docs/desktop.md`, "Installing a node over SSH"): the server, how the app
 * reaches the node, the installation, then the node opens in this window. Each step asks one thing. The app uses the
 * person's own `ssh`, keys and agent; a server that does not let them in with a key is set up in Terminal, and the
 * password never passes through the app. Trusting a host key and starting the installation are confirmed in dialogs
 * of the app's own (Rust), not here.
 */
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  type CommandError,
  type InstallLine,
  isCommandError,
  type NodesAnswer,
  nodeInstall,
  nodeInstallCancel,
  type SshFix,
  type SshProbe,
  sshHosts,
  sshOpenTerminal,
  sshProbe,
  sshTrustHost,
} from "../bridge.ts";
import {
  authHelp,
  blocker,
  closestHost,
  factRows,
  lingerHelp,
  listenOk,
  STEPS,
} from "./ssh-words.ts";

const messageOf = (e: unknown): string =>
  isCommandError(e) ? (e as CommandError).message : e instanceof Error ? e.message : String(e);

/**
 * The server field with the aliases of the SSH config below it: a list of our own, since the browser's `datalist`
 * draws a native menu that ignores the window's styles. The arrows move through it, Enter takes one, Esc closes it.
 */
function HostField(props: { hosts: string[]; value: string; onInput(value: string): void }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const typed = props.value.trim().toLowerCase();
  const shown = props.hosts.filter((h) => h.toLowerCase().includes(typed) && h !== props.value);
  const visible = open && shown.length > 0;
  const take = (h: string) => {
    props.onInput(h);
    setOpen(false);
    setActive(-1);
  };
  return (
    <span class="ssh-host">
      <input
        id="ssh-host"
        class="ws-ap-input"
        role="combobox"
        aria-expanded={visible}
        aria-controls="ssh-hosts"
        aria-autocomplete="list"
        value={props.value}
        placeholder="kodel-box, or deploy@build-1.example.com:2222"
        autocomplete="off"
        spellcheck={false}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onInput={(e) => {
          props.onInput((e.target as HTMLInputElement).value);
          setOpen(true);
          setActive(-1);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            if (shown.length === 0) return;
            e.preventDefault();
            setOpen(true);
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActive((i) => (i + step + shown.length) % shown.length);
          } else if (e.key === "Enter" && visible && active >= 0 && shown[active] !== undefined) {
            e.preventDefault();
            take(shown[active]);
          } else if (e.key === "Escape" && visible) {
            e.preventDefault();
            setOpen(false);
          }
        }}
      />
      {visible ? (
        <span class="ssh-hosts" id="ssh-hosts" role="listbox" aria-label="Hosts of the SSH config">
          {shown.map((h, i) => (
            <button
              key={h}
              type="button"
              role="option"
              class="ssh-hosts-item"
              tabIndex={-1}
              aria-selected={i === active}
              ref={(el) => {
                if (i === active) el?.scrollIntoView({ block: "nearest" });
              }}
              // Taken before the field loses the focus, which would close the list first.
              onMouseDown={(e) => {
                e.preventDefault();
                take(h);
              }}
              onMouseEnter={() => setActive(i)}
            >
              {h}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}

/** The mark of a step of the installation: a ring that waits, one that turns while it runs, then how it ended. */
function StepMark(props: { state: string }) {
  const label =
    { wait: "waiting", todo: "to install", run: "running" }[props.state as string] ?? props.state;
  const path =
    props.state === "ok"
      ? "M4.5 8.2l2.3 2.3 4.7-4.9"
      : props.state === "warn"
        ? "M8 4.6v4.2M8 11.2v.2"
        : props.state === "fail"
          ? "M5.4 5.4l5.2 5.2M10.6 5.4l-5.2 5.2"
          : undefined;
  return (
    <span class="ssh-mark" role="img" aria-label={label}>
      {path ? (
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="8" fill="currentColor" />
          <path
            d={path}
            fill="none"
            stroke="var(--ws-bg)"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      ) : null}
    </span>
  );
}

function Command(props: {
  host: string;
  terminal: boolean;
  fix: { name: SshFix; command: string };
}) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | undefined>();
  return (
    <div class="ssh-fix">
      <div class="node-pair-cmd">
        <code>
          <span class="node-pair-prompt">$</span> {props.fix.command}
        </code>
        <button
          type="button"
          class="node-pair-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(props.fix.command).then(() => setCopied(true));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {props.terminal ? (
        <button
          type="button"
          class="ws-btn"
          data-fix={props.fix.name}
          onClick={() => {
            setError(undefined);
            sshOpenTerminal(props.host, props.fix.name).catch((e: unknown) =>
              setError(messageOf(e)),
            );
          }}
        >
          Open in Terminal
        </button>
      ) : null}
      {error ? <p class="bad">{error}</p> : null}
    </div>
  );
}

type Step = "server" | "connect" | "install";

export function SshWizard(props: {
  /** The node is installed and paired: the list, with it open in this window. */
  onInstalled(list: NodesAnswer): void;
  onCancel(): void;
}) {
  const [step, setStep] = useState<Step>("server");
  const [host, setHost] = useState("");
  const [hosts, setHosts] = useState<string[]>([]);
  const [probe, setProbe] = useState<SshProbe | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [transport, setTransport] = useState<"ssh" | "address">("ssh");
  const [listen, setListen] = useState("");
  const [port, setPort] = useState("4317");
  const [selfUpdate, setSelfUpdate] = useState(true);
  const [sudo, setSudo] = useState(true);
  // Set once the node is installed but linger is still off: the window stays to say so, with the fix.
  const [installed, setInstalled] = useState<NodesAnswer | undefined>();
  const [lingerOff, setLingerOff] = useState<string | undefined>();
  const lingerWarn = useRef<string | undefined>(undefined);
  const [states, setStates] = useState<Record<string, { state: string; text: string }>>({});
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    sshHosts()
      .then(setHosts)
      .catch(() => setHosts([]));
  }, []);

  const check = async (name = host) => {
    setBusy(true);
    setError(undefined);
    try {
      setProbe(await sshProbe(name.trim()));
    } catch (e) {
      setProbe(undefined);
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const install = async () => {
    setStep("install");
    setStates({});
    setLog([]);
    setError(undefined);
    lingerWarn.current = undefined;
    const channel = new Channel<InstallLine>();
    channel.onmessage = (line) => {
      if (line.kind === "step") {
        if (line.step === "linger")
          lingerWarn.current = line.state === "warn" ? line.text : undefined;
        setStates((s) => ({ ...s, [line.step]: { state: line.state, text: line.text } }));
      } else {
        setLog((l) => [...l.slice(-400), line.line]);
      }
    };
    try {
      const done = await nodeInstall(
        host.trim(),
        transport === "ssh"
          ? { transport, selfUpdate, sudo }
          : { transport, listenHost: listen.trim(), port: Number(port), selfUpdate, sudo },
        channel,
      );
      if (lingerWarn.current === undefined) {
        props.onInstalled(done.list);
      } else {
        setLingerOff(lingerWarn.current);
        setInstalled(done.list);
      }
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const help = probe ? authHelp(probe) : undefined;
  const meant = probe?.auth === "unknown_name" ? closestHost(host, hosts) : undefined;
  const stop = probe?.facts ? blocker(probe.facts) : undefined;
  const portOk = /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) < 65536;

  return (
    <div class="ws-ap ssh-wizard" id="ssh-wizard" data-step={step}>
      <div class="ws-ap-top">
        <h1>Install a node on a server</h1>
        <p class="ws-faint">
          {step === "server"
            ? "1 of 3 · The server: an alias of ~/.ssh/config, or user@host. The app signs in with your SSH key and agent."
            : step === "connect"
              ? "2 of 3 · How this app reaches the node."
              : "3 of 3 · Installing. Each step checks first, so it can run again."}
        </p>
      </div>

      {step === "server" ? (
        <form
          class="ws-ap-form"
          onSubmit={(e) => {
            e.preventDefault();
            void check();
          }}
        >
          <label class="ws-ap-field" for="ssh-host">
            <span class="ws-ap-lbl">SSH host</span>
            <HostField
              hosts={hosts}
              value={host}
              onInput={(v) => {
                setHost(v);
                setProbe(undefined);
              }}
            />
          </label>
          {error ? <p class="bad">{error}</p> : null}
          {probe && help ? (
            <div class="ssh-help" id="ssh-help" data-auth={probe.auth}>
              <b>{help.title}</b>
              <p>{help.text}</p>
              {help.fix ? (
                <Command host={host.trim()} terminal={probe.terminal} fix={help.fix} />
              ) : null}
              {help.next ? (
                <Command host={host.trim()} terminal={probe.terminal} fix={help.next} />
              ) : null}
              {probe.auth === "host_unknown" ? (
                <button
                  type="button"
                  class="ws-btn primary"
                  id="ssh-trust"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    sshTrustHost(host.trim())
                      .then((t) => (t.trusted ? check() : undefined))
                      .catch((e: unknown) => setError(messageOf(e)))
                      .finally(() => setBusy(false));
                  }}
                >
                  Check its key…
                </button>
              ) : null}
              {probe.auth === "unknown_name" && meant !== undefined ? (
                <button
                  type="button"
                  class="ws-btn primary"
                  id="ssh-meant"
                  disabled={busy}
                  onClick={() => {
                    setHost(meant);
                    void check(meant);
                  }}
                >
                  Use {meant}
                </button>
              ) : null}
              {probe.detail && probe.auth !== "unknown_name" ? (
                <p class="ws-faint ssh-detail">ssh: {probe.detail.replace(/^ssh:\s*/, "")}</p>
              ) : null}
              {help.fix && probe.agent !== "" ? (
                <p class="ws-faint ssh-detail">The app uses the SSH agent at {probe.agent}.</p>
              ) : null}
            </div>
          ) : null}
          {probe?.facts ? (
            <ol class="ssh-steps" id="ssh-facts">
              {factRows(probe.facts).map((row) => (
                <li key={row.name} data-state={row.state}>
                  <StepMark state={row.state} />
                  <span class="ws-pt">
                    <span class="ws-pn">{row.name}</span>
                    {row.text ? <span class="ws-ps">{row.text}</span> : null}
                  </span>
                </li>
              ))}
            </ol>
          ) : null}
          <div class="ws-ap-acts">
            <span />
            <span class="node-pair-btns">
              <button type="button" class="ws-btn" onClick={props.onCancel}>
                Cancel
              </button>
              {probe?.facts && !stop ? (
                <button
                  type="button"
                  class="ws-btn primary"
                  id="ssh-next"
                  onClick={() => setStep("connect")}
                >
                  Next
                </button>
              ) : (
                <button
                  type="submit"
                  class="ws-btn primary"
                  id="ssh-check"
                  disabled={busy || host.trim() === ""}
                >
                  {busy ? "Checking…" : probe ? "Check again" : "Check"}
                </button>
              )}
            </span>
          </div>
        </form>
      ) : step === "connect" ? (
        <form
          class="ws-ap-form"
          onSubmit={(e) => {
            e.preventDefault();
            void install();
          }}
        >
          <button
            type="button"
            class="ssh-way"
            id="ssh-way-ssh"
            data-on={transport === "ssh"}
            onClick={() => setTransport("ssh")}
          >
            <b>Through SSH (recommended)</b>
            <span class="ws-faint">
              The node listens only on the server; this app reaches it over SSH with your key. No
              port is opened, nothing to pair.
            </span>
          </button>
          <button
            type="button"
            class="ssh-way"
            id="ssh-way-address"
            data-on={transport === "address"}
            onClick={() => setTransport("address")}
          >
            <b>At an address of a private network</b>
            <span class="ws-faint">
              The node listens at an address you reach from here (a Tailscale or WireGuard address,
              a LAN), and this app pairs with it. Phones and browsers can reach it too.
            </span>
          </button>
          {transport === "address" ? (
            <>
              <div class="node-pair-two">
                <label class="ws-ap-field">
                  <span class="ws-ap-lbl">Address on the server</span>
                  <input
                    id="ssh-listen"
                    class="ws-ap-input"
                    value={listen}
                    placeholder="100.101.102.103"
                    spellcheck={false}
                    onInput={(e) => setListen((e.target as HTMLInputElement).value)}
                  />
                </label>
                <label class="ws-ap-field">
                  <span class="ws-ap-lbl">Port</span>
                  <input
                    id="ssh-port"
                    class="ws-ap-input"
                    value={port}
                    inputmode="numeric"
                    onInput={(e) => setPort((e.target as HTMLInputElement).value)}
                  />
                </label>
              </div>
              <p class="ssh-warn">
                Protect the channel to the node yourself: a private network (Tailscale, WireGuard,
                ZeroTier) or a TLS proxy. Never open the node's port to the internet without one.
              </p>
            </>
          ) : null}
          <label class="ssh-check">
            <input
              type="checkbox"
              checked={selfUpdate}
              onChange={(e) => setSelfUpdate((e.target as HTMLInputElement).checked)}
            />
            Update the node from this app's channel
          </label>
          {probe?.facts?.linger ? null : (
            <>
              <label class="ssh-check">
                <input
                  type="checkbox"
                  id="ssh-sudo"
                  checked={sudo}
                  onChange={(e) => setSudo((e.target as HTMLInputElement).checked)}
                />
                Let the app use sudo to keep the node running after logout and reboot (linger)
              </label>
              <p class={sudo ? "ws-faint ssh-note" : "ssh-warn"} id="ssh-sudo-note">
                {sudo
                  ? "The app runs one command with sudo, only if sudo asks no password: loginctl enable-linger. It never types a password; if sudo wants one, you run the command yourself in Terminal."
                  : "The app will not run sudo. Linger stays off until you turn it on yourself (one command, shown after the installation): until then the node stops when you log out, and does not start after a reboot."}
              </p>
            </>
          )}
          <div class="ws-ap-acts">
            <span />
            <span class="node-pair-btns">
              <button type="button" class="ws-btn" onClick={() => setStep("server")}>
                Back
              </button>
              <button
                type="submit"
                class="ws-btn primary"
                id="ssh-install"
                disabled={transport === "address" && (!listenOk(listen.trim()) || !portOk)}
              >
                Install…
              </button>
            </span>
          </div>
        </form>
      ) : (
        <div class="ws-ap-form">
          <ol class="ssh-steps" id="ssh-steps">
            {STEPS.filter((s) => s.step !== "pair" || transport === "address").map((s) => {
              const at = states[s.step];
              return (
                <li key={s.step} data-step={s.step} data-state={at?.state ?? "wait"}>
                  <StepMark state={at?.state ?? "wait"} />
                  <span class="ws-pt">
                    <span class="ws-pn">{s.name}</span>
                    {at && at.text !== "" && at.text !== s.name ? (
                      <span class="ws-ps">
                        {at.state === "warn" && s.step === "linger"
                          ? lingerHelp(at.text).title
                          : at.text}
                      </span>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ol>
          {log.length > 0 ? (
            <details class="ssh-log">
              <summary>Log</summary>
              <pre>{log.join("\n")}</pre>
            </details>
          ) : null}
          {installed && lingerOff !== undefined ? (
            <div class="ssh-help" id="ssh-linger" data-reason={lingerOff}>
              <b>{lingerHelp(lingerOff).title}</b>
              <p>{lingerHelp(lingerOff).text}</p>
              {lingerOff !== "no_sudo" && probe ? (
                <Command
                  host={host.trim()}
                  terminal={probe.terminal}
                  fix={{ name: "linger", command: probe.fixes.linger }}
                />
              ) : null}
            </div>
          ) : null}
          {error ? (
            <p class="bad" id="ssh-error">
              {error}
            </p>
          ) : null}
          <div class="ws-ap-acts">
            <span />
            <span class="node-pair-btns">
              {installed ? (
                <>
                  <button
                    type="button"
                    class="ws-btn"
                    id="ssh-done"
                    onClick={() => props.onInstalled(installed)}
                  >
                    Later
                  </button>
                  <button
                    type="button"
                    class="ws-btn primary"
                    id="ssh-linger-check"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      setError(undefined);
                      sshProbe(host.trim())
                        .then((p) => {
                          if (p.facts?.linger) {
                            props.onInstalled(installed);
                          } else {
                            setError("Linger is still off.");
                          }
                        })
                        .catch((e: unknown) => setError(messageOf(e)))
                        .finally(() => setBusy(false));
                    }}
                  >
                    {busy ? "Checking…" : "Check again"}
                  </button>
                </>
              ) : error ? (
                <>
                  <button type="button" class="ws-btn" onClick={() => setStep("connect")}>
                    Back
                  </button>
                  <button
                    type="button"
                    class="ws-btn primary"
                    id="ssh-retry"
                    onClick={() => void install()}
                  >
                    Try again
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  class="ws-btn"
                  onClick={() => {
                    void nodeInstallCancel();
                  }}
                >
                  Stop
                </button>
              )}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
