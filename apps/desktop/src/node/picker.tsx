/** @jsxImportSource preact */
/**
 * Pairing a remote node: the screen that pairs it with its address and a code of `kodel web pair` shown on that
 * machine, and the section of its settings that forgets it. The switch of nodes is `node/menu.ts`.
 * Rust redeems the code and keeps the device's credential (`src-tauri/src/node/remote.rs`); nothing here holds it.
 */
import { Icon } from "@kodel-ai/ui";
import { useState } from "preact/hooks";
import { type CommandError, isCommandError, type NodeEntry, type NodesAnswer } from "../bridge.ts";

/** The last section of a remote node's settings: the app forgets it (its credential), after a question. */
export function NodeForget(props: { node: NodeEntry; onForget(id: string): Promise<void> }) {
  const { node } = props;
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | undefined>();
  return (
    <section class="ws-set-sec node-forget-sec">
      <h2 class="ws-set-h ws-rd-title">This app</h2>
      {asking ? (
        <div class="node-forget" id="node-forget">
          {node.kind === "ssh" ? (
            <p>
              Forget <b>{node.name}</b> ({node.address.replace(/^ssh:\/\//, "")})? This app stops
              its SSH connection to it. The node goes on running on the server.
            </p>
          ) : (
            <p>
              Forget <b>{node.name}</b> ({node.address})? This app removes its credential. The
              device stays paired there until a person runs{" "}
              <code>kodel web revoke {node.device ?? "<device>"}</code> on that machine.
            </p>
          )}
          {error ? <p class="ws-bad">{error}</p> : null}
          <div class="node-forget-btns">
            <button type="button" class="ws-btn" onClick={() => setAsking(false)}>
              Keep it
            </button>
            <button
              type="button"
              class="ws-btn danger"
              id="node-forget-yes"
              onClick={() => {
                props
                  .onForget(node.id)
                  .then(() => {
                    location.hash = "#/";
                  })
                  .catch((e: unknown) => setError(messageOf(e)));
              }}
            >
              Forget it
            </button>
          </div>
        </div>
      ) : (
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Forget this node</span>
          </div>
          <button
            type="button"
            class="ws-btn danger"
            id="node-forget-ask"
            onClick={() => {
              setError(undefined);
              setAsking(true);
            }}
          >
            Forget…
          </button>
        </div>
      )}
    </section>
  );
}

const messageOf = (e: unknown): string =>
  isCommandError(e) ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);

/**
 * The link `kodel web pair` prints (`http://host:port/#pair=<code>`), pasted whole: its address and its code. Over a
 * tunnel the address is the server's own; the person changes the port then.
 */
export function splitPairLink(text: string): { address: string; code: string } | undefined {
  const m = /^\s*(https?:\/\/[^/#\s]+)\/?#pair=([^&\s]+)\s*$/.exec(text);
  return m?.[1] && m[2] ? { address: m[1], code: m[2] } : undefined;
}

/** The words of a failed pairing, by the shell's code. */
export function pairError(e: unknown): string {
  const error: CommandError = isCommandError(e) ? e : { code: "BRIDGE_ERROR", message: String(e) };
  switch (error.code) {
    case "BAD_NODE_ADDRESS":
      return error.message;
    case "NODE_PAIR_REFUSED":
      return `The node did not take the code. ${error.message.replace(/^the node did not pair this app \([^)]*\): /, "")}`;
    case "NODE_UNREACHABLE":
    case "NODE_TIMEOUT":
      return `Nothing answers at that address: ${error.message}`;
    case "NODE_BAD_ANSWER":
      return `That address does not answer as a Kodel node: ${error.message}`;
    default:
      return `${error.code}: ${error.message}`;
  }
}

export function PairScreen(props: {
  pair(address: string, code: string, name?: string): Promise<NodesAnswer>;
  onPaired(list: NodesAnswer): void;
  onCancel(): void;
  /** The strip that moves the window (macOS). */
  drag: boolean;
  /** Shown in the middle of the workspace, beside its left column, rather than over the whole window. */
  embedded?: boolean;
}) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [copied, setCopied] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      props.onPaired(await props.pair(address.trim(), code.trim(), name.trim() || undefined));
    } catch (err) {
      setError(pairError(err));
    } finally {
      setBusy(false);
    }
  };
  const value = (set: (v: string) => void) => (e: Event) => {
    const text = (e.target as HTMLInputElement).value;
    const link = splitPairLink(text);
    if (link) {
      setCode(link.code);
      setAddress((old) => (set === setAddress || old.trim() === "" ? link.address : old));
    } else set(text);
  };
  return (
    <div class={props.embedded ? "node-pair-place" : "ws-solo ws-ap-place"} data-tauri-drag-region>
      {props.drag && !props.embedded ? <div class="desktop-drag" data-tauri-drag-region /> : null}
      <form class="ws-ap node-pair" id="node-pair" onSubmit={(e) => void submit(e)}>
        <div class="ws-ap-top">
          <h1>Connect a remote node</h1>
        </div>
        <div class="node-pair-step">
          <span class="ws-ap-lbl">1. On that machine, run</span>
          <div class="node-pair-cmd">
            <code>
              <span class="node-pair-prompt">$</span> kodel web pair
            </code>
            <button
              type="button"
              class="node-pair-copy"
              id="node-pair-copy"
              onClick={() => {
                void navigator.clipboard?.writeText("kodel web pair").then(() => setCopied(true));
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <span class="ws-ap-lbl">
            2. Paste the link it prints, or enter the address and the code. The code works once, for
            five minutes.
          </span>
        </div>
        <label class="ws-ap-field">
          <span class="ws-ap-lbl">Address</span>
          <input
            id="node-pair-address"
            class="ws-ap-input"
            value={address}
            placeholder="https://build-box.example.com, or the pairing link"
            autocomplete="off"
            spellcheck={false}
            onInput={value(setAddress)}
          />
          <span class="ws-faint node-pair-hint">
            https://, or http:// on a local network or Tailscale only. Through an SSH tunnel, use
            the tunnel's port on this computer.
          </span>
        </label>
        <div class="node-pair-two">
          <label class="ws-ap-field">
            <span class="ws-ap-lbl">Pairing code</span>
            <input
              id="node-pair-code"
              class="ws-ap-input"
              value={code}
              placeholder="from kodel web pair"
              autocomplete="off"
              spellcheck={false}
              onInput={value(setCode)}
            />
          </label>
          <label class="ws-ap-field">
            <span class="ws-ap-lbl">Name in this app</span>
            <input
              id="node-pair-name"
              class="ws-ap-input"
              value={name}
              placeholder="optional"
              onInput={value(setName)}
            />
          </label>
        </div>
        {error ? (
          <p class="bad" id="node-pair-error">
            {error}
          </p>
        ) : null}
        <div class="ws-ap-acts">
          <span class="ws-faint node-pair-hint">
            Unpaired there with <code>kodel web revoke</code>.
          </span>
          <span class="node-pair-btns">
            <button type="button" class="ws-btn" id="node-pair-cancel" onClick={props.onCancel}>
              Cancel
            </button>
            <button
              type="submit"
              class="ws-btn primary"
              id="node-pair-submit"
              disabled={busy || address.trim() === "" || code.trim() === ""}
            >
              {busy ? "Pairing…" : "Pair"}
            </button>
          </span>
        </div>
      </form>
    </div>
  );
}
