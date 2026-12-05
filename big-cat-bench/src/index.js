// Phase 1 bench: desk webcam + mic -> Gemini Live -> speaker, with the HA tools.
//
//   npm install && cp .env.example .env   (fill in keys)
//   npm run entities                   (sanity-check HA + see entity ids)
//   npm start                             (headphones, or MIC_SOURCE=face — see README)
import 'dotenv/config';
import { GoogleGenAI, Modality, Type } from '@google/genai';
import { listEntities, haPrompt, toolDeclarations, toolHandlers } from './ha.js';
import { personaPrompt } from './persona.js';
import { nowText } from './clock.js';
import {
  searchBackend, searchToolDeclarations, searchToolHandlers, searchPrompt,
} from './search.js';
import {
  memoryCount, memoryPrompt, memoryToolDeclarations, memoryToolHandlers,
} from './memory.js';
import { startMic, startCamera, Player } from './media.js';
import { startFaceServer, pcmLevel } from './face-server.js';

const MODEL = process.env.GEMINI_MODEL ?? 'gemini-3.1-flash-live-preview';
const VIDEO_FPS = Number(process.env.VIDEO_FPS ?? 1);

if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY must be set in .env');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const AUDIO_OUT = process.env.AUDIO_OUT ?? 'face';   // 'face' (browser) or 'ffplay'
const player = AUDIO_OUT === 'ffplay' ? new Player() : null;
const face = startFaceServer();
if (AUDIO_OUT === 'face') console.log('[audio] playing through the face page — open it and click once to enable sound');
console.log(`[search] web_search ${searchBackend ? `on (${searchBackend})` : 'off — set SEARXNG_URL or BRAVE_API_KEY to enable'}`);
console.log(`[memory] ${memoryCount()} notes remembered`);
const PERSONA = personaPrompt();   // read once; buildConfig runs on every reconnect
let botLine = '';          // accumulates output transcription for the caption
let lastLevelAt = 0;
let turnAudioBytes = 0, turnAudioChunks = 0;

// ---- face persona tool -------------------------------------------------------
// The model picks the face to match the topic; the page morphs between them.

const FACES = ['jasper', 'pepper', 'hal9000', 'terminator', 'r2d2'];
// Voice is fixed per connection in the Live API, so a face switch that changes
// voice schedules a reconnect at the end of the turn; session resumption keeps
// the conversation context across it.
const FACE_VOICES = {
  jasper: 'Leda',        // youthful, friendly
  pepper: 'Leda',
  hal9000: 'Charon',     // calm, even, informative
  terminator: 'Orus',    // firm, heavy
  r2d2: 'Puck',          // upbeat, playful
};
let currentFace = 'jasper';
let voiceReconnectPending = false;
const faceToolDeclarations = [
  {
    name: 'set_face',
    description:
      'Morph the on-screen robot face to fit the current topic or mood. ' +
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
      type: Type.OBJECT,
      properties: {
        face: {
          type: Type.STRING,
          format: 'enum',
          enum: FACES,
          description: 'Which face to show.',
        },
      },
      required: ['face'],
    },
  },
];
// A Live session runs for a long time on one system instruction, so the clock
// is a tool here; the instruction only carries the date the session opened.
const clockToolDeclarations = [
  {
    name: 'get_time',
    description:
      'Get the current local date and time. Call it for any question that depends on ' +
      'the time of day or on today\'s date.',
  },
];
const faceToolHandlers = {
  get_time: () => ({ now: nowText() }),
  set_face: ({ face: name }) => {
    if (!FACES.includes(name)) return { error: `unknown face: ${name}` };
    face.setFace(name);
    if (FACE_VOICES[name] !== FACE_VOICES[currentFace]) voiceReconnectPending = true;
    currentFace = name;
    return { face: name, voice: FACE_VOICES[name] };
  },
};

let session = null;        // current live session
let ready = false;         // true once onopen fires
let resumeHandle = null;   // session-resumption token from the server
let shuttingDown = false;
let voiceSwitchClose = false; // this close is our own voice switch, not a failure

// ---- session -----------------------------------------------------------------

async function buildConfig() {
  const entities = await listEntities();
  console.log(`[ha] ${entities.length} controllable entities known`);

  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: FACE_VOICES[currentFace] } },
    },
    systemInstruction:
      PERSONA + '\n\n# Your body and tools\n\n' +
      'You can see through a webcam and hear through a mic. ' +
      'Your face is shown on a display and can morph between personas with the ' +
      'set_face tool. When someone asks you to turn into or become one of them, ' +
      'always call set_face; saying you have changed does nothing without the call, ' +
      'and that face stays until they ask for another or for Jasper back. You may ' +
      'also call it yourself when the topic clearly fits a face (see the tool ' +
      'description), returning to "jasper" when the topic passes; do not announce ' +
      'those changes. ' +
      `This session opened on ${nowText()}; call get_time for the current time ` +
      'or date instead of working it out from that.' + searchPrompt() + ' ' + haPrompt(entities) + memoryPrompt(),
    tools: [{ functionDeclarations: [...toolDeclarations, ...searchToolDeclarations, ...memoryToolDeclarations, ...faceToolDeclarations, ...clockToolDeclarations] }],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    // Ask the server for a resumable handle; pass it back on reconnect.
    sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
    contextWindowCompression: { slidingWindow: {} },
  };
}

async function connect() {
  const config = await buildConfig();
  session = await ai.live.connect({
    model: MODEL,
    config,
    callbacks: {
      onopen: () => {
        ready = true;
        face.state('idle');
        console.log(`[live] connected (${MODEL})${resumeHandle ? ' [resumed]' : ''}`);
      },
      onmessage: handleMessage,
      onerror: (e) => console.error('[live] error:', e.message),
      onclose: (e) => {
        ready = false;
        face.state(voiceSwitchClose ? 'thinking' : 'offline');
        console.log(`[live] closed: ${e?.reason || '(no reason)'}`);
        if (!shuttingDown) setTimeout(connect, voiceSwitchClose ? 250 : 1000);
        voiceSwitchClose = false;
      },
    },
  });
}

async function handleMessage(msg) {
  // Keep the newest resumable handle so reconnects pick up where we left off.
  const sru = msg.sessionResumptionUpdate;
  if (sru?.resumable && sru.newHandle) resumeHandle = sru.newHandle;

  // Server is about to drop the connection; onclose will reconnect with the handle.
  if (msg.goAway) console.log(`[live] goAway in ${msg.goAway.timeLeft ?? '?'}`);

  const sc = msg.serverContent;
  if (sc) {
    if (sc.interrupted) {
      player?.flush();
      face.flush();
      face.state('listening');
      process.stdout.write('\n[you interrupted]\n');
    }
    if (sc.inputTranscription?.text) {
      face.state('listening');
      process.stdout.write(`\nYou: ${sc.inputTranscription.text}`);
    }
    if (sc.outputTranscription?.text) {
      botLine += sc.outputTranscription.text;
      face.caption('bot', botLine);
      process.stdout.write(`\nBot: ${sc.outputTranscription.text}`);
    }
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        const pcm = Buffer.from(part.inlineData.data, 'base64');
        face.state('speaking');
        const now = Date.now();
        if (now - lastLevelAt > 50) { face.level(pcmLevel(pcm)); lastLevelAt = now; }
        turnAudioBytes += pcm.length; turnAudioChunks++;
        if (player) player.write(pcm); else face.audio(pcm);
      }
    }
    if (sc.turnComplete) {
      console.log(`\n[audio] turn: ${turnAudioChunks} chunks, ${turnAudioBytes} bytes, ${(turnAudioBytes / 48000).toFixed(1)}s, ${face.clients()} face(s) connected`);
      turnAudioBytes = 0; turnAudioChunks = 0;
      botLine = '';
      face.state('idle');
      process.stdout.write('\n');
      // A face switch changed the voice: cycle the connection now that the turn
      // is over. Resumption restores the conversation; buildConfig picks the voice.
      if (voiceReconnectPending) {
        voiceReconnectPending = false;
        voiceSwitchClose = true;
        console.log(`[live] switching voice -> ${FACE_VOICES[currentFace]} (reconnecting)`);
        try { session.close(); } catch { /* onclose reconnects either way */ }
      }
    }
  }

  if (msg.toolCall) {
    face.state('thinking');
    const functionResponses = [];
    for (const fc of msg.toolCall.functionCalls) {
      const handler = toolHandlers[fc.name] ?? searchToolHandlers[fc.name] ?? memoryToolHandlers[fc.name] ?? faceToolHandlers[fc.name];
      let response;
      try {
        response = handler ? await handler(fc.args ?? {}) : { error: `unknown tool ${fc.name}` };
      } catch (err) {
        response = { error: String(err.message ?? err) };
      }
      console.log(`[tool] ${fc.name}(${JSON.stringify(fc.args)}) ->`, response);
      functionResponses.push({ name: fc.name, id: fc.id, response });
    }
    session.sendToolResponse({ functionResponses });
  }
}

// ---- media -------------------------------------------------------------------

// MIC_SOURCE=face captures the mic in the face page with the browser's echo
// cancellation (open speakers, no headphones); 'ffmpeg' (default) captures
// the OS device with no AEC.
const MIC_SOURCE = process.env.MIC_SOURCE ?? 'ffmpeg';
const onMicChunk = (chunk) => {
  if (!ready) return;
  session.sendRealtimeInput({
    audio: { data: chunk.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
  });
};
const stopMic = MIC_SOURCE === 'face' ? face.mic(onMicChunk) : startMic(onMicChunk);
if (MIC_SOURCE === 'face') console.log('[audio] mic comes from the face page (browser AEC) — open it and click once');

// VIDEO_SOURCE=face looks through the camera of whichever device has the face
// page open; 'none' runs without eyes; the default captures the OS webcam.
const VIDEO_SOURCE = process.env.VIDEO_SOURCE ?? 'ffmpeg';
const onFrame = (jpeg) => {
  if (!ready) return;
  session.sendRealtimeInput({
    video: { data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
  });
};
const stopCam = VIDEO_SOURCE === 'none' ? () => {}
  : VIDEO_SOURCE === 'face' ? face.camera(onFrame, VIDEO_FPS)
  : startCamera(onFrame, VIDEO_FPS);
if (VIDEO_SOURCE === 'face') console.log('[video] camera comes from the face page — open it and click once');

// ---- lifecycle ---------------------------------------------------------------

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[bench] shutting down');
  stopMic();
  stopCam();
  player?.close();
  face.close();
  try { session?.close(); } catch { /* already closed */ }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await connect();
console.log('[bench] talking. Try: "what do you see?" or "turn off the hall bathroom light".');
