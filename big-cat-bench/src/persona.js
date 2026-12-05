// The bot's character sheet: persona.md (or PERSONA_FILE), read once at
// startup and placed at the top of the system prompt by both brains.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEFAULT_FILE = fileURLToPath(new URL('../persona.md', import.meta.url));
const FALLBACK = 'You are a compact, friendly home assistant robot.';

/** Persona text for the system prompt, with HTML comments stripped. */
export function personaPrompt() {
  const file = process.env.PERSONA_FILE || DEFAULT_FILE;
  let text = '';
  try {
    text = readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim();
  } catch (e) {
    console.warn(`[persona] could not read ${file}: ${e.message}`);
  }
  if (!text) {
    console.warn('[persona] no persona text — using the built-in default');
    return FALLBACK;
  }
  console.log(`[persona] loaded ${file} (${text.length} chars)`);
  return text;
}
