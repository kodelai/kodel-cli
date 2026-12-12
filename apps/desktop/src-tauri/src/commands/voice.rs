//! `voice_open`, `voice_send` and `voice_close`: the voice of a manager conversation (`docs/voice.md`), a WebSocket
//! of the node that Rust opens and carries ([`crate::node::voice`]). `open` answers once the node took the upgrade,
//! with the voice's id; the node's messages follow on the channel (text as it is, speech as base64) and one `closed`
//! last. The window sends text or base64 audio with `send` and ends the voice with `close`.

use tauri::State;
use tauri::ipc::Channel;
use tokio::sync::mpsc;

use crate::error::{CommandError, NODE_REQUEST_INVALID};
use crate::node::Node;
use crate::node::voice::{self, Outgoing, VoiceMessage, Voices};

/// The largest message the window sends: one piece of the microphone, or an event of the page.
pub const MAX_SEND: usize = 256 * 1024;

#[tauri::command]
pub async fn voice_open<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    state: State<'_, Node>,
    voices: State<'_, Voices>,
    node: Option<String>,
    path: String,
    channel: Channel<VoiceMessage>,
) -> Result<u32, CommandError> {
    let target = state.target(node.as_deref()).await?;
    let window = webview.label().to_owned();
    let id = voices.reserve(&window)?;
    let io = voice::connect(&target, &path).await?;
    let (send, outgoing) = mpsc::unbounded_channel();
    let pongs = send.clone();
    let task = tokio::spawn(voice::carry(io, outgoing, pongs, move |message| {
        let _ = channel.send(message);
    }));
    voices.insert(&window, id, send, task.abort_handle())?;
    Ok(id)
}

#[tauri::command]
pub fn voice_send(
    voices: State<'_, Voices>,
    id: u32,
    text: Option<String>,
    audio: Option<String>,
) -> Result<(), CommandError> {
    let invalid = |why: &str| CommandError::new(NODE_REQUEST_INVALID, why.to_string());
    let message = match (text, audio) {
        (Some(text), None) if text.len() <= MAX_SEND => Outgoing::Text(text),
        (None, Some(audio)) if audio.len() <= MAX_SEND => Outgoing::Binary(
            voice::base64_decode(&audio).ok_or_else(|| invalid("the audio is not base64"))?,
        ),
        (Some(_), Some(_)) | (None, None) => return Err(invalid("send text or audio")),
        _ => return Err(invalid("the message is too big")),
    };
    voices.send(id, message)
}

#[tauri::command]
pub fn voice_close(voices: State<'_, Voices>, id: u32) -> Result<(), CommandError> {
    voices.close(id)
}
