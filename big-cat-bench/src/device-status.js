const escape = (s) => Array.from(s, (c) => '.*+?^$()[]{}|\\'.includes(c) ? '\\' + c : c).join('');
const light = /\b(?:lamps?|lights?|bulbs?)\b/i;
const cover = /\b(?:shades?|blinds?|curtains?|covers?)\b/i;
const commands = /(?:\band (?:then |also )?|\bthen |[;?] *|\b(?:can|could|would) you )\b(?:turn|switch|set|dim|brighten|open|close|raise|lower|toggle|stop)\b/i;

function stripWakeWord(utterance, wakeWords) {
  let text = utterance.trim().replace(/\u2019/g, "'");
  for (const name of String(wakeWords).split(',').map((n) => n.trim()).filter(Boolean)) text = text.replace(new RegExp('^(?:hey[ ,]+)?' + escape(name) + '\\b[ ,.!:-]*', 'i'), '');
  return text.trim();
}

export function parseDeviceStatus(utterance, wakeWords = '') {
  let text = stripWakeWord(utterance, wakeWords);
  if (commands.test(text)) return null;
  text = text.replace(/^(?:please\s+)?(?:can|could|would) you (?:tell me|check) (?:if |whether )?/i, '')
    .replace(/^(?:please\s+)?(?:tell me|check) (?:if |whether )?/i, '')
    .replace(/[\s?.!]+$/, '').replace(/\s+(?:right now|currently|at the moment|please)$/i, '');
  const about = /^(?:what(?:'s| is| are) (?:the )?|tell me the )(brightness|position|state|status)(?: level)? (?:of|for) (.+)$/i.exec(text);
  const how = /^how (bright|open|closed|far (?:up|down)) (?:is|are) (.+)$/i.exec(text);
  const binary = /^(?:is|are) (.+?) (?:currently )?(still )?(on(?: or off)?|off(?: or on)?|open(?: or closed)?|closed(?: or open)?|opening|closing|up|down)$/i.exec(text)
    ?? /^(.+?) (?:is|are) (?:still )?(on|off|open|closed|opening|closing|up|down)$/i.exec(text);
  const lightLevel = /^(?:is|are) (.+?) (?:at|on) (?:(?:full|maximum) brightness|\d{1,3}\s*(?:percent|%)(?: brightness)?)$/i.exec(text);
  const plainStatus = /^(?:what(?:'s| is| are) (?:the )?)?(.+?) (status|brightness|position)$/i.exec(text);
  const query = (about?.[2] ?? how?.[2] ?? binary?.[1] ?? lightLevel?.[1] ?? plainStatus?.[1])?.replace(/^(?:the|my) /i, '').trim();
  if (!query) return null;
  const field = (about?.[1] ?? how?.[1] ?? plainStatus?.[2] ?? (lightLevel ? 'brightness' : '')).toLowerCase();
  const expected = binary?.at(-1) ?? '';
  let domain = light.test(query) || /^light\./i.test(query) ? 'light' : cover.test(query) || /^cover\./i.test(query) ? 'cover' : null;
  if (!domain && /^(?:bright|brightness)$/.test(field)) domain = 'light';
  if (!domain && /^(?:position|open|closed|far )/.test(field)) return null; // could be a door/window rather than a shade
  if (!domain) return null;
  if (expected && (domain === 'light') !== /^(?:on|off)/i.test(expected)) return null;
  return { query, domain, includeLevel: /bright|position|open|closed|far/.test(field) || domain === 'cover' };
}

// Handle direct, addressed window-cover commands outside the language model.
export function parseShadeCommand(utterance, wakeWords = '') {
  const text = stripWakeWord(utterance, wakeWords).replace(/[.!?]+$/, '').trim();
  const m = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(open|close|raise|lower)\s+(.+?)(?:\s+please)?$/i.exec(text);
  if (!m) return null;
  const query = m[2].replace(/^(?:the|my|our)\s+/i, '').trim();
  if (!cover.test(query) || /[;?!,]|\b(?:and|or|then|if|when|unless|not|except)\b/i.test(query)
    || /\b(?:garage|gate|lock|shutter lock)\b/i.test(query)) return null;
  return { query, domain: 'cover', action: /^(open|raise)$/i.test(m[1]) ? 'turn_on' : 'turn_off' };
}

export async function runShadeCommand(intent, read, inventory, control, signal) {
  const opening = intent.action === 'turn_on';
  const verb = opening ? 'open' : 'close';
  try {
    const matches = await read(intent);
    if (!matches.length) return "I couldn't find that shade in Home Assistant. Which shade did you mean?";
    if (matches.length !== 1) return 'I found more than one match: '
      + matches.slice(0, 3).map(s => s.statusName ?? s.attributes?.friendly_name ?? s.entity_id).join(', ')
      + '. Please tell me exactly which shade to ' + verb + '.';
    const match = matches[0];
    const label = match.statusName ?? match.attributes?.friendly_name ?? match.entity_id;
    if (!inventory.some(e => e.entity_id === match.entity_id)
      || /^(?:garage|gate|door|window)$/i.test(match.attributes?.device_class ?? '')
      || !/^(?:open|closed|opening|closing)$/.test(match.state)) {
      return "I can't safely control " + label + ' right now.';
    }
    const members = match.attributes?.entity_id;
    if (Array.isArray(members) && members.some(id => !inventory.some(e => e.entity_id === id))) {
      return "I can't safely control every shade in " + label + '.';
    }
    const flags = match.attributes?.supported_features;
    if (Number.isInteger(flags) && !(flags & (opening ? 1 : 2))) {
      return 'Home Assistant does not list ' + verb + ' as a supported command for ' + label + '.';
    }
    if (signal?.aborted) return null;
    const result = await control({ entity_id: match.entity_id, action: intent.action }, signal);
    if (result?.accepted !== true || result.error) return "Home Assistant didn't confirm the " + verb + ' request for ' + label + '.';
    return 'Home Assistant accepted the request to ' + verb + ' ' + label + '.';
  } catch {
    return "I couldn't confirm the " + verb + ' request with Home Assistant.';
  }
}

const terms = (s) => s.toLowerCase().replace(/\bbackdoor\b/g, 'back door').split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((word) =>
  /^(?:lights|lamps|bulbs|shades|blinds|curtains|covers)$/.test(word) ? word.slice(0,-1) : word);
const lightWords = (s) => terms(s).filter(w => !['light','lamp','bulb','the','of','a','in','at','my','our'].includes(w));

export function parseLightCommand(utterance, wakeWords = '', inventory = []) {
  const text = stripWakeWord(utterance, wakeWords).replace(/[.!?]+$/, '').replace(/\s+please$/i, '').trim()
    .replace(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?/i, '');
  const leading = /^(?:turn|switch) (on|off) (.+)$/i.exec(text);
  const trailing = /^(?:turn|switch) (.+) (on|off)$/i.exec(text);
  const level = /^(?:set|dim|brighten) (.+?) (?:to|at) (\d{1,3})\s*(?:percent|%)$/i.exec(text);
  const raw = leading?.[2] ?? trailing?.[1] ?? level?.[1];
  const query = raw?.replace(/^(?:the|my|our)\s+/i, '').trim();
  const named = query && inventory.some(e => {
    if (!e.entity_id.startsWith('light.')) return false;
    const q = lightWords(query).join(' ');
    const name = lightWords(e.name ?? e.entity_id.slice(6)).join(' ');
    return q && (q === name || (/\s\d+$/.test(q) && name.endsWith(' ' + q)));
  });
  if (!query || !(named || light.test(query) || /^light\.[a-z0-9_]+$/i.test(query))
    || /[;?!,]|\b(?:and|or|then|if|when|unless|not|except)\b/i.test(query)) return null;
  const power = leading?.[1] ?? trailing?.[2];
  return { domain: 'light', query, action: level ? 'set_brightness' : 'turn_' + power.toLowerCase(),
    ...(level ? {value:Number(level[2])} : {}) };
}

function isNumberedLightFamily(matches, query) {
  if (matches.length < 2 || matches.length > 6 || !/\b(?:lights|lamps|bulbs)\b/i.test(query)) return false;
  const q = lightWords(query);
  if (!q.length || q.some(w => /^(?:all|any|every|\d+)$/.test(w))) return false;
  const names = matches.map(e => lightWords(e.statusName ?? e.attributes?.friendly_name ?? e.entity_id));
  const numbers = names.map(w => w.at(-1));
  if (numbers.some(n => !/^\d+$/.test(n ?? '')) || new Set(numbers).size !== names.length) return false;
  const stem = names[0].slice(0,-1);
  return q.every(w => stem.includes(w)) && names.every(w => w.slice(0,-1).join(' ') === stem.join(' '));
}

export async function runLightCommand(intent, read, inventory, control, signal) {
  const { action, value } = intent;
  if (action === 'set_brightness' && (!Number.isInteger(value) || value < 0 || value > 100)) {
    return 'Please give me a brightness between 0 and 100 percent.';
  }
  try {
    const matches = await read(intent);
    if (!matches.length) return "I couldn't find that light in Home Assistant. Which light did you mean?";
    const label = e => e.statusName ?? e.attributes?.friendly_name ?? e.entity_id;
    if (matches.length > 1 && !isNumberedLightFamily(matches,intent.query)) {
      return 'I found more than one match: ' + matches.slice(0,3).map(label).join(', ') + '. Which light did you mean?';
    }
    const allowed = new Set(inventory.filter(e => e.entity_id.startsWith('light.')).map(e => e.entity_id));
    if (matches.some(e => !allowed.has(e.entity_id) ||
      (Array.isArray(e.attributes?.entity_id) && e.attributes.entity_id.some(id => !allowed.has(id))))) {
      return "I can't safely control every matched light right now.";
    }
    const confirmed = [], unavailable = [], unconfirmed = [];
    for (const e of matches) {
      if (signal?.aborted) return null;
      if (!/^(?:on|off)$/.test(e.state)) { unavailable.push(label(e)); continue; }
      const modes = e.attributes?.supported_color_modes;
      if (action === 'set_brightness' && (!Array.isArray(modes) ||
        !modes.some(m => ['brightness','color_temp','hs','xy','rgb','rgbw','rgbww','white'].includes(m)))) {
        unconfirmed.push(label(e)); continue;
      }
      try {
        const args = {entity_id:e.entity_id,action,...(value !== undefined ? {value} : {})};
        const r = await control(args,signal);
        (r?.accepted === true && !r.error ? confirmed : unconfirmed).push(label(e));
      } catch { unconfirmed.push(label(e)); }
    }
    const what = action === 'set_brightness' ? 'set brightness to ' + value + ' percent' : action.replace('_',' ');
    return [
      confirmed.length && 'Home Assistant accepted the request to ' + what + ' for ' + confirmed.join(' and ') + '.',
      unavailable.length && 'Home Assistant reports these lights are unavailable: ' + unavailable.join(' and ') + '.',
      unconfirmed.length && 'I could not confirm the request for ' + unconfirmed.join(' and ') + '.',
    ].filter(Boolean).join(' ');
  } catch { return "I couldn't confirm the light request with Home Assistant."; }
}

export function findDeviceMatches(states, intent, inventory) {
  const candidates = states.filter((s) => s.entity_id.startsWith(intent.domain + '.'));
  const q = intent.query.toLowerCase();
  const exact = candidates.find((s) => s.entity_id === q);
  if (exact) return [exact];
  const words = terms(q);
  if (!words.length || /^[a-z]+\.[a-z0-9_]+$/i.test(q)) return [];
  const names = new Map(inventory.map((e) => [e.entity_id,e.name]));
  const labelFor = (s) => names.get(s.entity_id) ?? s.attributes?.friendly_name ?? s.entity_id;
  if (intent.domain === 'light') {
    const label = lightWords(q).join(' ');
    const labeled = label && candidates.filter(s => [names.get(s.entity_id),s.attributes?.friendly_name,s.entity_id.slice(6)]
      .some(name => name && lightWords(name).join(' ') === label));
    if (labeled?.length === 1) return [{ ...labeled[0], statusName: labelFor(labeled[0]) }];
  }
  if (intent.domain === 'cover' && words.length > 1) {
    const label = words.join(' ');
    const labeled = candidates.filter((s) => [names.get(s.entity_id), s.attributes?.friendly_name]
      .some((name) => name && terms(name).join(' ') === label));
    if (labeled.length === 1) return [{ ...labeled[0], statusName: labelFor(labeled[0]) }];
  }
  const synonyms = new Set(intent.domain === 'light' ? ['light','lamp','bulb'] : ['shade','blind','curtain','cover']);
  const specific = words.filter((w) => !synonyms.has(w) && !['a','the','of','in','at','all','any','my'].includes(w));
  return candidates.filter((s) => {
    const keys = terms([s.entity_id.split('.').slice(1).join('.'),s.attributes?.friendly_name,names.get(s.entity_id)].filter(Boolean).join(' '));
    return specific.every((w) => keys.includes(w));
  }).map((s) => ({...s, statusName: names.get(s.entity_id) ?? s.attributes?.friendly_name ?? s.entity_id}));
}

// A short answer to a device clarification must select an offered entity,
// never turn into a command or answer from the old snapshot.
export function resolveStatusFollowup(utterance, pending, now = Date.now()) {
  if (!pending || now >= pending.expiresAt) return null;
  const query = utterance.trim().replace(/[\s.!?]+$/, '').replace(/^(?:the|my) /i, '')
    .replace(/\s+(?:one|please)$/i, '').trim();
  if (!/^[\p{L}\p{N} ._-]+$/u.test(query) || /\b(?:turn|switch|close|open|raise|lower|stop|set|dim|toggle|and|or)\b/i.test(query)) return null;
  const names = pending.matches.map((s) => ({entity_id:s.entity_id,name:s.statusName ?? s.attributes?.friendly_name ?? ''}));
  const matches = findDeviceMatches(pending.matches, { ...pending.intent, query }, names);
  if (matches.length !== 1) return null;
  return { ...pending.intent, query: matches[0].entity_id };
}

export async function answerDeviceStatus(intent, read) {
  try {
    const matches = await read(intent);
    if (!matches.length) return "I couldn't find that device in Home Assistant. Which device did you mean?";
    if (intent.domain === 'light' && isNumberedLightFamily(matches,intent.query)) {
      return 'Home Assistant reports: ' + matches.map(s =>
        (s.statusName ?? s.attributes?.friendly_name ?? s.entity_id) + ' is ' + describeLight(s.state,s.attributes?.brightness,intent.includeLevel)
      ).join('; ') + '.';
    }
    if (matches.length > 1) {
      const labels = matches.slice(0, 3).map((s) => s.statusName ?? s.attributes?.friendly_name ?? s.entity_id);
      return 'I found more than one match: ' + labels.join(', ') + (matches.length > 3 ? ', and others' : '') + '. Which room or device did you mean?';
    }
    const [{ state, attributes = {} }] = matches;
    if (intent.domain === 'light') {
      if (state !== 'on' && state !== 'off') return 'Home Assistant cannot confirm whether it is on right now.';
      return 'Home Assistant reports it is ' + describeLight(state, attributes.brightness, intent.includeLevel) + '.';
    }
    const groupMembers = matches[0].statusMembers;
    if (groupMembers?.length) {
      const descriptions = groupMembers.slice(0, 6).map(({ label, state, position }) =>
        label + ': ' + describeShade(state, position));
      const extra = groupMembers.length > 6 ? ' Other shades are in the group.' : '';
      return 'Home Assistant reports: ' + descriptions.join('; ') + '.' + extra;
    }
    return 'Home Assistant ' + (state === 'unavailable' || state === 'unknown'
      ? 'cannot confirm the shade position right now.'
      : 'reports ' + describeShade(state, attributes.current_position) + '.');
  } catch {
    return "I couldn't check Home Assistant just now, so I don't know the current state.";
  }
}

function describeShade(state, position) {
  const valid = Number.isFinite(position) && position >= 0 && position <= 100;
  const level = valid && (position === 0 ? 'closed' : position === 100 ? 'fully open' : position + ' percent open');
  if (state === 'opening' || state === 'closing') {
    if (!level) return 'marked as ' + state + ', position unavailable';
    if (position === 0 || position === 100) {
      const atEnd = position === 100 ? '100 percent open' : '0 percent open';
      return atEnd + '; still marks it as ' + state + ', but movement is unconfirmed';
    }
    return level + ' and marked as ' + state;
  }
  if (state !== 'open' && state !== 'closed') return 'position unavailable';
  if (!level) return 'it is ' + state + ', but is not reporting a position';
  if ((position === 0 && state === 'open') || (position > 0 && state === 'closed')) {
    return 'conflicting shade readings; position unconfirmed';
  }
  return 'it is ' + level;
}

function describeLight(state, brightness, includeLevel) {
  if (state === 'off') return 'off';
  if (state !== 'on') return 'in an unconfirmed state';
  if (!includeLevel) return 'on';
  if (!Number.isFinite(brightness) || brightness < 0 || brightness > 255) return 'on, but Home Assistant is not reporting a brightness level';
  const pct = brightness === 255 ? 100 : Math.min(99, Math.round(brightness * 100 / 255));
  return 'on at ' + pct + ' percent brightness';
}
