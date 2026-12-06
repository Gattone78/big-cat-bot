# big-cat-bot — Phase 1 bench

Desk webcam + mic → Gemini Live API → speaker, with two Home Assistant tools
(`control_entity`, `get_state`). Proves the whole loop before any Pi hardware arrives.

## Prereqs

- Node 20+
- `ffmpeg` and `ffplay` on PATH (macOS: `brew install ffmpeg`, Ubuntu: `apt install ffmpeg`, Windows: gyan.dev build)
- A Gemini API key (aistudio.google.com/apikey)
- An HA long-lived access token — create a dedicated `robot` user first so its actions are auditable

## Run

```bash
npm install
cp .env.example .env     # fill in GEMINI_API_KEY, HA_URL, HA_TOKEN
npm run entities         # prints every entity the bot may control — confirms the token works
npm start
```

**The bot's voice plays through the face page.** Open http://localhost:8787,
click once (browsers require a gesture before they'll play audio), and leave it
open. Set `AUDIO_OUT=ffplay` in `.env` to use ffplay instead.

**Headphones, or `MIC_SOURCE=face`.** The default ffmpeg mic has no echo
cancellation, so open speakers make the model hear itself and interrupt its own
turns — wear headphones. To go headphone-free, set `MIC_SOURCE=face` in `.env`:
the face page then captures the mic itself with the browser's echo canceller,
which removes the bot's voice because the same page is playing it. See
[No headphones](#no-headphones-mic_sourceface) below.

## Layout

| file | role |
|---|---|
| `src/index.js` | Gemini brain: Live session, message loop, tool dispatch, resumption/reconnect |
| `src/index-local.js` | local brain: VAD → STT → vLLM → TTS against homelab services (`npm run local`) |
| `src/vad.js` | realtime Silero VAD (ONNX, in-process) over the mic stream |
| `src/local-util.js` | WAV encoding + streaming sentence splitter for the local brain |
| `src/check-local.js` | `npm run check-local` — one trivial request to each local service |
| `src/media.js` | ffmpeg mic + webcam capture, ffplay PCM playback |
| `src/ha.js` | HA REST client + tool declarations (Gemini and OpenAI formats) / `toolHandlers` |
| `src/face-server.js` | serves the face page, broadcasts state/level/captions over WebSocket |
| `src/face-demo.js` | `npm run face` — preview the face with fake states, no keys needed |
| `face/index.html` | the face itself; open in any browser on the LAN |

In Phase 2 `media.js` moves to the Pi ("body") and the brain files + `ha.js` stay
on the Proxmox VM ("brain"); the split is already along that seam.

## The face

`npm start` also serves the face at `http://<this machine>:8787`. Open it in a
browser (full-screen it with F11). States: idle (blinks, glances), listening
(aqua, leans in), thinking (squints, during a tool call), speaking (mouth follows
the audio), offline (dim). The bot's words appear as a caption while it speaks.

The face morphs between personas to match the topic — the model picks one with
the `set_face` tool: `jasper` (default — a butler robot with glowing eyes, an
antenna and a bow tie), `pepper` (glossy white humanoid with ring eyes),
`hal9000` (red lens in a black panel — space/AI), `terminator` (chrome skull —
security/action), `r2d2` (astromech dome — Star Wars/tinkering). Each persona
maps the same states onto its own anatomy: HAL's lens breathes and flares with
the voice, the skull's jaw talks and its eyes scan, the astromech's dome
swivels to look at you while its lights flicker.

All five are 3D, drawn with three.js (an npm dependency, served by the face
server — no internet needed) on one canvas. A browser without WebGL falls back
to flat SVG versions of the four alternates, with `pepper` as the default.

Who Jasper *is* — name, character, how he talks, example exchanges — lives in
[`persona.md`](persona.md). Both brains read it at startup and put it at the
top of the system prompt, so edit it and restart to change his personality.
Set `PERSONA_FILE` in `.env` to use a different file.

He also knows the date and time: the local brain stamps it on every message,
and the Gemini brain has a `get_time` tool. Set `TZ` in `.env` if the machine's
time zone is not the house's.


The voice follows the face: Leda for jasper and pepper, Charon for hal9000, Orus for
terminator, Puck for r2d2. The Live API fixes the voice per connection, so a
face switch quietly reconnects at the end of the turn — session resumption
carries the conversation across, and the face shows "thinking" for the ~1s gap.

With `VIDEO_SOURCE=face` the eyes follow whoever is in front of the camera.
The page works this out itself from the frames it already captures: with the
browser's `FaceDetector` where there is one (the status line then says "eyes
follow faces"), otherwise by following movement ("eyes follow motion"), which
loses a person who sits still. Nothing extra is sent anywhere. With the default
`VIDEO_SOURCE=ffmpeg` the page has no camera and the eyes just wander.

Try `npm run face` first to see it cycle through states and faces without any keys
(`npm run face -- --camera` also turns on the page camera, to try the eye tracking).

Later this same page runs in Chromium kiosk mode on the Pi's display:
`chromium --kiosk --noerrdialogs http://brain.lan:8787`

## No headphones (`MIC_SOURCE=face`)

Set `MIC_SOURCE=face` in `.env` and the face page becomes the microphone too:
it captures with `getUserMedia({ echoCancellation: true })` and streams PCM
back to the brain over the same WebSocket that carries the bot's voice out.
Because the page that *plays* the bot is the page that *listens*, the
browser's echo canceller subtracts the bot's own audio from the mic — open
speakers work, barge-in stays at full sensitivity (the raised
`VAD_SPEAKING_THRESHOLD` echo guard is skipped), and headphones are optional.
Works with both brains (`npm start` and `npm run local`).

Two things to know:

- **Mic permission needs a secure context.** `http://localhost:8787` on the
  brain machine just works. Opening the face from another device over plain
  HTTP does not get a mic — either serve the page via HTTPS (e.g. a Caddy
  snippet) or launch Chromium with
  `--unsafely-treat-insecure-origin-as-secure=http://brain.lan:8787`. For the
  Phase 2 Pi kiosk add `--use-fake-ui-for-media-stream` to auto-grant the
  mic prompt:
  `chromium --kiosk --noerrdialogs --use-fake-ui-for-media-stream --unsafely-treat-insecure-origin-as-secure=http://brain.lan:8787 http://brain.lan:8787`
- **One page is the mic.** Every open face plays audio, but only the most
  recently connected page that offers a mic feeds the brain (the status
  corner shows `mic on`). The first click on the page enables sound and
  mic in one gesture.

The ffmpeg mic (`MIC_SOURCE=ffmpeg`, the default) is unchanged, and a
ReSpeaker with hardware AEC remains an alternative for Phase 2.

## Client camera (`VIDEO_SOURCE=face`)

Set `VIDEO_SOURCE=face` in `.env` and the face page becomes the eyes as well:
it opens the camera of the device it is running on, and sends a 640-wide JPEG
to the brain `VIDEO_FPS` times a second over the same WebSocket. Together
with `MIC_SOURCE=face`, the machine running the brain needs no camera, mic,
speaker or ffmpeg — a phone or tablet with the face open is the whole body.
Works with both brains.

- **Same secure-context rule as the mic**: `http://localhost:8787` works,
  another device needs the page over HTTPS. The first tap asks for the mic,
  then the camera; the status corner shows `cam on (front)`.
- **Front camera by default**, so the bot sees whoever it is talking to. Open
  the page with `?camera=rear` to use the one facing away.
- **One page is the camera** — the most recently connected page that offers
  one, like the mic. When no page is sending, the bot simply has no recent
  frame and answers without an image.
- **The page must stay in the foreground.** Mobile browsers stop the camera
  and throttle timers for a backgrounded tab or a locked screen.

`VIDEO_SOURCE=none` turns vision off entirely; the default, `ffmpeg`, reads a
webcam attached to the brain's own machine.

## Local brain (Phase 1b)

`npm run local` runs the same bot fully locally: mic → Silero VAD (in-process)
→ faster-whisper (`speaches`) → vLLM (Qwen3.6 MoE) → Chatterbox-Turbo TTS →
face. The body (`media.js`), face, and HA tools are identical to the Gemini
brain; audio and images never leave the LAN.

**GPU-VM prerequisites:** the three services in [`../deploy/`](../deploy/README.md)
running on `gpu-vm` via `nerdctl compose` (that README has the full runbook:
nerdctl install, build/start order, verification curls, systemd unit, Caddy
snippets, voice-clip setup, VRAM budget). They run as plain containers so the
whole voice stack works with only that VM powered on — but if the k8s cluster
is up, scale its vLLM to 0 first (both would claim the GPU). The brain itself
is a plain Node process on this machine — no k8s dependency.

**Env vars** (see `.env.example`): `STT_URL`, `STT_MODEL`, `LLM_URL`,
`LLM_MODEL`, `TTS_URL`, `TTS_API`, `TTS_VOICE`, `TTS_VOICE_MODE`,
`TTS_EXAGGERATION`, `VAD_SILENCE_MS` (silence that ends a turn, default 400),
`VAD_THRESHOLD`, `HISTORY_TURNS`, `PERSONA_FILE`, `TZ`, plus the usual `MIC_SOURCE` /
`AUDIO_DEVICE` / `VIDEO_DEVICE` / `VIDEO_FPS` / `FACE_PORT` / `HA_URL` /
`HA_TOKEN`.

**Run order:**

```bash
npm run check-local      # three [ ok ] lines = GPU-VM side is good
npm run local
```

Talking over the bot interrupts it (VAD speech-start aborts the in-flight LLM
stream and TTS, flushes the face audio). If open speakers make it interrupt
itself, set `BARGE_IN=off` to ignore the mic entirely while a turn is in
flight — the bot always finishes, and you speak once it's idle. After every
turn a latency line prints:
`[latency] vad=… stt=… llm_first_token=… tts_first_audio=… total=…`.

**Wake word:** the local brain only answers speech that names it — "Jasper,
turn off the kitchen lights" or "what time is it, Jasper". It never stops
listening: every utterance is still transcribed, and what is not addressed to
it is logged as `[heard] …`, left unanswered, and kept for a few minutes (the
last six utterances) so that "Jasper, what do you think?" has the room talk as
context. After it answers, the conversation stays open for `WAKE_WINDOW_S`
(default 8) seconds from the end of its voice, so follow-ups need no name; the
face shows its listening state for as long as that lasts. Each answer reopens
the window, so to end a conversation either stay quiet for that long or say
"that's all", "never mind", "thanks", "go to sleep" or "stop listening", which
closes it at once without a reply. `WAKE_WORD` is a comma-separated list — the name plus whisper's
misspellings of it (default `jasper,jaspar,jesper,casper`; add any you see in
`[heard]` lines). Set `WAKE_WORD=` (blank) to turn it off. The match is on the
transcript, so the name anywhere in a sentence wakes it, including talk *about*
Jasper. The Gemini brain (`npm start`) has no wake word.

**Seen, heard, acted on — but not said.** With a wake word the bot speaks only
to someone who addressed it. Everything else keeps running: house events
(`HA_WATCH`) and camera checks (`VISION_WATCH_S`) still reach the model, which
may act on them with the Home Assistant tools when `HA_WATCH_INSTRUCTIONS` /
`VISION_WATCH_INSTRUCTIONS` say to, and room talk does not interrupt that.
Instead of announcing, it keeps a one-line note (logged as `[noted] …` or
`[seen] …`; the last ten, up to 30 minutes old) and has them to hand the next
time it is woken: it answers "Jasper, what happened?" from them and is told to
volunteer anything urgent. Set `SPEAK_UNPROMPTED=on` to get spoken
announcements back; with no wake word that is the default. Note that a silent
bot does not announce a smoke alarm either — keep real alerts in Home
Assistant, or turn this on.

**Switching brains:** `npm start` = Gemini, `npm run local` = local. Same face,
same tools, same personas. The local brain speaks with your cloned voice
(`TTS_VOICE=<clip>.wav`, `TTS_VOICE_MODE=clone` — clips live in
`deploy/voices/`), and can give personas their own clips via
`TTS_VOICE_HAL9000=…` etc.

## Memory

The bot keeps a short list of notes that survives restarts: tell it "remember
that Sam takes his coffee black" and it calls `remember`; "forget that" calls
`forget`. It may also save a lasting fact someone mentions about themselves or
the household without being asked. The notes sit in the system prompt, so it
simply knows them next time.

They live in `memory.json` (git-ignored; `MEMORY_FILE` to move it), capped at
`MEMORY_MAX_NOTES` (default 60) notes of up to 240 characters. It is plain
JSON: `npm run memory` prints it, and you can edit or delete it by hand while
the bot is stopped. The prompt tells the bot not to store secrets (passwords,
door codes), but the file is unencrypted and anything said near the mic could
end up in it, so check it now and then. The rolling conversation itself
(`HISTORY_TURNS`) is still forgotten on restart; only the notes persist.

## Web search

With a search backend set in `.env`, the bot gets a `web_search` tool for news,
sports, anything recent and facts it is unsure of. Without one the tool is not
offered and it says it cannot look things up. Two backends:

- `SEARXNG_URL=http://<host>:8080` — your own [SearXNG](https://docs.searxng.org).
  Its JSON API is off by default: add `json` to `search.formats` in
  `settings.yml`, or every search fails with a 403.
- `BRAVE_API_KEY=…` — the Brave Search API; nothing to host.

`npm run search -- "who won the F1 race"` checks the backend and prints what
the bot would be given (the top `SEARCH_RESULTS`, default 5, trimmed to title,
snippet, site and date). Only the query text leaves the machine — never audio
or images — but with the local brain it is the one thing that does leave the
LAN. A search adds a second or two of "thinking" face before the answer.

## Home Assistant tools

`control_entity` acts on a device (on/off/toggle, brightness, thermostat
setpoint, volume, cover position, play/pause/skip, scenes and scripts) and
`get_state` reads anything — sensors, weather, people. The bot may only act
on the domains in `HA_CONTROL_DOMAINS` (default: light, switch, fan, cover,
climate, media_player, scene, script, input_boolean). Locks and alarm panels
are left out on purpose — anything the mic overhears can trigger a tool call.
Every controllable entity is listed in the system prompt with its room, so
the list is trimmed automatically: device settings (camera overlays, detection
toggles, speaker EQ switches — Home Assistant's config/diagnostic entities)
and hidden or disabled entities are dropped. `npm run entities` shows what is
left; remove more with `HA_CONTROL_EXCLUDE` (wildcards allowed) or by
narrowing `HA_CONTROL_DOMAINS`, and set `HA_CONTROL_SETTINGS=on` to bring the
settings back.

## House events (`HA_WATCH`, local brain)

Set `HA_WATCH` to the entities worth hearing about and the local brain
subscribes to Home Assistant's WebSocket API for their state changes — a door
opening, motion, a doorbell `event.*` entity firing. Each change becomes a
turn of its own on the GPU: the model either says a sentence or two about it
or answers `SKIP` and stays silent, and with `HA_WATCH_INSTRUCTIONS` set it
may also act using the tools above ("if the front door opens after 10pm, turn
on light.hallway"). Nothing is configured in Home Assistant; the bot connects
out with the same `HA_TOKEN`.

Events wait for the bot to be idle rather than interrupting a conversation,
and are dropped if they wait more than two minutes. State changes the bot
caused itself are ignored, and each entity is rate-limited by
`HA_WATCH_COOLDOWN_S`, so an instruction cannot loop on its own effect. Watch
few, meaningful entities: every event costs an LLM turn, and a chatty sensor
(power, temperature) will keep the bot busy. The Gemini brain (`npm start`)
does not subscribe to events.

## Camera watch (`VISION_WATCH_S`, local brain)

The bot looks when someone talks to it (the newest frame rides along with
what they said), when a house event fires (same), and on its own, asleep or
awake: every `VISION_WATCH_S` seconds (default 20; blank or 0 turns it off) the newest frame is reduced to a 32×24 grayscale thumbnail and
compared with the last frame the model was shown. When more than
`VISION_WATCH_THRESHOLD` percent of the picture has changed (default 4;
overall brightness drift is ignored) the frame goes to the model as a
`[Camera check]` turn:

- it acts with the Home Assistant tools, only when
  `VISION_WATCH_INSTRUCTIONS` says to ("when someone sits down at the desk and
  the office light is off, turn it on");
- it keeps a one-line note, logged as `[seen] …`, which it is handed the next
  time someone addresses it, so "Jasper, what have you seen?" has an answer;
- with `SPEAK_UNPROMPTED=on` it may instead say a sentence or two about it.

A static room costs no model calls. Checks wait for idle and never interrupt a
conversation, house events go first, and after it acts on or speaks about the
view it does not check again for `VISION_WATCH_COOLDOWN_S` (default 120) and
then takes the view as it is as the new normal (the same after it acts) — so a light it switched on
does not set it off again. Raise the threshold if `[seen]` lines appear for
nothing; lower it if it misses things.

With `VIDEO_SOURCE=face` it can only watch while a face page is open in the
foreground with the camera allowed. A camera that looks unprompted is a
different thing from one that looks when asked: frames stay on the LAN with
the local brain, but tell the people in view. The Gemini brain does not do
this.

## Adding a tool

Add a declaration to `toolDeclarations` and a matching entry in `toolHandlers`
in `src/ha.js`. Nothing else changes.

## Device selection

Defaults: macOS avfoundation index 0, Linux PulseAudio `default` + `/dev/video0`.
Windows needs explicit dshow names in `.env`. List devices with:

```
macOS:   ffmpeg -f avfoundation -list_devices true -i ""
Windows: ffmpeg -list_devices true -f dshow -i dummy
Linux:   pactl list short sources ; v4l2-ctl --list-devices
```
