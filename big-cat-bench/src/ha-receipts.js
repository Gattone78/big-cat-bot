// Device confirmations are rendered from this turn's Home Assistant receipts,
// never from model prose or an earlier conversation turn.
const deviceWords = /\b(?:lights?|lamps?|bulbs?|shades?|blinds?|curtains?|fans?|switch(?:es)?|thermostats?|a\/?c|heating|air conditioning|speakers?|sonos|tv|television|media players?|volume|temperature|outlets?|plugs?|roomba|vacuums?|scenes?|garage|locks?|devices?)\b/i;
const reference = (text, inventory) => {
  if (deviceWords.test(text)) return true;
  const normalized = ' ' + text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu,' ').replace(/\s+/g,' ') + ' ';
  return inventory.some(e => {
    const name = (e.name ?? '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu,' ').trim();
    return name.length >= 4 && normalized.includes(' ' + name + ' ');
  });
};

export function deviceOperationRequest(text, inventory = []) {
  const clean = text.trim().replace(/^(?:(?:hey[, ]+)?jaspe?r[, :.!-]*)/i,'')
    .replace(/^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i,'');
  if (!/^(?:turn|switch|set|toggle|start|stop|pause|resume|play|skip|open|close|raise|lower|dim|brighten|mute|unmute|activate|run)\b/i.test(clean)) return false;
  return reference(clean, inventory) || /^(?:turn|switch)\s+(?:on|off)\b|^(?:turn|switch|toggle|open|close|set|raise|lower|stop|start)\s+(?:it|them)\b/i.test(clean);
}

export function deviceQuestion(text, inventory = []) {
  return reference(text, inventory) && /\b(?:on|off|open|closed|opening|closing|running|playing|status|state|set to|temperature|level|brightness|bright|speed|volume|right now)\b/i.test(text)
    && /\b(?:is|are|what|how|check|tell me|do you know)\b/i.test(text);
}

const printable = (value) => String(value ?? '').replace(/[\u0000-\u001f]+/g,' ').trim().slice(0,90);
const readableAction = (action) => ({
  turn_on:'turn on', turn_off:'turn off', toggle:'toggle', set_temperature:'set the temperature for',
  set_brightness:'set the brightness for', set_volume:'set the volume for', set_position:'set the position for',
  play:'start playback on', pause:'pause playback on', next_track:'skip to the next track on', previous_track:'go to the previous track on',
})[action] ?? 'control';

export function deviceReceiptReply({ text = '', draft = '', receipts = [], inventory = [], autonomous = false }) {
  const actions = receipts.filter(e => e.kind === 'control_entity');
  if (actions.length) return actions.slice(0,6).map(({ args, result }) => {
    const target = printable(result?.name ?? inventory.find(e => e.entity_id === args.entity_id)?.name ?? args.entity_id) || 'that device';
    if (result?.accepted === true && !result.error) {
      return 'Home Assistant accepted the request to ' + readableAction(args.action) + ' ' + target + '.';
    }
    return 'I could not confirm a Home Assistant command for ' + target + '.';
  }).join(' ') + (actions.length > 6 ? ' There were additional command results.' : '');

  const askedState = deviceQuestion(text, inventory);
  if (askedState) {
    const found = receipts.filter(e => e.kind === 'get_state').flatMap(e => e.result?.matches ?? []);
    const unique = [...new Map(found.map(x=>[x.entity_id,x])).values()];
    if (!unique.length) return "I couldn't verify that device's current state in Home Assistant. What's its exact name?";
    return 'Home Assistant reports: ' + unique.slice(0,5).map(x => {
      const state = printable(x.state);
      if (!state || /^(?:unavailable|unknown)$/i.test(state)) return printable(x.name ?? x.entity_id) + ': state unavailable';
      const details = [];
      if (Number.isFinite(x.temperature)) details.push('set point ' + x.temperature);
      if (Number.isFinite(x.current_temperature)) details.push('current temperature ' + x.current_temperature);
      if (Number.isFinite(x.brightness_pct) && state === 'on') details.push(x.brightness_pct + ' percent brightness');
      if (Number.isFinite(x.volume_level)) details.push(Math.round(x.volume_level * 100) + ' percent volume');
      if (Number.isFinite(x.current_position)) details.push(x.current_position + ' percent open');
      return printable(x.name ?? x.entity_id) + ': ' + state + (details.length ? ', ' + details.join(', ') : '');
    }).join('; ') + (unique.length > 5 ? '; more devices matched.' : '.');
  }

  if (deviceOperationRequest(text, inventory)) return "I didn't send a Home Assistant command. What's the exact device name?";
  // Also reject model-authored hardware confirmations on misclassified turns.
  // Limit to operational wording so general device advice remains available.
  const claimsAction = /\b(?:i(?:'ve| have| just)?\s+(?:turned|switched|set|opened|closed|dimmed|raised|lowered|paused|started|stopped|activated|muted)|(?:is|are)\s+(?:now\s+)?(?:on|off|open|closed|running)|(?:has|have)\s+been\s+(?:turned|switched|set|opened|closed|paused|started|stopped)|done|all set)\b/i.test(draft);
  if (claimsAction && (reference(text,inventory) || reference(draft,inventory))) {
    return autonomous ? 'SKIP' : "I haven't verified a change in Home Assistant.";
  }
  return draft;
}
