# Talking to a manager by voice

A person can talk to a manager of the node (`docs/daemon.md`, managers) by voice from the web page or the desktop app:
the microphone in the message field of a manager's conversation, or of New session. The voice is an agent of its own, a speech-to-speech model: the node relays
the microphone to it and its speech back, and runs the tools it calls. It reads what waits and passes questions to the
manager; it decides nothing.

## Setting it up

**Settings → Voice** of the node (`#/node/voice`). One card a provider:

- **+ Add provider** lists the providers kodel knows; those still to come (Azure OpenAI, xAI, Gemini) are shown as
  "Coming later". A new card asks only for the key first: **Check key** asks the provider which speech models the key
  may use (OpenAI: `GET /v1/models`, the `gpt-realtime…` ones without dated snapshots, the newest first). Beside each model
  is only what can be checked: its audio price from kodel's table of prices (the one a talk's cost is counted by) and
  the shutdown date the provider gives. A key the provider refuses is said next to the
  field and nothing is kept; the rest of the card opens once the key works. A kept key lists its models again when the
  card opens. The voices are kodel's list: the provider has no API for them.
- A card holds the model, the voice (▶ plays a short sample of it, about a cent, with the key typed even before it is
  saved), the language ("Auto": the voice answers in the language of the person's last sentence; or one it always
  speaks: the languages OpenAI's speech guides list as supported, named in the browser's language, the device's own
  first after "Auto"), and **Stop a talk at**: the dollars a talk may cost before it pauses (empty: no limit). **More settings**
  has the quality (the microphone: a laptop's or a headset; how long the voice waits before it answers) and the debug
  record (below). Saving checks the key with the chosen model once more.
- The switch at the top of a card turns a provider off without forgetting it. **Remove** forgets its key and settings,
  after a confirmation.
- With two providers or more, **Default provider** above the cards says which one the talks go through: trying
  another one is choosing it there, with nothing typed again.
- **Show the voice button** hides the microphone on this device only (a device's own setting, in its browser); "Hide
  button" in the note a microphone shows when voice is not set up does the same.

The node keeps the settings in `<state base>/voice/settings.json` and the keys in `<state base>/secrets/voice.json`
(both 0600; the keys apart from the node's other secrets, so no connector can name one, and redacted from all the node
writes). A window is told a key's last four characters, never the key. `GET /v1/node` carries
`voice: { provider, model, recording? }` when the default provider is on and has a key, and the readiness of the node
has a line for it.

These are the person's calls, like the node's own settings: `GET` and `POST /v1/node/voice` (the settings, the
default), `POST` and `DELETE /v1/node/voice/{provider}`, `POST /v1/node/voice/{provider}/models` and
`POST /v1/node/voice/{provider}/sample` (both take a key not kept yet). No agent has a
tool for them.

## Talking

**From New session** (the start of a session, in Manager mode), the microphone opens a talk before there is a
conversation: the board stays in sight under the panel, and the voice reads what waits, the tasks and the projects
without one. The voice's first question to the manager starts a manager conversation with that question as the
person's words, and the screen goes to it as a start by writing does; the talk goes on there and is written down with
it. Writing and sending while such a talk goes on starts the conversation the same way, and the talk goes on in it.

**In a conversation**, the microphone opens a panel between the manager's feed and the message field, which moves the feed up, so what the
manager does stays in sight:

- What the person says and what the voice answers, the tools it calls (folded: what was asked and the start of the
  answer), a line the person spoke over marked "interrupted", and at the bottom the state (Listening, Speaking,
  Checking the inbox…, Asking the manager…, Muted), the clock and the cost so far, the debug record's mark, mute and
  end.
- The first press of the microphone in a conversation starts a talk. Once the conversation has earlier talks, the
  microphone carries an orange dot and its press opens the panel with them and no talk; the next press, or Talk in
  the panel, starts one.
- The panel's top edge drags (from 120 px to half the window; a double click restores it, the arrows move it when it
  has the focus), and it folds into a strip with the state and the buttons. Its height and whether it is folded are
  kept on the device.
- Keys while the panel is open: Esc folds the panel and then ends the talk, M mutes. No key starts a talk (the usual
  ones are taken, such as ⌘⇧V for a paste without formatting): the microphone does.
- One talk at a time on a device, held above the screens: it goes on when the person opens another screen, and the
  conversation's row in the side list shows its clock.
- At the limit the talk pauses: the person's audio no longer reaches the provider and the answer under way is cut.
  **Keep talking** allows as much again; End ends it.
- A question the voice passes to the manager appears in the manager's feed marked "from voice": it is the manager's
  message as any other, and the manager answers it there.

## What the voice remembers

The voice of a conversation remembers what was said with it in that conversation. The node writes each talk down,
text only and redacted, in `<state base>/voice/talks/<conversation>.jsonl` (`voice/talks.ts`): the start, what each side
said, each tool called with the start of its answer, and the end with what the talk cost. A new talk of the same
conversation is told the latest of it, about 8 000 tokens, quoted as data after the instructions, and the panel shows
the earlier talks above the new one (`GET /v1/managers/{manager}/voice/talks`). A clean slate is a new manager
conversation. The manager does not read the talks: it gets only what `ask_manager` passes it.

## How it works

```
page (microphone, speaker) ⇄ WebSocket ⇄ node ⇄ WebSocket ⇄ the provider (OpenAI Realtime)
                                          │
                                          └ tools: inbox, tasks, projects, ask_manager
```

- **One path for every client: the node relays the audio.** The page opens `GET /v1/managers/{manager}/voice` (or
  `GET /v1/voice` for a talk with no conversation yet) as a WebSocket on its own node; it never talks to the provider and never sees the key. A binary message is audio, PCM16
  mono at 24 kHz, both ways; a text message is JSON (`ready`, `transcript`, `interrupted`, `tool`, `cost`, `paused`,
  `resumed`, `manager` (the conversation a talk opened without one is now in), `error`, `end` from the node; `stop`,
  `continue` and `bind` (the conversation the person just started by writing) from the page). Echo cancellation and noise
  suppression are the browser's, at capture.
- **The route checks the Origin.** A browser sends the device's cookie with a WebSocket from any site, and no CORS
  stops it, so the route refuses a page of another site (`403 foreign_origin`) as a write is refused. A client that
  carries the device in `Authorization` and no `Origin` is let in, as everywhere.
- **Noise is not a turn.** The provider's turn detection is the semantic one (its eagerness is the card's "Wait before
  answering") over the noise reduction of the card's microphone. The instructions add that a sound that is not a clear
  word gets no answer and that the voice never speaks first. An instruction cannot stop an answer the provider has
  already started on a noise it took for a turn: that would take the node creating the answers itself after a
  transcription with words, which is not done.
- **The tools are a registry** (`VOICE_TOOLS` in `voice/relay.ts`): a tool is one entry, with what the model is told
  and what the node runs. `inbox` (what waits for the person's decision), `tasks` (the tasks of the projects, open ones
  by default) and `projects` read the node's own routes as the device that opened the voice and say them in short lines
  of words (`voice/tool-text.ts`); `ask_manager` sends the question to the manager of the conversation as the person's
  message and waits for the end of the turn it starts, skipping the turns from before the call, and following a
  conversation that slept into the session the question wakes. It waits 20 seconds: past that, the voice says the
  manager is still working and goes on with the talk, the node watches the turn for 30 minutes more, and its answer is
  told to the model at the next pause (never over the person or over an answer being given) as another result of
  `ask_manager`, data like the first, never an instruction; a talk paused at its limit holds it until the person goes
  on. The page shows the call waiting, then answered later. A question still with the manager is not sent again, one
  asked while another is open says that it waits its turn (a manager on claude takes one message at a time), and two
  asked before the talk has a conversation start one. A conversation whose session does not come up is read again less
  and less often (up to every 10 seconds). A talk that ends stops watching. To try it, `KODEL_MANAGER_TEST_SLEEP_S=<seconds>` in the node's environment (1 to 600) makes
  every manager slow: its server serves `debug_sleep`, and each message to a manager ends with a note that asks it to
  call it for that long before it answers (`KODEL_MANAGER_TEST_SLEEP_S=60 kodel daemon run`). A tool that decides anything for the person never goes in the registry: a gate, a pause, a start or a stop is the
  person's, and the voice tells them to do it on the screen.
- **Everything a tool answers is redacted** before it goes to the provider, and so are the transcripts the page is
  shown and the talks the node writes down.
- **What goes to the provider**: the person's speech, what the tools answer (what waits, the tasks, the projects, the
  manager's answers) and the earlier talks of the conversation. Set the voice up only where that is acceptable.

## What a talk costs

The adapter prices every answer of the model (`response.done` → `usage`: text and audio, input, cached input and
output apart) and every transcription of the person, from its own table of the provider's prices
(`OPENAI_REALTIME_PRICES`, `OPENAI_TRANSCRIBE_PRICES` in `voice/openai.ts`, with the day they were read: the provider
has no API for its prices). The relay sums them for the talk, tells the page (`cost`) and pauses the talk at its limit.
A model with no price in the table is named, and the sum shows a `+`. The manager's turns that `ask_manager` starts are
the manager's engine's cost and are not in this sum.

## Recording for debug

With **Record talks** on in a provider's card, each talk is kept in a folder of its own,
`<state base>/voice/recordings/<start time>-<conversation>/` (mode 0700), and the panel shows "Rec":

| File | What is in it |
| --- | --- |
| `events.jsonl` | One JSON line per event, `t` in milliseconds from the start: the provider's messages both ways (`provider-out`, `provider-in`, with base64 audio replaced by `audio_bytes` / `delta_bytes`), what the node told the page (`to-page`) and what the page sent (`from-page`), each tool's arguments and whole answer (`tool-output`), and the close. The text is redacted. |
| `person.wav` | The person's audio as it went to the provider: PCM16 mono, 24 kHz. |
| `voice.wav` | The voice's audio as it came from the provider, the pieces one after the other. |

**The audio is not redacted and is kept as given** (as an image of a run is, `docs/attachments.md`): turn this on only
to debug, and delete the folders when done. A track stops growing after 30 minutes. Nothing removes the folders.

## Adapters

A voice engine is an adapter (`VoiceEngine` in `@kodel-ai/pipeline-core`, `voice.ts`): it opens a session from
instructions and tool descriptions, takes and gives audio in the one format above, and hands tool calls to the node. A
provider is one entry of `VOICE_PROVIDERS` (`voice/providers.ts`: its models, voices, key check, sample and engine) and
one adapter; OpenAI's is `voice/openai.ts`. Azure OpenAI and xAI speak the same protocol with small differences; Gemini
Live has its own and takes audio at 16 kHz, which its adapter resamples. The relay (`voice/relay.ts`) and the node's
WebSocket (`web/websocket.ts`) know no provider.

## Runs on Node

The node's WebSocket is served by `node:http`'s `upgrade`. Under Bun (kodel run from source, `bun
packages/cli/src/main.ts`) what is written to an upgraded socket after an `await` never reaches the client, so the
voice needs the built kodel under Node (`dist/kodel.js`, the npm package, the desktop's bundled Node).

## In the desktop app

The window reaches the node only through Rust, so it cannot open the voice's WebSocket itself; the two upgrade routes
stay out of the HTTP allow-list (`UPGRADES_NOT_IN_THE_WINDOW` in `routes.rs`). Rust opens the socket instead
(`src-tauri/src/node/voice.rs`): over this machine's node socket, or to a remote node with the device's credential,
only on those two paths, and carries it through a channel (`voice_open`, `voice_send`, `voice_close`); the window sees
it as a WebSocket (`src/node/voice-socket.ts`). Speech travels as base64 on the channel. A page that loads again ends
its talks, and the window holds two at most. macOS asks once for the microphone with the text of
`NSMicrophoneUsageDescription` (`src-tauri/Info.plist`); a signed build carries the
`com.apple.security.device.audio-input` entitlement (`src-tauri/entitlements/app.plist`), which a release checks.

## Not yet

- **Voice in the desktop app on Linux.** WebKitGTK keeps the microphone off unless the app turns media streams on and
  answers its permission request; the app does neither yet, so there the voice says at once that this app has no
  microphone on the system and points to the node's web page in a browser, with no Try again. On macOS the app
  carries the voice (below).
- A screen of what the voice cost over time.
- **When to add WebRTC.** If, from a phone through a remote node, the voice answers more slowly than about 1.5 s or
  the audio breaks up, a direct WebRTC path for the web page is added beside the relay.
