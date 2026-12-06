# big-cat-bot — Perception Triggers (design notes)

Status: **step 2 (vision trigger) is built** — `VISION_WATCH_S`, see "Camera
watch" in the bench README; it also attaches the bot's own camera frame to
house events. Steps 1, 3 and 4 are not built. This records how to make the bot react to what it sees
and hears on its own, and trigger things in Home Assistant as a result, so the
work can be picked up later without rediscovering the shape of it.

## Context

Today the local brain (`big-cat-bench/src/index-local.js`) starts a turn in
exactly two ways:

- **Someone speaks.** Mic → Silero VAD → whisper → `respond(..., live=true)`.
  There is no wake word, so every utterance is a turn. The latest camera frame
  is attached only if it is less than 15 seconds old (`latestJpeg`).
- **A watched Home Assistant entity changes** (`HA_WATCH`). `watchEvents()` in
  `src/ha.js` pushes into `eventQueue`; `pumpEvents()` drains it when the bot is
  idle; `handleHouseEvents()` runs `respond(..., live=false)`.

The second path is the one to build on. It already has everything a
self-initiated trigger needs:

- a queue that waits for idle and never interrupts a conversation,
- stale-event dropping (`EVENT_MAX_AGE_MS`),
- a reply that is held until complete, so `SKIP` is never spoken (`isSkip`),
- tool access, gated by standing instructions (`eventPrompt()`),
- memory of what it said (`remember()`), so "what was that?" has an answer.

**Design rule: every new trigger is another producer for that queue.** Do not
add a second turn loop. A trigger's only job is to decide *when* to enqueue and
*what text (and image)* to enqueue.

What the bot cannot do today:

- It never looks unless spoken to.
- It cannot hear non-speech sound: the VAD passes speech only and whisper
  transcribes words only.
- It can act on the house (`control_entity`) but cannot raise a named event for
  Home Assistant automations to react to.

## Recommended order

Each step is useful alone; later steps do not depend on earlier ones except
where noted.

### 1. Camera sound detections via `HA_WATCH` — config only, no code

UniFi Protect already exposes per-camera detections as Home Assistant
entities: baby cry, barking, glass break, smoke alarm, CO alarm, car alarm,
car horn, siren, speaking. Adding the ones that matter to `HA_WATCH` gives the
bot house-wide "hearing" with the existing code.

```
HA_WATCH=...,binary_sensor.*_glass_break_detected,binary_sensor.*_smoke_alarm_detected
HA_WATCH_INSTRUCTIONS="... If a smoke or CO alarm is detected, say so clearly and where."
```

Check the exact entity ids with the Home Assistant entity list first; names
vary per camera. Start with rare, high-value sounds — every event costs an LLM
turn, and "speaking detected" in a lived-in room would fire constantly.

### 2. Vision trigger — periodic "look", gated by change

Goal: standing instructions in plain words, evaluated against what the camera
sees, e.g. "if someone sits down at the desk and the office light is off, turn
it on" or "tell me if a package appears on the porch".

Shape:

- A timer in `index-local.js` (new `VISION_WATCH_S`, off when unset) that, when
  the bot is idle, considers the newest frame from `onFrame`.
- **Gate before calling the model.** Keep a small grayscale thumbnail of the
  last frame that was sent to the model and enqueue only when the new frame
  differs by more than a threshold (`VISION_WATCH_THRESHOLD`). Without this an
  empty room costs a vision call every interval. Decoding JPEGs in Node needs a
  dependency (`jpeg-js` is pure JS; `sharp` is faster but native) — or have the
  face page compute the thumbnail when `VIDEO_SOURCE=face`, since it already
  has the pixels on a canvas.
- Enqueue an item that carries the frame, and extend `handleHouseEvents()` to
  attach an `image_url` part when an item has one. Text along the lines of
  `[Camera check] The view changed at 3:42 PM.`
- Extend `eventPrompt()` with a `[Camera check]` paragraph and its own
  `VISION_WATCH_INSTRUCTIONS`, with the same "reply exactly SKIP if nothing in
  the instructions applies" rule.
- A cooldown after any non-SKIP result (reuse the idea behind
  `HA_WATCH_COOLDOWN_S`) so a person standing in view is announced once, not
  every interval.

Things to decide when building:

- **Queue priority.** A doorbell event should not wait behind a camera check.
  Either keep one queue and put camera checks at the back, dropping any already
  queued, or give `pumpEvents()` two sources and always drain house events
  first.
- **State across checks.** "Turn the light off when the desk has been empty for
  five minutes" needs memory the model does not have between turns. Simplest:
  include the previous check's one-line verdict in the next check's text.
  Anything more stateful belongs in a Home Assistant automation fed by step 3.
- **Context cost.** One 640-px frame per check. Do not `remember()` SKIP
  results, as now.

Caveat: with `VIDEO_SOURCE=face` the bot only sees while a face page is open
and in the foreground. For an always-watching camera, use `VIDEO_SOURCE=ffmpeg`
with a camera on the brain's host, or add a source that pulls snapshots from
Home Assistant camera entities (`/api/camera_proxy/<entity_id>`), which would
also let a house event carry the picture that goes with it ("who is at the
door?").

### 3. `fire_event` tool — let Home Assistant react to what the bot notices

Today the bot's only output into the house is `control_entity`. Two ways to
"trigger an event":

- **Works now:** write the behaviour as a Home Assistant script or scene and
  let the bot run it (`script` and `scene` are in the default
  `HA_CONTROL_DOMAINS`). The logic stays in Home Assistant where it is visible.
- **To build:** a `fire_event` tool in `src/ha.js` that POSTs to
  `/api/events/<event_type>` with a small JSON payload. Any automation can
  trigger on it. This decouples *what the bot noticed* from *what the house
  does about it*.

Design constraints for the tool:

- Fix the event type (e.g. `bigcat_observation`), or allowlist a few with
  `HA_EVENT_TYPES`. Never let the model choose an arbitrary type: core events
  such as `call_service` or `homeassistant_stop` must not be reachable.
- Payload: a short `kind` from an enum the instructions define, plus a
  free-text `detail`. Keep it flat.
- Add it to `toolDeclarations` / `toolHandlers` as described under "Adding a
  tool" in the bench README; both brains pick it up.
- The token's user needs permission to fire events; a non-admin user may be
  refused, in which case the handler's error reaches the model as a tool result
  and it should say so rather than claim success.

### 4. Local sound classification — only if step 1 is not enough

To react to sounds at the bot's own mic (a knock, a timer beeping, a dog in
the same room): run an audio-event classifier beside the VAD on the same 16 kHz
stream — YAMNet or an AST model exported to ONNX, via the `onnxruntime-node`
that `@ricky0123/vad-node` already depends on. Enqueue
`[Sound] Heard: dog bark (0.83) at 3:42 PM`.

This is the largest piece: a model to ship and load, windowing, per-class
thresholds, and suppressing the bot's own voice. With `MIC_SOURCE=face` the
browser's echo canceller removes the bot's speech but its noise suppression
also attenuates exactly the non-speech sounds this wants to hear, so it may
need a second, unprocessed capture. Prefer step 1 wherever a camera already
covers the room.

## Constraints

- **No second turn loop.** Producers enqueue; `handleHouseEvents()` (rename it
  when it stops being house-only) is the only consumer.
- **People first.** Self-initiated turns wait for idle and are aborted by
  speech, as house events are now.
- **Off by default.** Each trigger is enabled by its own env var and documented
  in `.env.example` and the bench README.
- **Consequential actions stay out of reach.** A vision or audio model will be
  wrong sometimes, and anything it triggers runs unattended. Locks, alarm
  panels and garage doors stay out of `HA_CONTROL_DOMAINS`; do not widen it to
  make a trigger more useful.
- **No loops.** `watchEvents()` already ignores state changes caused by the
  bot's own token and rate-limits per entity. A camera check that turns on a
  light changes the picture: the post-action cooldown in step 2 is what stops
  it re-triggering.
- **Privacy.** A camera that looks unprompted is a different thing from one
  that looks when asked. Frames stay on the LAN with the local brain, but the
  feature should be visible when on (a status line on the face) and everyone in
  view should know.
- **Local brain only**, unless the Gemini Live session grows an equivalent; it
  has no event path today.

## Acceptance (when built)

- With all trigger variables unset, behaviour and prompt are unchanged.
- A camera check with nothing to report produces no speech, no tool call and
  no history entry.
- A static scene produces no model calls after the first check.
- Speaking during a self-initiated turn interrupts it like any other.
- An action taken by a trigger does not cause a further trigger on its own.
- `fire_event` cannot emit an event type outside its allowlist.
