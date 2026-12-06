// Small pure helpers for the local brain (index-local.js, check-local.js).

/** Float32 [-1,1] samples -> mono 16-bit WAV file buffer. */
export function float32ToWav(f32, sampleRate = 16000) {
  const data = Buffer.alloc(f32.length * 2);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    data.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);              // PCM
  h.writeUInt16LE(1, 22);              // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28); // byte rate
  h.writeUInt16LE(2, 32);              // block align
  h.writeUInt16LE(16, 34);             // bits per sample
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Mono 16-bit WAV file -> { sampleRate, pcm } (pcm = raw s16le Buffer). */
export function parseWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a WAV file');
  }
  let off = 12, sampleRate = 0, bits = 0, channels = 0, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(off + 10);
      sampleRate = buf.readUInt32LE(off + 12);
      bits = buf.readUInt16LE(off + 22);
    } else if (id === 'data') {
      data = buf.subarray(off + 8, Math.min(off + 8 + size, buf.length));
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!data) throw new Error('WAV: no data chunk');
  if (bits !== 16 || channels !== 1) throw new Error(`WAV: expected 16-bit mono, got ${bits}-bit ${channels}ch`);
  return { sampleRate, pcm: data };
}

/** Linear resample of s16le mono PCM. Returns the input untouched if rates match. */
export function resamplePcm16(pcm, fromRate, toRate) {
  if (fromRate === toRate) return pcm;
  const inSamples = Math.floor(pcm.length / 2);
  const outSamples = Math.floor((inSamples * toRate) / fromRate);
  const out = Buffer.alloc(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const pos = (i * fromRate) / toRate;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, inSamples - 1);
    const frac = pos - i0;
    const s = pcm.readInt16LE(i0 * 2) * (1 - frac) + pcm.readInt16LE(i1 * 2) * frac;
    out.writeInt16LE(Math.round(s), i * 2);
  }
  return out;
}

/**
 * Accumulates streamed LLM tokens and emits complete sentences, so TTS can
 * start on sentence one while the model is still writing sentence three.
 * push() returns zero or more finished sentences; flush() returns the tail.
 */
export class SentenceSplitter {
  #buf = '';
  #emitted = false;
  #eagerFirst;
  // sentence enders (+ closing quotes/brackets) followed by whitespace
  static #BOUNDARY = /([.!?…]+["')”\]]*)\s+/;
  static #CLAUSE = /([,;:])\s+/;

  /** eagerFirst: emit the FIRST chunk at a clause boundary (>= 24 chars) so
   *  TTS starts sooner; later chunks wait for full sentence boundaries. */
  constructor({ eagerFirst = false } = {}) {
    this.#eagerFirst = eagerFirst;
  }

  push(text) {
    this.#buf += text;
    const out = [];
    for (;;) {
      const m = SentenceSplitter.#BOUNDARY.exec(this.#buf);
      if (this.#eagerFirst && !this.#emitted) {
        const c = SentenceSplitter.#CLAUSE.exec(this.#buf);
        if (c && c.index >= 24 && (!m || c.index < m.index)) {
          out.push(this.#buf.slice(0, c.index + c[1].length).trim());
          this.#buf = this.#buf.slice(c.index + c[0].length);
          this.#emitted = true;
          continue;
        }
      }
      if (m) {
        this.#emitted = true;
        const sentence = this.#buf.slice(0, m.index + m[1].length).trim();
        this.#buf = this.#buf.slice(m.index + m[0].length);
        if (sentence) out.push(sentence);
        continue;
      }
      // no boundary but the buffer is getting long — cut at a space so TTS
      // never waits on a run-on sentence
      if (this.#buf.length > 240) {
        const cut = this.#buf.lastIndexOf(' ', 220);
        if (cut > 80) {
          out.push(this.#buf.slice(0, cut).trim());
          this.#buf = this.#buf.slice(cut + 1);
          continue;
        }
      }
      break;
    }
    return out;
  }

  flush() {
    const rest = this.#buf.trim();
    this.#buf = '';
    return rest || null;
  }
}

/**
 * Decoded image ({ data: RGBA bytes, width, height }, as jpeg-js returns it)
 * -> small grayscale thumbnail (Uint8Array of tw*th block averages). Averaging
 * whole blocks keeps sensor noise out of the comparison below.
 */
export function grayThumb({ data, width, height }, tw = 32, th = 24) {
  const sum = new Float64Array(tw * th);
  const n = new Uint32Array(tw * th);
  for (let y = 0; y < height; y++) {
    const row = Math.min(th - 1, Math.floor((y * th) / height)) * tw;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const cell = row + Math.min(tw - 1, Math.floor((x * tw) / width));
      sum[cell] += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      n[cell]++;
    }
  }
  const out = new Uint8Array(tw * th);
  for (let c = 0; c < out.length; c++) out[c] = n[c] ? Math.round(sum[c] / n[c]) : 0;
  return out;
}

/**
 * How much of the view differs between two thumbnails: the percentage of
 * cells (0..100) whose brightness moved by more than `cellDelta` gray levels.
 * Each thumbnail's own average is taken out first, so the camera's exposure
 * drifting or a cloud passing does not count as a change, while a person
 * walking into one part of the picture does.
 */
export function thumbDiff(a, b, cellDelta = 16) {
  if (!a || !b || a.length !== b.length) return 100;
  const mean = (t) => t.reduce((s, v) => s + v, 0) / t.length;
  const ma = mean(a), mb = mean(b);
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs((a[i] - ma) - (b[i] - mb)) > cellDelta) changed++;
  return (changed * 100) / a.length;
}

/**
 * Removes [bracketed] spans from streamed text. The system talks to the model
 * in bracketed lines ([Now: ...], [House event] ...) and a small model
 * sometimes parrots them back; nothing in square brackets is ever meant to be
 * spoken. Returns a function (chunk) => chunk without the bracketed parts; an
 * unclosed bracket swallows the rest of the reply.
 */
export function bracketStripper() {
  let depth = 0;
  return (chunk) => {
    let out = '';
    for (const ch of chunk) {
      if (ch === '[') depth++;
      else if (ch === ']') { if (depth) depth--; }
      else if (!depth) out += ch;
    }
    return out;
  };
}

/**
 * Wake-word test on a transcript. `words` is a comma-separated list: the name
 * and the ways the speech recogniser tends to spell it ("jasper,jaspar,casper").
 * Returns a function (text) => boolean, or null when the list is empty (wake
 * word off). Matches whole words only, any case, with an optional possessive.
 */
export function wakeMatcher(words) {
  const list = (words ?? '').split(',').map((w) => w.trim()).filter(Boolean);
  if (!list.length) return null;
  const alt = list.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|');
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?:['’]s)?(?![\\p{L}\\p{N}])`, 'iu');
  return (text) => re.test(text ?? '');
}

// "That's all", "never mind", "go to sleep": the person is done talking to the
// bot, so it should stop taking what it hears as meant for it. Only short
// utterances count; a long sentence that happens to contain "never mind" is
// conversation. `wakeWords` (comma-separated) are ignored in the count, so
// "thanks, Jasper" is as good as "thanks".
const DISMISS = /\b(?:that(?:'s|’s| is| will be| would be|s) (?:all|it|everything|enough)|never ?mind|go (?:back )?to sleep|stop listening|you can (?:stop|go)(?: now)?|good ?(?:bye|night)|bye(?: bye)?|be quiet|shut up|stop talking|i(?:'m|’m| am) (?:done|finished)|we(?:'re|’re| are) (?:done|finished)|dismissed|go away)\b/i;
const DISMISS_WHOLE = /^(?:(?:ok|okay|alright|all right|hey) )?(?:stop|quiet|enough|thanks|thank you|thanks a lot|thank you very much|cancel|sleep)$/i;
export function isDismissal(text, wakeWords = '') {
  const names = new Set(wakeWords.toLowerCase().split(',').map((w) => w.trim()).filter(Boolean));
  const words = (text ?? '').toLowerCase().replace(/[.!?,;:"]+/g, ' ').split(/\s+/)
    .filter((w) => w && !names.has(w));
  if (!words.length || words.length > 7) return false;
  const t = words.join(' ');
  return DISMISS_WHOLE.test(t) || DISMISS.test(t);
}

// An outright request to change face ("turn into the terminator", "go back to
// normal"). The local brain acts on these itself instead of trusting the model
// to make the tool call. Returns a face name or null.
const FACE_VERB = /\b(?:turn|change|switch|morph|transform|go)\s+(?:(?:you|yourself|your face|back)\s+)*(?:in)?to\b|\bbecome\b/i;
const FACE_NAMES = [
  ['terminator', /\bterminator\b|\bt[- ]?800\b|\bskull\b/i],
  ['hal9000', /\bhal\b|\bhal[- ]?9000\b/i],
  ['r2d2', /\br2[- ]?d2\b|\bartoo\b|\bastromech\b|\br2\b/i],
  ['pepper', /\bpepper\b/i],
  ['jasper', /\bjasper\b|\byourself\b|\bnormal\b|\byour (?:usual|regular|own|old) (?:self|face)\b/i],
];
export function requestedFace(text) {
  const verb = FACE_VERB.exec(text ?? '');
  if (!verb) return null;
  const rest = text.slice(verb.index + verb[0].length);
  if (rest.split(/\s+/).length > 8) return null;          // a long sentence is about something else
  for (const [name, re] of FACE_NAMES) if (re.test(rest)) return name;
  return null;
}
