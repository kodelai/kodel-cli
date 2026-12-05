/** @jsxImportSource preact */
/**
 * The nodes of the window: the list in the left column (this machine's node and the remote ones the app paired), and
 * the screen that pairs a new remote node with its address and a code of `kodel web pair` shown on that machine.
 * Rust redeems the code and keeps the device's credential (`src-tauri/src/node/remote.rs`); nothing here holds it.
 */
import { useState } from "preact/hooks";
import { type CommandError, isCommandError, type NodesAnswer } from "../bridge.ts";

export function NodePicker(props: {
  list: NodesAnswer;
  /** Whether the open node's stream is up. */
  live: boolean;
  onChoose(id: string): void;
  onAdd(): void;
  onForget(id: string): Promise<void>;
}) {
  const { list, live } = props;
  const [forgetting, setForgetting] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const asked = list.nodes.find((n) => n.id === forgetting);
  return (
    <div class="node-picker" id="node-picker">
      {list.nodes.map((node) => {
        const open = node.id === list.current;
        return (
          <div
            key={node.id}
            class="ws-node node-pick"
            data-node={node.id}
            data-kind={node.kind}
            aria-current={open}
            data-live={open ? live : undefined}
          >
            <button
              type="button"
              class="node-pick-open"
              title={node.address}
              onClick={() => props.onChoose(node.id)}
            >
              <span class={`ws-dot ${open ? (live ? "d-done" : "d-fail") : "d-off"}`} />
              <b>{node.name}</b>
              <span class="ws-sp" />
              <span class="ws-faint">
                {open ? (live ? "live" : "offline") : node.kind === "remote" ? "remote" : ""}
              </span>
            </button>
            {node.kind === "remote" ? (
              <button
                type="button"
                class="node-pick-forget"
                title={`Forget ${node.name}`}
                aria-label={`Forget ${node.name}`}
                onClick={() => {
                  setError(undefined);
                  setForgetting(node.id);
                }}
              >
                ×
              </button>
            ) : null}
          </div>
        );
      })}
      {asked ? (
        <div class="node-forget" id="node-forget">
          <p>
            Forget <b>{asked.name}</b> ({asked.address})? This app removes its credential. The
            device stays paired there until a person runs{" "}
            <code>kodel web revoke {asked.device ?? "<device>"}</code> on that machine.
          </p>
          {error ? <p class="bad">{error}</p> : null}
          <button
            type="button"
            class="btn danger"
            id="node-forget-yes"
            onClick={() => {
              props
                .onForget(asked.id)
                .then(() => setForgetting(undefined))
                .catch((e: unknown) => setError(messageOf(e)));
            }}
          >
            Forget it
          </button>{" "}
          <button type="button" class="btn" onClick={() => setForgetting(undefined)}>
            Keep it
          </button>
        </div>
      ) : null}
      <button type="button" class="btn node-add" id="node-add" onClick={props.onAdd}>
        Add a remote node…
      </button>
    </div>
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
    <div class="ws-solo ws-ap-place" data-tauri-drag-region>
      {props.drag ? <div class="desktop-drag" data-tauri-drag-region /> : null}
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
