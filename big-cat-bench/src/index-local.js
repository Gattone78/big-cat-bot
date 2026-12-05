// Local brain (Phase 1b): mic -> Silero VAD -> faster-whisper (speaches)
//                          -> vLLM (Qwen, OpenAI API) -> Chatterbox TTS -> face.
// Same body as the Gemini bench (media.js, face-server.js, ha.js); everything
// stays on the LAN — audio/images only ever go to the URLs configured in .env.
//
//   npm run check-local   (validate the GPU-VM services first)
//   npm run local
import 'dotenv/config';
import {
  listEntities, haPrompt, eventPrompt, watchEvents, toolDeclarationsOpenAI, toolHandlers,
} from './ha.js';
import { startMic, startCamera } from './media.js';
import { startFaceServer, pcmLevel } from './face-server.js';
import { createVad } from './vad.js';
import { personaPrompt } from './persona.js';
import { nowText } from './clock.js';
import {
  searchBackend, searchToolDeclarationsOpenAI, searchToolHandlers, searchPrompt,
} from './search.js';
import {
  memoryCount, memoryPrompt, memoryToolDeclarationsOpenAI, memoryToolHandlers,
} from './memory.js';
import {
  float32ToWav, parseWav, resamplePcm16, SentenceSplitter, requestedFace,
} from './local-util.js';

// ---- config ------------------------------------------------------------------

function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set in .env (see .env.example)`);
  return v.replace(/\/$/, '');
}
const STT_URL = need('STT_URL');
const LLM_URL = need('LLM_URL');
const TTS_URL = need('TTS_URL');
const STT_MODEL = process.env.STT_MODEL ?? 'deepdml/faster-whisper-large-v3-turbo-ct2';
const LLM_MODEL = process.env.LLM_MODEL ?? 'Qwen/Qwen3.6-35B-A3B-FP8';
// TTS_API 'chatterbox' talks to Chatterbox-TTS-Server's /tts (per-request
// exaggeration, WAV out); 'openai' talks to /v1/audio/speech with pcm out
// (the kokoro fallback). Both end up as 24 kHz s16le toward the face.
const TTS_API = process.env.TTS_API ?? 'chatterbox';
const TTS_MODEL = process.env.TTS_MODEL ?? 'kokoro';            // openai path only
const TTS_VOICE = process.env.TTS_VOICE ?? 'Emily.wav';
const TTS_VOICE_MODE = process.env.TTS_VOICE_MODE ?? 'predefined'; // 'clone' for deploy/voices clips
const TTS_EXAGGERATION = Number(process.env.TTS_EXAGGERATION ?? 0.5);
const VAD_SILENCE_MS = Number(process.env.VAD_SILENCE_MS ?? 400);
const VAD_THRESHOLD = Number(process.env.VAD_THRESHOLD ?? 0.5);
// Where the mic comes from: 'ffmpeg' captures the OS device (media.js);
// 'face' captures in the face page with the browser's echo cancellation, so
// open speakers work without headphones (the page plays the bot's voice, so
// its AEC can subtract it).
const MIC_SOURCE = process.env.MIC_SOURCE ?? 'ffmpeg';
// 'ffmpeg' captures the OS webcam (media.js); 'face' looks through the camera
// of whichever device has the face page open (a phone, a tablet), so a server
// host with no hardware still has eyes; 'none' runs without them.
const VIDEO_SOURCE = process.env.VIDEO_SOURCE ?? 'ffmpeg';
// BARGE_IN=off disables interruption entirely: anything the mic hears while a
// turn is in flight (thinking or speaking, plus the speaker tail) is dropped,
// so the bot can never cut itself off — but you must wait for idle to talk.
// A blunt, temporary alternative to real echo cancellation (MIC_SOURCE=face).
const BARGE_IN = (process.env.BARGE_IN ?? 'on') !== 'off';
// Echo guard for open speakers on the ffmpeg mic (no AEC there): while the
// bot's own audio is audible, the VAD needs this much confidence to trigger —
// speaker bleed stays below it, a direct voice talking over the bot still
// clears it. The face mic is already echo-cancelled, so it keeps the normal
// threshold and barge-in stays at full sensitivity.
const VAD_SPEAKING_THRESHOLD = MIC_SOURCE === 'face'
  ? Number(process.env.VAD_THRESHOLD ?? 0.5)
  : Number(process.env.VAD_SPEAKING_THRESHOLD ?? 0.85);
const ECHO_TAIL_MS = 800;       // how long after the last audio slice the guard holds
const HISTORY_TURNS = Number(process.env.HISTORY_TURNS ?? 8);
const VIDEO_FPS = Number(process.env.VIDEO_FPS ?? 1);
const MAX_TOOL_HOPS = 4;
const FACE_RATE = 24000;        // what face/index.html plays
const SLICE_BYTES = 4800;       // 100 ms of 24 kHz s16le per level/pacing slice
const LEAD_MS = 300;            // how far ahead of playback we push audio

// ---- face + personas (same UX as the Gemini brain) ---------------------------

const face = startFaceServer();

// Optional per-persona voices via env (e.g. TTS_VOICE_HAL9000=hal.wav);
// every face falls back to TTS_VOICE.
const FACES = ['jasper', 'pepper', 'hal9000', 'terminator', 'r2d2'];
const voiceFor = (name) => process.env[`TTS_VOICE_${name.toUpperCase()}`] ?? TTS_VOICE;
let currentVoice = voiceFor('jasper');

const faceToolOpenAI = {
  type: 'function',
  function: {
    name: 'set_face',
    description:
      'Morph the on-screen robot face (and voice) to fit the current topic or mood. ' +
      'jasper: the default face, a round friendly butler robot with glowing eyes and a bow tie — everyday chat and home control. ' +
      'pepper: white humanoid robot with ring eyes — robots, robotics, sci-fi helpers. ' +
      'hal9000: calm red camera eye — space, AI, computers, deadpan moments. ' +
      'terminator: chrome skull — security, alarms, threats, action movies. ' +
      'r2d2: astromech dome — Star Wars, gadgets, tinkering, playful moods. ' +
      'Call it whenever someone asks you to turn into, become, switch to or be one of these ' +
      '(the Terminator, HAL, R2-D2 or R2, Pepper, or back to Jasper, yourself or normal), and ' +
      'keep that face until they ask for another. You may also switch on your own when the ' +
      'topic clearly shifts, and then return to jasper afterwards.',
    parameters: {
      type: 'object',
      properties: { face: { type: 'string', enum: FACES, description: 'Which face to show.' } },
      required: ['face'],
    },
  },
};
const localToolHandlers = {
  ...toolHandlers,
  ...searchToolHandlers,
  ...memoryToolHandlers,
  set_face: ({ face: name }) => {
    if (!FACES.includes(name)) return { error: `unknown face: ${name}` };
    face.setFace(name);
    currentVoice = voiceFor(name); // voice rides each TTS request — takes effect immediately
    return { face: name, voice: currentVoice };
  },
};
const tools = [...toolDeclarationsOpenAI, ...searchToolDeclarationsOpenAI, ...memoryToolDeclarationsOpenAI, faceToolOpenAI];
console.log(`[memory] ${memoryCount()} notes remembered`);
console.log(`[search] web_search ${searchBackend ? `on (${searchBackend})` : 'off — set SEARXNG_URL or BRAVE_API_KEY to enable'}`);

// ---- system prompt (persona.md, then the same rules as index.js plus TTS) ----

const entities = await listEntities();
console.log(`[ha] ${entities.length} controllable entities known`);

// Everything but the memory notes, which can change mid-run.
const BASE_PROMPT =
  personaPrompt() + '\n\n# Your body and tools\n\n' +
  (VIDEO_SOURCE === 'none'
    ? 'You hear through a mic but have no camera right now; if asked what you ' +
      'see, say so. '
    : 'You can see through a webcam and hear through a mic. ') +
  'Your face is shown on a display and can morph between personas with the ' +
  'set_face tool. When someone asks you to turn into or become one of them, ' +
  'always call set_face; saying you have changed does nothing without the call, ' +
  'and that face stays until they ask for another or for Jasper back. You may ' +
  'also call it yourself when the topic clearly fits a face (see the tool ' +
  'description), returning to "jasper" when the topic passes; do not announce ' +
  'those changes. ' +
  'Your reply is spoken aloud by a TTS engine: plain conversational text only, ' +
  'no markdown, no emoji, no lists. Speak only the reply itself — never narrate ' +
  'what the user said, your reasoning, or your intentions. Only call tools when ' +
  'the user clearly asks for that action; if they make a filler sound or brief ' +
  'acknowledgment (mm-hmm, okay, yeah), answer with a short word and no tool ' +
  'calls. Every message starts with a [Now: ...] line giving the current local ' +
  'date and time. The system adds it; the person did not say it. Use it for ' +
  'anything about the time, the date or how long ago something was, and do not ' +
  'mention it otherwise.' + searchPrompt() + eventPrompt() + ' ' + haPrompt(entities);

// ---- state -------------------------------------------------------------------

const history = [];      // rolling [{role:'user'|'assistant', content}] pairs
let latestJpeg = null;   // most recent webcam frame
let latestJpegAt = 0;
let activeTurn = null;   // { ac: AbortController }
let shuttingDown = false;
let audioActiveUntil = 0;        // wall-clock ms: bot audio audible until then
let utteranceDuringBotAudio = false;
const spokenLog = [];            // recent bot sentences, for self-echo detection

const botAudible = () => Date.now() < audioActiveUntil;

/** True when a transcript is mostly words the bot itself just spoke. */
function looksLikeEcho(text) {
  const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean);
  const words = norm(text);
  if (words.length < 3) return false;
  const spoken = new Set(norm(spokenLog.join(' ')));
  const hits = words.filter((w) => spoken.has(w)).length;
  return hits / words.length >= 0.8;
}

// ---- STT ---------------------------------------------------------------------

async function transcribe(audioF32, signal) {
  const fd = new FormData();
  fd.append('file', new Blob([float32ToWav(audioF32, 16000)], { type: 'audio/wav' }), 'utterance.wav');
  fd.append('model', STT_MODEL);
  const res = await fetch(`${STT_URL}/v1/audio/transcriptions`, { method: 'POST', body: fd, signal });
  if (!res.ok) throw new Error(`STT ${res.status}: ${await res.text()}`);
  return (await res.json()).text ?? '';
}

// ---- LLM (OpenAI chat completions, streaming, with tool calls) ----------------

async function chatOnce(messages, turn, onToken, timings) {
  const res = await fetch(`${LLM_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: turn.ac.signal,
    body: JSON.stringify({ model: LLM_MODEL, messages, tools, stream: true, temperature: 0.6 }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);

  const decoder = new TextDecoder();
  let pending = '';
  let content = '';
  const toolCalls = [];
  let finishReason = null;

  for await (const chunk of res.body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop(); // keep the trailing partial line
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : null;
      if (!data || data === '[DONE]') continue;
      let json;
      try { json = JSON.parse(data); } catch { continue; }
      const choice = json.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      if (d.content || d.tool_calls?.length) timings.llmFirstToken ??= performance.now();
      if (d.content) { content += d.content; onToken(d.content); }
      for (const tc of d.tool_calls ?? []) {
        const slot = (toolCalls[tc.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.function.name += tc.function.name;
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  return { content, toolCalls: toolCalls.filter(Boolean), finishReason };
}

// ---- TTS pipeline -------------------------------------------------------------
// Sentences fire requests as soon as they exist; a single consumer streams the
// responses to the face strictly in order, so sentence 1 plays while 2+ generate.

function fetchTts(sentence, signal) {
  if (TTS_API === 'chatterbox') {
    // /tts rather than /v1/audio/speech: only /tts takes exaggeration per
    // request (the OpenAI endpoint always uses server config defaults).
    const voiceKey = TTS_VOICE_MODE === 'clone' ? 'reference_audio_filename' : 'predefined_voice_id';
    return fetch(`${TTS_URL}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        text: sentence,
        voice_mode: TTS_VOICE_MODE,
        [voiceKey]: currentVoice,
        output_format: 'wav',
        split_text: false,          // we already split per sentence
        exaggeration: TTS_EXAGGERATION,
        speed_factor: 1.0,
      }),
    });
  }
  // openai path (kokoro fallback): raw 24 kHz s16le PCM
  return fetch(`${TTS_URL}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model: TTS_MODEL,
      input: sentence,
      voice: currentVoice,
      response_format: 'pcm',
      speed: 1.0,
    }),
  });
}

function createSpeaker(turn, timings) {
  const queue = [];
  let notify = null;
  let closed = false;
  let botLine = '';
  let playClock = 0; // ms timestamp up to which the face has audio scheduled

  const abortableSleep = (ms) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    turn.ac.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

  // Send PCM to the face in ~100 ms slices, paced just ahead of playback, so
  // the mouth level tracks the audio and a barge-in has almost nothing queued.
  async function emitPcm24k(pcm) {
    for (let off = 0; off < pcm.length; off += SLICE_BYTES) {
      if (turn.ac.signal.aborted) return;
      const slice = pcm.subarray(off, Math.min(off + SLICE_BYTES, pcm.length));
      if (!timings.ttsFirstAudio) {
        timings.ttsFirstAudio = performance.now();
        face.state('speaking');
        vad.setThreshold(VAD_SPEAKING_THRESHOLD); // echo guard while we're audible
      }
      face.audio(slice);
      face.level(pcmLevel(slice));
      const now = Date.now();
      playClock = Math.max(playClock, now) + (slice.length / 2 / FACE_RATE) * 1000;
      audioActiveUntil = playClock + ECHO_TAIL_MS;
      const wait = playClock - now - LEAD_MS;
      if (wait > 0) await abortableSleep(wait);
    }
  }

  const pump = (async () => {
    try {
      for (;;) {
        while (!queue.length && !closed) await new Promise((r) => { notify = r; });
        if (!queue.length && closed) return;
        const { promise } = queue.shift();
        let res;
        try { res = await promise; } catch (e) {
          if (turn.ac.signal.aborted) return;
          console.error('[tts]', e.message); continue;
        }
        if (!res.ok) { console.error('[tts]', res.status, await res.text()); continue; }

        if (TTS_API === 'chatterbox') {
          // whole WAV per sentence (a few hundred KB) — parse, resample if needed
          const body = Buffer.from(await res.arrayBuffer());
          if (turn.ac.signal.aborted) return;
          let parsed;
          try { parsed = parseWav(body); } catch (e) { console.error('[tts]', e.message); continue; }
          await emitPcm24k(resamplePcm16(parsed.pcm, parsed.sampleRate, FACE_RATE));
        } else {
          // streamed raw PCM; carry odd bytes so slices stay sample-aligned
          let odd = null;
          for await (const chunk of res.body) {
            if (turn.ac.signal.aborted) return;
            let buf = odd ? Buffer.concat([odd, Buffer.from(chunk)]) : Buffer.from(chunk);
            odd = null;
            if (buf.length % 2) { odd = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
            if (buf.length) await emitPcm24k(buf);
          }
        }
      }
    } catch (e) {
      if (!turn.ac.signal.aborted) console.error('[tts]', e.message);
    }
  })();

  return {
    say(sentence) {
      if (turn.ac.signal.aborted || !/\p{L}|\p{N}/u.test(sentence)) return;
      botLine += (botLine ? ' ' : '') + sentence;
      face.caption('bot', botLine);
      spokenLog.push(sentence);
      while (spokenLog.length > 24) spokenLog.shift();
      timings.ttsRequestAt ??= performance.now();
      const promise = fetchTts(sentence, turn.ac.signal);
      // A barge-in aborts the turn and the pump bails without consuming the
      // rest of the queue; observe every rejection here or the AbortError
      // becomes an unhandled rejection and kills the process.
      promise.catch(() => {});
      queue.push({ promise });
      notify?.();
    },
    async end() { closed = true; notify?.(); await pump; },
  };
}

// ---- turn loop ----------------------------------------------------------------

function abortTurn() {
  if (!activeTurn) return;
  activeTurn.ac.abort();
  activeTurn = null;
}

let discardUtterance = false;    // BARGE_IN=off: this utterance is being ignored

function onSpeechStart() {
  utteranceDuringBotAudio = botAudible(); // remember for the echo filter
  discardUtterance = !BARGE_IN && (activeTurn !== null || botAudible());
  if (discardUtterance) return;   // barge-in off: let the bot finish, drop this
  if (activeTurn) {       // barge-in: kill LLM + TTS in flight, silence the face
    abortTurn();
    face.flush();
    audioActiveUntil = 0;
  }
  vad.setThreshold(VAD_THRESHOLD); // capture the rest of the utterance normally
  face.state('listening');
}

async function onSpeechEnd(audioF32, { vadMs }) {
  if (discardUtterance) {
    discardUtterance = false;
    console.log('[barge-in off] ignored speech during the bot\'s turn');
    return;
  }
  abortTurn();
  const turn = { ac: new AbortController() };
  activeTurn = turn;
  const tSpeechEnd = performance.now();
  face.state('thinking');

  const timings = {};
  let text;
  try {
    text = await transcribe(audioF32, turn.ac.signal);
  } catch (e) {
    if (!turn.ac.signal.aborted) console.error('[stt]', e.message);
    return finishTurn(turn);
  }
  timings.sttDone = performance.now();
  const clean = (text ?? '').trim();
  if (clean.length < 2 || /^[\p{P}\s]+$/u.test(clean)) return finishTurn(turn); // noise / empty
  if (utteranceDuringBotAudio && looksLikeEcho(clean)) {
    console.log(`[echo] ignored own voice: ${clean}`);
    return finishTurn(turn);
  }
  console.log(`You: ${clean}`);

  // "Turn into the terminator": switch now, in code, and tell the model it is
  // done — a small model does not always make the tool call for this.
  const askedFace = requestedFace(clean);
  if (askedFace) {
    console.log(`[face] asked for ${askedFace}`);
    localToolHandlers.set_face({ face: askedFace });
  }
  const userContent = [{
    type: 'text',
    text: askedFace
      ? `${clean}\n[Your face has just been switched to ${askedFace}, as asked. Do not call set_face for this; answer briefly in that face's manner.]`
      : clean,
  }];
  if (latestJpeg && Date.now() - latestJpegAt < 15_000) {
    userContent.push({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${latestJpeg.toString('base64')}` },
    });
  }

  const reply = await respond(turn, userContent, timings, true);
  if (turn.ac.signal.aborted) return; // barge-in already reset the face

  if (reply) {
    console.log(`Bot: ${reply}`);
    remember(clean, reply);
  }

  const dur = (a, b) => (a && b ? Math.round(a - b) : '-');
  console.log(
    `[latency] vad=${vadMs}ms stt=${dur(timings.sttDone, tSpeechEnd)}ms ` +
    `llm_first_token=${dur(timings.llmFirstToken, timings.sttDone)}ms ` +
    `tts_first_audio=${dur(timings.ttsFirstAudio, timings.ttsRequestAt)}ms ` +
    `total=${dur(timings.ttsFirstAudio, tSpeechEnd)}ms`,
  );
  finishTurn(turn);
}

function remember(userText, reply) {
  history.push({ role: 'user', content: userText }, { role: 'assistant', content: reply });
  while (history.length > HISTORY_TURNS * 2) history.splice(0, 2);
}

/**
 * One LLM turn: tool hops, then speech. Returns the full reply text.
 * live=true streams each sentence to TTS as it forms (a person is waiting);
 * live=false holds the reply until it is complete, so a house event the model
 * answers with SKIP is never spoken.
 */
async function respond(turn, userContent, timings, live) {
  const messages = [
    { role: 'system', content: BASE_PROMPT + memoryPrompt() },
    ...history,
    // The clock rides on the newest message only (history stores the bare
    // text), so the long system prompt + history prefix stays cacheable.
    { role: 'user', content: [{ type: 'text', text: `[Now: ${nowText()}]` }, ...userContent] },
  ];

  const splitter = new SentenceSplitter({ eagerFirst: true });
  const speaker = createSpeaker(turn, timings);
  let fullReply = '';
  const onToken = (tok) => {
    fullReply += tok;
    if (live) for (const s of splitter.push(tok)) speaker.say(s);
  };

  try {
    for (let hop = 0; hop < MAX_TOOL_HOPS; hop++) {
      const r = await chatOnce(messages, turn, onToken, timings);
      if (!r.toolCalls.length) break;
      face.state('thinking');
      messages.push({ role: 'assistant', content: r.content || null, tool_calls: r.toolCalls });
      for (const tc of r.toolCalls) {
        let out;
        try {
          const args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          const handler = localToolHandlers[tc.function.name];
          out = handler ? await handler(args) : { error: `unknown tool ${tc.function.name}` };
        } catch (err) {
          out = { error: String(err.message ?? err) };
        }
        console.log(`[tool] ${tc.function.name}(${tc.function.arguments}) ->`, out);
        messages.push({ role: 'tool', tool_call_id: tc.id || tc.function.name, content: JSON.stringify(out) });
      }
    }
    if (!live && !isSkip(fullReply)) for (const s of splitter.push(fullReply)) speaker.say(s);
    const rest = splitter.flush();
    if (rest) speaker.say(rest);
  } catch (e) {
    if (!turn.ac.signal.aborted) console.error('[llm]', e.message);
  }
  await speaker.end();
  return fullReply.trim();
}

// ---- house events (HA_WATCH) ---------------------------------------------------
// Watched Home Assistant state changes become turns of their own: the model
// decides whether to mention the event (or SKIP it) and may act on it with the
// HA tools. Events never interrupt a conversation — they wait for idle.

const EVENT_MAX_AGE_MS = 120_000;   // an event that waited this long is stale news
const eventQueue = [];

const isSkip = (reply) => /^\W*skip\W*$/i.test(reply);

function describeEvent(ev) {
  const time = ev.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  // event.* entities (doorbells, buttons) carry a timestamp as state; the
  // interesting part is the event_type attribute.
  const what = ev.entity_id.startsWith('event.')
    ? `fired${ev.event_type ? ` (${ev.event_type})` : ''}`
    : `changed from ${ev.from} to ${ev.to}`;
  const kind = ev.device_class ? `, ${ev.device_class} sensor` : '';
  return `${ev.name} (${ev.entity_id}${kind}) ${what} at ${time}`;
}

function onHouseEvent(ev) {
  console.log(`[event] ${describeEvent(ev)}`);
  eventQueue.push(ev);
  while (eventQueue.length > 8) eventQueue.shift();
  pumpEvents();
}

function pumpEvents() {
  if (shuttingDown || activeTurn || botAudible() || !eventQueue.length) return;
  const fresh = eventQueue.splice(0).filter((ev) => Date.now() - ev.at.getTime() < EVENT_MAX_AGE_MS);
  if (fresh.length) handleHouseEvents(fresh).catch((e) => console.error('[event]', e));
}

async function handleHouseEvents(events) {
  const turn = { ac: new AbortController() };
  activeTurn = turn;
  face.state('thinking');
  const text = `[House event] ${events.map(describeEvent).join('; ')}`;
  const reply = await respond(turn, [{ type: 'text', text }], {}, false);
  if (turn.ac.signal.aborted) return; // someone started talking; they win
  if (reply && !isSkip(reply)) {
    console.log(`Bot: ${reply}`);
    remember(text, reply);       // so "what was that?" has an answer
  } else {
    console.log('[event] nothing worth saying');
  }
  finishTurn(turn);
}

function finishTurn(turn) {
  if (activeTurn === turn) {
    activeTurn = null;
    face.state('idle');
    // hold the raised threshold until the speaker tail has faded, then relax
    setTimeout(() => { if (!activeTurn && !botAudible()) vad.setThreshold(VAD_THRESHOLD); }, ECHO_TAIL_MS);
  }
}

// ---- media + lifecycle --------------------------------------------------------

const vad = await createVad({
  threshold: VAD_THRESHOLD,
  silenceMs: VAD_SILENCE_MS,
  onSpeechStart,
  onSpeechEnd: (audio, meta) => { onSpeechEnd(audio, meta).catch((e) => console.error('[turn]', e)); },
});

const stopMic = MIC_SOURCE === 'face'
  ? face.mic((chunk) => vad.feed(chunk))
  : startMic((chunk) => vad.feed(chunk));
if (MIC_SOURCE === 'face') console.log('[audio] mic comes from the face page (browser AEC) — open it and click once');
const onFrame = (jpeg) => { latestJpeg = jpeg; latestJpegAt = Date.now(); };
const stopCam = VIDEO_SOURCE === 'none' ? () => {}
  : VIDEO_SOURCE === 'face' ? face.camera(onFrame, VIDEO_FPS)
  : startCamera(onFrame, VIDEO_FPS);
if (VIDEO_SOURCE === 'none') console.log('[video] no camera (VIDEO_SOURCE=none)');
if (VIDEO_SOURCE === 'face') console.log('[video] camera comes from the face page — open it and click once');

// House events: the subscription pushes into the queue; the timer drains it
// once the bot is idle and its own audio has faded.
const stopWatch = watchEvents(onHouseEvent);
const eventTimer = setInterval(pumpEvents, 2000);

face.state('idle');
console.log(`[local] brain up — stt=${STT_URL} llm=${LLM_URL} (${LLM_MODEL}) tts=${TTS_URL} (${TTS_API}, ${TTS_VOICE_MODE}:${TTS_VOICE})`);
console.log('[local] talking. Try: "what do you see?", "turn off the hall bathroom light" or "how warm is it in here?".');

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[local] shutting down');
  abortTurn();
  stopWatch();
  clearInterval(eventTimer);
  vad.close();
  stopMic();
  stopCam();
  face.close();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
