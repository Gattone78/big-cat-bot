// Home Assistant REST client + the tool surface we expose to the brain.
// Two tools: control_entity (act on a device) and get_state (read anything).
// Add more by extending toolDeclarations + toolHandlers below.
import 'dotenv/config';
import { Type } from '@google/genai';
import WebSocket from 'ws';
import { findDeviceMatches } from './device-status.js';

const HA_URL = (process.env.HA_URL ?? '').replace(/\/$/, '');
const HA_TOKEN = process.env.HA_TOKEN;

if (!HA_URL || !HA_TOKEN) {
  throw new Error('HA_URL and HA_TOKEN must be set in .env');
}

// Domains the bot may act on. Locks, alarm panels and garage-style covers are
// a deliberate opt-in: add them to HA_CONTROL_DOMAINS only if you want a voice
// (or anything the mic overhears) to be able to operate them.
const CONTROL_DOMAINS = (process.env.HA_CONTROL_DOMAINS ||
  'light,switch,fan,cover,climate,media_player,scene,script,input_boolean')
  .split(',').map((d) => d.trim()).filter(Boolean);
// How many matches get_state returns; keeps tool results small for the context.
const MAX_MATCHES = 10;

/** `a.b_*` style patterns -> anchored regexes. */
const globs = (csv) => (csv ?? '').split(',').map((p) => p.trim()).filter(Boolean).map((p) =>
  new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
// Entities to keep out of the bot's hands even though their domain is allowed.
const CONTROL_EXCLUDE = globs(process.env.HA_CONTROL_EXCLUDE);
// HA marks device settings (camera overlays, detection toggles, Sonos
// crossfade…) as "config"/"diagnostic" entities. They are left out unless
// HA_CONTROL_SETTINGS=on — there are usually far more of them than real devices.
const INCLUDE_SETTINGS = process.env.HA_CONTROL_SETTINGS === 'on';
const WS_URL = `${HA_URL.replace(/^http/, 'ws')}/api/websocket`;

async function ha(path, method = 'GET', body, signal) {
  const res = await fetch(`${HA_URL}${path}`, {
    method,
    signal,
    headers: {
      Authorization: `Bearer ${HA_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    throw new Error(`HA ${method} ${path} -> ${res.status} ${await res.text()}`);
  }
  return res.json();
}

const domainOf = (entity_id) => String(entity_id ?? '').split('.')[0];
const isUsable = (s) => s.state !== 'unavailable';

function summarize(s) {
  const a = s.attributes ?? {};
  const out = {
    entity_id: s.entity_id,
    name: a.friendly_name ?? s.entity_id,
    state: a.unit_of_measurement ? `${s.state} ${a.unit_of_measurement}` : s.state,
  };
  // The handful of attributes worth speaking aloud; everything else is noise.
  for (const k of ['current_temperature', 'temperature', 'humidity', 'volume_level',
    'media_title', 'media_artist', 'current_position']) {
    if (a[k] !== undefined && a[k] !== null) out[k] = a[k];
  }
  if (domainOf(s.entity_id) === 'light' && s.state === 'on' && Number.isFinite(a.brightness) && a.brightness >= 0 && a.brightness <= 255) {
    out.brightness_pct = a.brightness === 255 ? 100 : Math.min(99, Math.round((a.brightness / 255) * 100));
  }
  return out;
}

/** Open HA's WebSocket API, run a few commands, return their results in order. */
function wsOnce(types) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const results = new Array(types.length);
    let left = types.length;
    const finish = (fn, v) => { clearTimeout(timer); ws.close(); fn(v); };
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('timed out')); }, 15_000);
    ws.addEventListener('message', (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: HA_TOKEN }));
      } else if (msg.type === 'auth_ok') {
        types.forEach((type, i) => ws.send(JSON.stringify({ id: i + 1, type })));
      } else if (msg.type === 'auth_invalid') {
        finish(reject, new Error('token rejected'));
      } else if (msg.type === 'result') {
        if (!msg.success) return finish(reject, new Error(`${types[msg.id - 1]}: ${msg.error?.message}`));
        results[msg.id - 1] = msg.result;
        if (--left === 0) finish(resolve, results);
      }
    });
    ws.addEventListener('error', (e) => finish(reject, new Error(e.message || 'connection failed')));
  });
}

/**
 * What /api/states cannot tell us: which entities are device settings or
 * hidden, and which room each one is in. Map of entity_id -> { skip, area }.
 * Returns null (and says why) if the registries cannot be read, in which case
 * nothing is filtered.
 */
async function registryInfo() {
  let entities, devices, areas;
  try {
    [entities, devices, areas] = await wsOnce([
      'config/entity_registry/list', 'config/device_registry/list', 'config/area_registry/list',
    ]);
  } catch (e) {
    console.error(`[ha] could not read the entity registry (${e.message}) — listing every entity, without rooms`);
    return null;
  }
  const areaName = new Map(areas.map((a) => [a.area_id, a.name]));
  const deviceArea = new Map(devices.map((d) => [d.id, d.area_id]));
  return new Map(entities.map((e) => [e.entity_id, {
    skip: Boolean(e.hidden_by || e.disabled_by || (e.entity_category && !INCLUDE_SETTINGS)),
    area: areaName.get(e.area_id ?? deviceArea.get(e.device_id)) ?? null,
  }]));
}

/** Every entity the bot may control, with room, friendly name and current state. */
export async function listEntities({ includeUnavailable = false, signal } = {}) {
  const deadline = AbortSignal.timeout(5000);
  const [states, reg] = await Promise.all([ha('/api/states', 'GET', undefined, signal ? AbortSignal.any([signal, deadline]) : deadline), registryInfo()]);
  return states
    .filter((s) => CONTROL_DOMAINS.includes(domainOf(s.entity_id)) && (includeUnavailable || isUsable(s)))
    .filter((s) => !CONTROL_EXCLUDE.some((re) => re.test(s.entity_id)))
    .filter((s) => !reg?.get(s.entity_id)?.skip)
    .map((s) => {
      const name = s.attributes?.friendly_name ?? s.entity_id;
      const area = reg?.get(s.entity_id)?.area;
      return {
        entity_id: s.entity_id,
        // "Main Lights" exists in four rooms; say which one.
        name: area && !name.toLowerCase().includes(area.toLowerCase()) ? `${area} ${name}` : name,
        state: s.state,
      };
    })
    .sort((a, b) => a.entity_id.localeCompare(b.entity_id));
}

/** The HA part of the system prompt — shared by both brains. */
export function haPrompt(entities) {
  return (
    'To control something in the house, call control_entity with the exact ' +
    'entity_id from the list below; if the request is ambiguous, ask which one. ' +
    'To answer a question about the house (a temperature, whether something is ' +
    'on, the weather, what is playing), call get_state on this turn. ' +
    'If the result is missing, unavailable, or ambiguous, say so instead of guessing. ' +
    'For covers, 0 percent is closed and 100 percent is open. Never claim you changed something unless ' +
    'the tool result confirms it. ' +
    'Devices you can control (entity_id | name; not live state):\n' +
    (entities.length
      ? entities.map((e) => `- ${e.entity_id} | ${e.name}`).join('\n')
      : '(none found)')
  );
}

// ---- actions ---------------------------------------------------------------
// action -> { domains it applies to (null = any controllable domain),
//             call(domain, value) -> [service path, extra service data] }

const pct = (v) => Math.max(0, Math.min(100, Number(v)));
const ON_OFF = ['light', 'switch', 'fan', 'cover', 'climate', 'media_player', 'script', 'input_boolean'];
const MEDIA = ['media_player'];
const ACTIONS = {
  turn_on: {
    domains: null,
    call: (d) => [d === 'cover' ? 'cover/open_cover' : `${d}/turn_on`],
  },
  turn_off: {
    domains: ON_OFF,
    call: (d) => [d === 'cover' ? 'cover/close_cover' : `${d}/turn_off`],
  },
  toggle: { domains: ON_OFF, call: (d) => [`${d}/toggle`] },
  set_brightness: {
    domains: ['light'], needsValue: true,
    call: (d, v) => ['light/turn_on', { brightness_pct: pct(v) }],
  },
  set_temperature: {
    domains: ['climate'], needsValue: true,
    call: (d, v) => ['climate/set_temperature', { temperature: Number(v) }],
  },
  set_volume: {
    domains: MEDIA, needsValue: true,
    call: (d, v) => ['media_player/volume_set', { volume_level: pct(v) / 100 }],
  },
  set_position: {
    domains: ['cover'], needsValue: true,
    call: (d, v) => ['cover/set_cover_position', { position: pct(v) }],
  },
  play: { domains: MEDIA, call: () => ['media_player/media_play'] },
  pause: { domains: MEDIA, call: () => ['media_player/media_pause'] },
  next_track: { domains: MEDIA, call: () => ['media_player/media_next_track'] },
  previous_track: { domains: MEDIA, call: () => ['media_player/media_previous_track'] },
};

/** Act on one entity and return its state afterwards. */
export async function controlEntity({ entity_id, action, value } = {}, { signal } = {}) {
  const domain = domainOf(entity_id);
  if (!CONTROL_DOMAINS.includes(domain) || !/^[a-z_]+\.[a-z0-9_]+$/.test(entity_id) || CONTROL_EXCLUDE.some(re => re.test(entity_id))) {
    return { error: `Not allowed to control: ${entity_id}` };
  }
  const spec = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
  if (!spec) return { error: `Unknown action: ${action}` };
  if (spec.domains && !spec.domains.includes(domain)) {
    return { error: `${action} does not apply to a ${domain}` };
  }
  if (spec.needsValue && (value === undefined || value === null || !Number.isFinite(Number(value)))) {
    return { error: `${action} needs a numeric value` };
  }
  const [service, data] = spec.call(domain, value);
  const deadline = AbortSignal.timeout(5000);
  const budget = signal ? AbortSignal.any([signal, deadline]) : deadline;
  await ha(`/api/services/${service}`, 'POST', { entity_id, ...data }, budget);
  const accepted = { accepted: true, entity_id, action };
  // Service acceptance and physical state are different. Preserve the receipt
  // even if the follow-up read fails; never issue the write twice.
  try {
    await new Promise((r) => setTimeout(r, 300));
    return { ...accepted, ...summarize(await ha(`/api/states/${entity_id}`, 'GET', undefined, budget)) };
  } catch {
    return accepted;
  }
}

/** Read a fresh light/cover snapshot; no service calls can happen here. */
export async function readDeviceStatus(intent, entities, signal) {
  const deadline = AbortSignal.timeout(5000);
  const states = await ha('/api/states', 'GET', undefined, signal ? AbortSignal.any([signal, deadline]) : deadline);
  const matches = findDeviceMatches(states, intent, entities);
  if (intent.domain !== 'cover' || matches.length !== 1) return matches;
  const match = matches[0];
  const group = match.attributes?.entity_id;
  if (!Array.isArray(group) || group.length < 2 || !group.every(id => /^cover\.[a-z0-9_]+$/.test(id))) return matches;
  const byId = new Map(states.map(s => [s.entity_id, s]));
  const names = new Map(entities.map(e => [e.entity_id, e.name]));
  const statusMembers = group.map((id) => {
    const s = byId.get(id);
    return {
      label: names.get(id) ?? s?.attributes?.friendly_name ?? id,
      state: s?.state ?? 'unavailable',
      position: s?.attributes?.current_position,
    };
  });
  return [{ ...match, statusMembers }];
}

/** Look up current state by exact entity_id or by words in the name. */
export async function getState({ query } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return { error: 'query is required' };
  const states = (await ha('/api/states')).filter(isUsable);
  const exact = states.find((s) => s.entity_id === q);
  if (exact) return { matches: [summarize(exact)] };
  const words = q.split(/[\s._]+/).filter(Boolean);
  const hay = (s) => `${s.entity_id} ${s.attributes?.friendly_name ?? ''}`.toLowerCase();
  const hits = states.filter((s) => words.every((w) => hay(s).includes(w)));
  if (!hits.length) return { matches: [], note: `Nothing matches "${query}"` };
  return {
    matches: hits.slice(0, MAX_MATCHES).map(summarize),
    ...(hits.length > MAX_MATCHES
      ? { note: `${hits.length} matches; showing ${MAX_MATCHES}. Narrow the query.` }
      : {}),
  };
}

// ---- house events ----------------------------------------------------------
// The bot opens HA's WebSocket API itself and listens for state changes on the
// entities named in HA_WATCH (comma-separated ids, `*` wildcards allowed, e.g.
// `binary_sensor.front_door,binary_sensor.*_motion,event.doorbell_*`). HA needs
// no configuration for this — no automation, webhook or rest_command.

const WATCH = (process.env.HA_WATCH ?? '').split(',').map((p) => p.trim()).filter(Boolean);
const WATCH_RES = globs(process.env.HA_WATCH);
const WATCH_COOLDOWN_MS = Number(process.env.HA_WATCH_COOLDOWN_S || 30) * 1000;

export const watchPatterns = WATCH;

/** The event part of the system prompt (local brain), or '' when not watching. */
export function eventPrompt({ silent = false } = {}) {
  if (!WATCH.length) return '';
  const extra = (process.env.HA_WATCH_INSTRUCTIONS ?? '').trim();
  // silent: the bot only speaks when addressed, so an event can be acted on
  // and noted but never announced.
  if (silent) {
    return (
      ' A message that starts with [House event] is not a person speaking: it is ' +
      'a sensor change reported by Home Assistant. Nothing you write in reply to ' +
      'it is spoken; you only speak when someone addresses you. Only call tools ' +
      'for a house event when the standing instructions say to. Then reply with ' +
      'one short plain line noting what happened and anything you did, or with ' +
      'exactly SKIP if it is not worth noting.' +
      (extra ? ` Standing instructions for house events: ${extra}` : '')
    );
  }
  return (
    ' A message that starts with [House event] is not a person speaking: it is ' +
    'a sensor change reported by Home Assistant. If it is worth telling the ' +
    'people in the room, say so in one or two short sentences. If it is not worth ' +
    'mentioning, reply with exactly SKIP and nothing else. Only call tools for ' +
    'a house event when the standing instructions say to.' +
    (extra ? ` Standing instructions for house events: ${extra}` : '')
  );
}

/**
 * Subscribe to state changes of the watched entities. Calls onEvent with
 * { entity_id, name, from, to, device_class, event_type, at } and reconnects
 * on its own. Returns a stop function. A no-op when HA_WATCH is empty.
 */
export function watchEvents(onEvent) {
  if (!WATCH.length) return () => {};
  const url = WS_URL;
  const lastFired = new Map();   // entity_id -> ms, for the per-entity cooldown
  let ws = null;
  let stopped = false;
  let myUserId = null;           // changes this token caused are not "events"
  let lastMessageAt = 0;
  let retry = null;

  function handle(ev) {
    const { entity_id, old_state: o, new_state: n } = ev.data ?? {};
    if (!o || !n || !WATCH_RES.some((re) => re.test(entity_id))) return;
    if (o.state === n.state) return;                              // attribute-only update
    if (['unavailable', 'unknown'].includes(n.state) || o.state === 'unavailable') return;
    if (myUserId && n.context?.user_id === myUserId) return;      // our own tool call
    const now = Date.now();
    if (now - (lastFired.get(entity_id) ?? 0) < WATCH_COOLDOWN_MS) return;
    lastFired.set(entity_id, now);
    const a = n.attributes ?? {};
    onEvent({
      entity_id,
      name: a.friendly_name ?? entity_id,
      from: o.state,
      to: a.unit_of_measurement ? `${n.state} ${a.unit_of_measurement}` : n.state,
      device_class: a.device_class,
      event_type: a.event_type,
      at: new Date(),
    });
  }

  function connect() {
    if (stopped) return;
    ws = new WebSocket(url);
    ws.addEventListener('message', (m) => {
      lastMessageAt = Date.now();
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: HA_TOKEN }));
      } else if (msg.type === 'auth_ok') {
        ws.send(JSON.stringify({ id: 1, type: 'auth/current_user' }));
        ws.send(JSON.stringify({ id: 2, type: 'subscribe_events', event_type: 'state_changed' }));
        console.log(`[ha] watching ${WATCH.join(', ')}`);
      } else if (msg.type === 'auth_invalid') {
        console.error('[ha] event stream: token rejected — not retrying');
        stopped = true;
      } else if (msg.type === 'result' && msg.id === 1 && msg.success) {
        myUserId = msg.result?.id ?? null;
      } else if (msg.type === 'event' && msg.id === 2) {
        try { handle(msg.event); } catch (e) { console.error('[ha] event handler:', e.message); }
      }
    });
    ws.addEventListener('error', () => {});   // 'close' follows and does the work
    ws.addEventListener('close', () => {
      if (stopped) return;
      console.error('[ha] event stream closed — reconnecting in 5s');
      retry = setTimeout(connect, 5000);
    });
  }
  connect();

  // HA answers pings; a silent socket for 90s is dead (VM paused, Wi-Fi drop).
  let pingId = 100;
  const heartbeat = setInterval(() => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    if (lastMessageAt && Date.now() - lastMessageAt > 90_000) return ws.terminate();
    ws.send(JSON.stringify({ id: pingId++, type: 'ping' }));
  }, 30_000);

  return () => {
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(retry);
    ws?.close();
  };
}

// ---- Gemini tool surface ---------------------------------------------------

export const toolDeclarations = [
  {
    name: 'control_entity',
    description:
      'Control a Home Assistant device. Use the exact entity_id from the device ' +
      'list in the system instruction. Returns the state after the change. ' +
      'turn_on also activates a scene, runs a script, or opens a cover; ' +
      'turn_off closes a cover. value is required for the set_* actions: ' +
      'set_brightness, set_volume and set_position take 0-100; ' +
      'set_temperature takes degrees in the thermostat\'s own unit.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        entity_id: {
          type: Type.STRING,
          description: 'Home Assistant entity id, e.g. light.kitchen',
        },
        action: {
          type: Type.STRING,
          format: 'enum',
          enum: Object.keys(ACTIONS),
          description: 'What to do to the entity.',
        },
        value: {
          type: Type.NUMBER,
          description: 'Number for the set_* actions; omit otherwise.',
        },
      },
      required: ['entity_id', 'action'],
    },
  },
  {
    name: 'get_state',
    description:
      'Read the current state of anything in Home Assistant: sensors, weather, ' +
      'people, and the controllable devices. Pass an exact entity_id, or a few ' +
      'words from the name (e.g. "living room temperature", "weather").',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Exact entity_id, or words that appear in the name.',
        },
      },
      required: ['query'],
    },
  },
];

export const toolHandlers = {
  control_entity: (args) => controlEntity(args),
  get_state: (args) => getState(args),
};

// OpenAI function format for the local brain — derived from the Gemini
// declarations above so there is exactly one source of truth per tool.
function toJsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = { ...schema };
  if (out.type) out.type = String(out.type).toLowerCase();
  if (out.format === 'enum') delete out.format; // Gemini-ism; `enum` itself is valid JSON Schema
  if (out.properties) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([k, v]) => [k, toJsonSchema(v)]),
    );
  }
  if (out.items) out.items = toJsonSchema(out.items);
  return out;
}

export const toolDeclarationsOpenAI = toolDeclarations.map((d) => ({
  type: 'function',
  function: {
    name: d.name,
    description: d.description,
    parameters: toJsonSchema(d.parameters),
  },
}));

// `npm run entities` — quick sanity check that the token works and prints
// every entity the bot will be allowed to control.
if (process.argv[1] && process.argv[1].endsWith('ha.js')) {
  const entities = await listEntities();
  console.table(entities);
  console.log(`${entities.length} controllable entities in: ${CONTROL_DOMAINS.join(', ')}`);
}
