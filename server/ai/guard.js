// Grounding guard: an AI-written sentence is only accepted if every number it states and
// every player it names can be found in the facts it was given. Otherwise we throw it away
// and fall back to a deterministic answer. This is what stops the model inventing stats.
import { SQUADS } from '../simulator.js';

const WORD_NUMBERS = {
  zero: 0, nil: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  hundred: 100, century: 100, 'half-century': 50, 'half century': 50, double: null,
};

/** Every number stated in a piece of text, as strings normalised like "12" or "4.2". */
export function numbersIn(text) {
  const out = new Set();
  const lower = String(text).toLowerCase();
  for (const m of lower.matchAll(/\d+(?:\.\d+)?/g)) out.add(normNum(m[0]));
  for (const [word, n] of Object.entries(WORD_NUMBERS)) {
    if (n === null) continue;
    const re = new RegExp(`\\b${word.replace(' ', '\\s+')}\\b`, 'i');
    if (re.test(lower)) out.add(String(n));
  }
  return out;
}

function normNum(s) {
  const n = Number(s);
  if (Number.isNaN(n)) return s;
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/** Every number that appears anywhere inside a facts object. */
export function factNumbers(facts) {
  const out = new Set();
  const walk = (v) => {
    if (v === null || v === undefined) return;
    if (typeof v === 'number') {
      out.add(normNum(String(v)));
      if (!Number.isInteger(v)) out.add(String(Math.round(v * 10) / 10)); // 7.83 may be said as 7.8
    } else if (typeof v === 'string') {
      for (const m of v.matchAll(/\d+(?:\.\d+)?/g)) out.add(normNum(m[0]));
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(facts);
  return out;
}

const ALL_PLAYERS = Object.values(SQUADS).flat();

/** Players (from any squad) mentioned in the text, by full name or unique surname. */
export function playersIn(text) {
  const found = new Set();
  const lower = String(text).toLowerCase();
  for (const name of ALL_PLAYERS) {
    const [first, ...rest] = name.toLowerCase().split(' ');
    const last = rest.join(' ');
    if (lower.includes(name.toLowerCase())) found.add(name);
    else if (last && new RegExp(`\\b${last}\\b`).test(lower) && !['iyer', 'kumar', 'das', 'raj'].includes(last)) found.add(name);
    else if (new RegExp(`\\b${first}\\b`).test(lower) && ALL_PLAYERS.filter((p) => p.toLowerCase().startsWith(`${first} `)).length === 1) found.add(name);
  }
  return found;
}

/**
 * @returns {{ok: boolean, badNumbers: string[], badPlayers: string[]}}
 * `extraAllowed` lets numbers that appear in the user's own question be echoed back.
 */
export function checkGrounded(text, facts, { extraAllowed = [] } = {}) {
  const allowed = factNumbers(facts);
  for (const n of extraAllowed) allowed.add(normNum(String(n)));
  const badNumbers = [...numbersIn(text)].filter((n) => !allowed.has(n));
  const factText = JSON.stringify(facts);
  const badPlayers = [...playersIn(text)].filter((p) => !factText.includes(p));
  return { ok: badNumbers.length === 0 && badPlayers.length === 0, badNumbers, badPlayers };
}

export function oneLine(text, max = 220) {
  let s = String(text || '').replace(/\s+/g, ' ').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  if (s.length > max) s = `${s.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
  return s;
}
