/**
 * The voice of a node (`docs/voice.md`): the providers the person set up, the one talks go through, and their keys.
 *
 *   <base>/voice/settings.json      the settings of each provider and the default one (`VoiceSettings`)
 *   <base>/secrets/voice.json       the providers' keys (`VoiceSecrets`), never sent back to a window
 *   <base>/voice/recordings/        the debug records of talks, when a provider records them
 *
 * Only a person changes these, through `/v1/node/voice…` (`handler.ts`); no agent has a tool for them. A key is checked
 * with its provider when it is given and when a provider is turned on, and again at most every few minutes while the
 * settings are read, so the window shows whether it still works.
 */
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { VoiceSecrets } from "@kodel-ai/local";
import type {
  ReadinessItem,
  VoiceCatalogEntry,
  VoiceProviderPatch,
  VoiceProviderView,
  VoiceSettingsView,
} from "@kodel-ai/node-client";
import {
  decodeVoiceSettings,
  encodeVoiceSettings,
  KodelError,
  VOICE_LANGUAGE,
  type VoiceEngine,
  type VoiceProviderSettings,
  type VoiceSettings,
  voiceProviderSettingsSchema,
} from "@kodel-ai/pipeline-core";
import { type KeyCheck, VOICE_PROVIDERS, voiceKeyName, voiceProviderOf } from "./providers";

/** A check is trusted this long before the settings ask the provider again. */
const CHECK_KEEP_MS = 5 * 60_000;
const SAMPLE_TEXT = "Hello! This is how I sound when we talk about your projects.";

export type VoiceResult<T> =
  | ({ ok: true } & T)
  | { ok: false; status: number; code: string; message: string };

/** What a talk is opened with: the default provider's engine and its settings. */
export interface ActiveVoice {
  provider: string;
  engine: VoiceEngine;
  settings: VoiceProviderSettings;
}

export interface NodeVoice {
  /** The provider talks go through now, when one is set up and on: what `GET /v1/node` says. */
  summary(): { provider: string; model: string; recording?: true } | undefined;
  settings(): Promise<VoiceResult<{ settings: VoiceSettingsView }>>;
  setDefault(id: string | null): Promise<VoiceResult<{ settings: VoiceSettingsView }>>;
  save(
    id: string,
    patch: VoiceProviderPatch,
    by: string,
  ): Promise<VoiceResult<{ settings: VoiceSettingsView }>>;
  remove(id: string): Promise<VoiceResult<{ settings: VoiceSettingsView }>>;
  /** The models the provider lists for a key: the one given (not kept yet) or the one kept. */
  models(
    id: string,
    key?: string,
  ): Promise<VoiceResult<{ models: { id: string; note?: string }[] }>>;
  /** A sample of a voice, spoken with the key given (not kept yet) or the one kept. */
  sample(
    id: string,
    voice: string,
    key?: string,
  ): Promise<VoiceResult<{ audio: string; type: string }>>;
  /** The engine of the default provider, or why there is none. */
  active(): Promise<{ ok: true; voice: ActiveVoice } | { ok: false; message: string }>;
  /** The folder debug records go into. */
  readonly recordings: string;
}

export interface NodeVoiceOptions {
  base: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** After a key changed: the node's redaction takes the new value at once. */
  secretsChanged?: () => Promise<void>;
}

type Failed = { ok: false; status: number; code: string; message: string };
const fail = (status: number, code: string, message: string): Failed => ({
  ok: false,
  status,
  code,
  message,
});
type Settled = { settings: VoiceSettingsView };

export async function createNodeVoice(options: NodeVoiceOptions): Promise<NodeVoice> {
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const file = join(options.base, "voice", "settings.json");
  const recordings = join(options.base, "voice", "recordings");
  const secrets = new VoiceSecrets(options.base);
  const checks = new Map<string, { at: number; result: KeyCheck; model: string }>();

  const read = async (): Promise<VoiceSettings> => {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: {} };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new KodelError("CONFIG_INVALID", `${file} is not JSON`);
    }
    try {
      return decodeVoiceSettings(raw);
    } catch (error) {
      if (error instanceof KodelError)
        throw new KodelError(error.code, `${file}: ${error.message}`);
      throw error;
    }
  };
  const write = async (settings: VoiceSettings): Promise<void> => {
    const dir = join(file, "..");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(encodeVoiceSettings(settings), null, 2)}\n`);
    } finally {
      await handle.close();
    }
    try {
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  };
  const keyOf = async (id: string): Promise<string | undefined> =>
    (await secrets.valuesFor([voiceKeyName(id)], {}))[voiceKeyName(id)];

  // Why the settings file could not be read last, while it cannot: a change is not written over a file that is broken.
  let broken: unknown;
  let current: VoiceSettings = await read().catch((error: unknown) => {
    broken = error;
    return { providers: {} };
  });
  // Counts the settings taken from the file or kept by a change: a read that began before a change ended does not put
  // what it read over what the change kept.
  let generation = 0;
  let usable = new Set<string>();

  const refreshUsable = async () => {
    const next = new Set<string>();
    for (const [id, p] of Object.entries(current.providers)) {
      const def = voiceProviderOf(id);
      if (!p.enabled || !def?.available) continue;
      if ((await keyOf(id)) !== undefined) next.add(id);
    }
    usable = next;
  };
  await refreshUsable().catch(() => undefined);

  const check = async (id: string, force: boolean): Promise<KeyCheck | undefined> => {
    const p = current.providers[id];
    const def = voiceProviderOf(id);
    if (p === undefined || def === undefined || !def.available) return undefined;
    const kept = checks.get(id);
    if (!force && kept && kept.model === p.model && now() - kept.at < CHECK_KEEP_MS)
      return kept.result;
    const key = await keyOf(id);
    if (key === undefined) return undefined;
    const result = await def.check(key, p.model, fetcher);
    checks.set(id, { at: now(), result, model: p.model });
    return result;
  };

  const viewOf = async (id: string, p: VoiceProviderSettings): Promise<VoiceProviderView> => {
    const def = voiceProviderOf(id);
    const key = await keyOf(id);
    const checked = p.enabled && key !== undefined ? await check(id, false) : undefined;
    const state: VoiceProviderView["state"] =
      key === undefined
        ? "needs_key"
        : !p.enabled
          ? "off"
          : checked === undefined || checked.ok
            ? "working"
            : checked.refused
              ? "key_refused"
              : "unreachable";
    return {
      id,
      title: def?.title ?? id,
      enabled: p.enabled,
      model: p.model,
      voice: p.voice,
      ...(p.language === undefined ? {} : { language: p.language }),
      ...(p.limit === undefined ? {} : { limit: p.limit }),
      mic: p.mic,
      patience: p.patience,
      record: p.record,
      key: key === undefined ? { set: false } : { set: true, hint: key.slice(-4) },
      state,
      ...(checked !== undefined && !checked.ok ? { problem: checked.message } : {}),
    };
  };

  const catalog = (): VoiceCatalogEntry[] =>
    VOICE_PROVIDERS.map((p) => ({
      id: p.id,
      title: p.title,
      available: p.available,
      models: p.models,
      voices: p.voices,
      languages: p.languages,
      default_model: p.defaultModel,
      default_voice: p.defaultVoice,
      ...(p.keyUrl === undefined ? {} : { key_url: p.keyUrl }),
    }));

  const view = async (): Promise<VoiceSettingsView> => ({
    ...(current.default === undefined ? {} : { default: current.default }),
    providers: await Promise.all(Object.entries(current.providers).map(([id, p]) => viewOf(id, p))),
    catalog: catalog(),
    recordings,
  });

  const store = async (next: VoiceSettings) => {
    await write(next);
    current = next;
    generation += 1;
    await refreshUsable();
  };

  /** Errors of reading or writing as an answer: a broken file names itself. */
  const guarded = async <T extends object>(
    work: () => Promise<VoiceResult<T>>,
  ): Promise<VoiceResult<T>> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof KodelError)
        return fail(error.code === "INVALID_ARGUMENTS" ? 400 : 500, "voice_error", error.message);
      throw error;
    }
  };
  /** The settings as the file has them now; a file that cannot be read is remembered as broken, and the error thrown. */
  const reload = async () => {
    const at = generation;
    let fresh: VoiceSettings;
    try {
      fresh = await read();
    } catch (error) {
      broken = error;
      throw error;
    }
    // A read that began before a change ended would put the settings from before that change back.
    if (generation !== at) return;
    broken = undefined;
    current = fresh;
    generation += 1;
    await refreshUsable();
  };
  // The changes run one at a time: each reads the settings as the one before left them, so two devices that save at
  // once both keep their change. A file that was broken when it was read last is read again first, and while it stays
  // broken it is named and kept as it is, never written over with what this node holds in memory.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T extends object>(
    work: () => Promise<VoiceResult<T>>,
  ): Promise<VoiceResult<T>> => {
    const next = queue.then(() =>
      guarded(async () => {
        if (broken !== undefined) await reload();
        return await work();
      }),
    );
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    recordings,
    summary() {
      const id = current.default;
      if (id === undefined || !usable.has(id)) return undefined;
      const p = current.providers[id];
      if (p === undefined) return undefined;
      return { provider: id, model: p.model, ...(p.record ? { recording: true as const } : {}) };
    },
    settings: () =>
      guarded<Settled>(async () => {
        // Not in the queue of changes, so a read never waits for a key's check.
        await reload();
        return { ok: true, settings: await view() };
      }),
    setDefault: (id) =>
      serial<Settled>(async () => {
        if (id !== null && current.providers[id] === undefined) {
          return fail(404, "voice_provider_not_found", `This node has no voice provider ${id}.`);
        }
        const { default: _old, ...rest } = current;
        await store(id === null ? rest : { ...rest, default: id });
        return { ok: true, settings: await view() };
      }),
    save: (id, patch, by) =>
      serial<Settled>(async () => {
        const def = voiceProviderOf(id);
        if (def === undefined)
          return fail(404, "voice_provider_not_found", `kodel knows no voice provider ${id}.`);
        if (!def.available)
          return fail(400, "voice_provider_unavailable", `${def.title} is not supported yet.`);
        const before = current.providers[id];
        const merged: Record<string, unknown> = {
          enabled: patch.enabled ?? before?.enabled ?? true,
          model: patch.model ?? before?.model ?? def.defaultModel,
          voice: patch.voice ?? before?.voice ?? def.defaultVoice,
          mic: patch.mic ?? before?.mic ?? "far",
          patience: patch.patience ?? before?.patience ?? "patient",
          record: patch.record ?? before?.record ?? false,
        };
        const language = patch.language === undefined ? before?.language : patch.language;
        if (language !== null && language !== undefined) merged.language = language;
        const limit = patch.limit === undefined ? before?.limit : patch.limit;
        if (limit !== null && limit !== undefined) merged.limit = limit;
        if (
          typeof merged.language === "string" &&
          (!VOICE_LANGUAGE.test(merged.language) || !def.languages.includes(merged.language))
        ) {
          return fail(
            400,
            "bad_request",
            "Give the language as a code of two or three letters, such as ru.",
          );
        }
        if (!def.voices.includes(String(merged.voice))) {
          return fail(400, "bad_request", `${def.title} has no voice ${String(merged.voice)}.`);
        }
        const parsed = voiceProviderSettingsSchema.safeParse(merged);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          return fail(
            400,
            "bad_request",
            `The settings of ${def.title} cannot be kept: ${issue?.path.join(".") ?? ""} ${issue?.message ?? ""}`.trim(),
          );
        }
        const settings = parsed.data as VoiceProviderSettings;
        const key = patch.key?.trim();
        if (key !== undefined) {
          if (key === "") return fail(400, "bad_request", "Paste the key.");
          // A new key is checked before it is kept: a wrong one is said next to the field and never stored.
          const result = await def.check(key, settings.model, fetcher);
          if (!result.ok && result.refused) return fail(400, "voice_key_refused", result.message);
          await secrets.set(voiceKeyName(id), { value: key, by, at: now() });
          checks.set(id, { at: now(), result, model: settings.model });
          await options.secretsChanged?.();
        } else if (before === undefined && (await keyOf(id)) === undefined) {
          return fail(400, "bad_request", `Paste the key of ${def.title}.`);
        }
        const providers = { ...current.providers, [id]: settings };
        const first =
          current.default === undefined || current.providers[current.default] === undefined;
        await store({ ...current, providers, ...(first ? { default: id } : {}) });
        if (key === undefined && (patch.enabled === true || patch.model !== undefined))
          await check(id, true);
        return { ok: true, settings: await view() };
      }),
    remove: (id) =>
      serial<Settled>(async () => {
        if (current.providers[id] === undefined) {
          return fail(404, "voice_provider_not_found", `This node has no voice provider ${id}.`);
        }
        const { [id]: _gone, ...providers } = current.providers;
        const { default: was, ...rest } = current;
        await store({
          ...rest,
          providers,
          ...(was !== undefined && was !== id ? { default: was } : {}),
        });
        await secrets.remove(voiceKeyName(id));
        checks.delete(id);
        await options.secretsChanged?.();
        return { ok: true, settings: await view() };
      }),
    models: (id, given) =>
      guarded<{ models: { id: string; note?: string }[] }>(async () => {
        const def = voiceProviderOf(id);
        if (def === undefined || !def.available)
          return fail(404, "voice_provider_not_found", `kodel knows no voice provider ${id}.`);
        const key = given?.trim() || (await keyOf(id));
        if (key === undefined) return fail(400, "bad_request", `Paste the key of ${def.title}.`);
        const listed = await def.listModels(key, fetcher);
        if (!listed.ok) {
          return fail(
            listed.refused ? 400 : 502,
            listed.refused ? "voice_key_refused" : "voice_unreachable",
            listed.message,
          );
        }
        return { ok: true, models: listed.models };
      }),
    sample: (id, voice, given) =>
      guarded<{ audio: string; type: string }>(async () => {
        const def = voiceProviderOf(id);
        if (def === undefined || !def.available)
          return fail(404, "voice_provider_not_found", `kodel knows no voice provider ${id}.`);
        if (!def.voices.includes(voice))
          return fail(400, "bad_request", `${def.title} has no voice ${voice}.`);
        const key = given?.trim() || (await keyOf(id));
        if (key === undefined)
          return fail(400, "bad_request", `Paste the key of ${def.title} first.`);
        try {
          const audio = await def.sample(key, voice, SAMPLE_TEXT, fetcher);
          return { ok: true, audio: Buffer.from(audio).toString("base64"), type: "audio/mpeg" };
        } catch (error) {
          return fail(
            502,
            "voice_sample_failed",
            error instanceof Error ? error.message : String(error),
          );
        }
      }),
    async active() {
      const id = current.default;
      if (id === undefined) {
        return {
          ok: false,
          message: "Voice isn't set up: add a voice provider in the node's settings.",
        };
      }
      const p = current.providers[id];
      const def = voiceProviderOf(id);
      if (p === undefined || def === undefined || !def.available) {
        return {
          ok: false,
          message: "The default voice provider is gone: choose another in the node's settings.",
        };
      }
      if (!p.enabled)
        return { ok: false, message: `${def.title} is turned off in the node's settings.` };
      const key = await keyOf(id);
      if (key === undefined)
        return { ok: false, message: `${def.title} has no key: paste it in the node's settings.` };
      return { ok: true, voice: { provider: id, engine: def.engine(key, p), settings: p } };
    },
  };
}

/** The line of the node's readiness about its voice: the default provider and whether its key works. */
export function voiceReadiness(settings: VoiceSettingsView | undefined): ReadinessItem {
  const base = { id: "voice", label: "Voice of the manager" } as const;
  if (settings === undefined) {
    return {
      ...base,
      state: "unknown",
      value: "its settings could not be read",
      fix: "open Settings → Voice",
    };
  }
  const p = settings.providers.find((one) => one.id === settings.default);
  if (p === undefined) {
    return {
      ...base,
      state: "off",
      value: "not set up",
      fix: "add a voice provider in Settings → Voice",
    };
  }
  const value = `${p.title} · ${p.model}`;
  switch (p.state) {
    case "working":
      return { ...base, state: "ok", value };
    case "off":
      return {
        ...base,
        state: "off",
        value: `${value} · turned off`,
        fix: "turn it on in Settings → Voice",
      };
    case "needs_key":
      return {
        ...base,
        state: "problem",
        value: `${value} · no key`,
        fix: "paste the key in Settings → Voice",
      };
    case "key_refused":
      return {
        ...base,
        state: "problem",
        value: `${value} · ${p.problem ?? "the key was refused"}`,
        fix: "replace the key in Settings → Voice",
      };
    case "unreachable":
      return {
        ...base,
        state: "unknown",
        value: `${value} · ${p.problem ?? "the provider could not be reached"}`,
        fix: "check the node's connection to the provider",
      };
  }
}
