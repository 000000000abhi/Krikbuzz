// Grounding guard. An AI-written sentence is accepted only if:
//   1. every number it states exists in the facts it was given,
//   2. every player it names exists in those facts, and so does every other capitalised
//      name-like phrase (strict mode, so "Virat Kohli" can't slip in), and
//   3. (Ask only) every number is bound to a field the model cited, so a real value can't be
//      attached to the wrong stat.
// Anything else is thrown away and replaced by a deterministic answer or a refusal.
import { SQUADS } from '../simulator.js';

const UNITS = { zero: 0, nil: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const ORDINALS = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  eleventh: 11, twelfth: 12, twentieth: 20,
};
const IDIOMS = [
  [/\bhalf[\s-]+century\b/g, 50], [/\bcentury\b/g, 100], [/\bton\b/g, 100], [/\bhundred\b/g, 100],
  [/\bdozen\b/g, 12], [/\ba\s+pair\b/g, 2], [/\bduck\b/g, 0], [/\bmaiden\b/g, 0], [/\bhat[\s-]?trick\b/g, 3],
];

function normNum(s) {
  const n = Number(s);
  if (Number.isNaN(n)) return s;
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/** Every number stated in a piece of text, normalised like "12" or "4.2". */
export function numbersIn(text) {
  const out = new Set();
  let lower = String(text).toLowerCase();
  // Ordinal digits ("3rd") and plain digits.
  for (const m of lower.matchAll(/\d+(?:\.\d+)?/g)) out.add(normNum(m[0]));
  for (const [re, n] of IDIOMS) if (re.test(lower)) out.add(String(n));
  // Compound words first ("twenty-three", "forty five"), then remove them so parts aren't re-read.
  const tens = Object.keys(TENS).join('|');
  const units = Object.keys(UNITS).filter((u) => u !== 'zero' && u !== 'nil').join('|');
  lower = lower.replace(new RegExp(`\\b(${tens})[\\s-]+(${units})\\b`, 'g'), (_, t, u) => {
    out.add(String(TENS[t] + UNITS[u]));
    return ' ';
  });
  for (const [w, n] of Object.entries({ ...UNITS, ...TEENS, ...TENS, ...ORDINALS })) {
    if (new RegExp(`\\b${w}\\b`).test(lower)) out.add(String(n));
  }
  return out;
}

/** Every number that appears anywhere inside a value (object, array, string or number). */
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
// Surnames / first names that are also ordinary English words: only match them as full names.
const AMBIGUOUS = new Set(['pal', 'harsh', 'dev', 'nag', 'raj', 'das', 'gill', 'sen', 'roy', 'bose', 'shah', 'rao', 'kumar', 'iyer', 'naik', 'mitra', 'saha', 'yash', 'ravi', 'hari', 'gaurav', 'rahul', 'mohit']);

/**
 * Players mentioned in the text: full name (any case), or an unambiguous single surname /
 * first name that the writer capitalised (so "hey pal" is not Anirban Pal).
 */
export function playersIn(text) {
  const found = new Set();
  const raw = String(text);
  const lower = raw.toLowerCase();
  for (const name of ALL_PLAYERS) {
    if (lower.includes(name.toLowerCase())) { found.add(name); continue; }
    for (const part of name.split(' ')) {
      if (AMBIGUOUS.has(part.toLowerCase())) continue;
      const uniqueWithin = ALL_PLAYERS.filter((p) => p.split(' ').includes(part)).length === 1;
      if (uniqueWithin && new RegExp(`\\b${part}\\b`).test(raw)) found.add(name);
    }
  }
  return found;
}

const SPAN_STOP = new Set(['The', 'A', 'An', 'After', 'In', 'At', 'On', 'By', 'For', 'With', 'Over', 'Innings', 'Game', 'Match', 'Top', 'Best', 'Last', 'This', 'That', 'He', 'She', 'They', 'It', 'I', 'Yes', 'No', 'So', 'And', 'But', 'Their', 'His', 'Her', 'Result', 'Target', 'Score', 'Wicket', 'Six', 'Four', 'Out', 'Not', 'Only', 'Both']);

// Ordinary words that make a Title Case Phrase "Like This One" not a person's name.
const COMMON = new Set(('who what which when where why how many much is are was were be been the a an top scorer best bowler bowlers batter '
  + 'score scores runs run rate most wicket wickets six sixes four fours over overs innings match game team teams player players ball balls left did '
  + 'has have does do in of for to and with by on at after current total target required need needs highest partnership strike economy extras wides '
  + 'wide dot dots last first second please tell me about now so far live hit hits took taken scored brilliant great good well played catch caught '
  + 'bowled boundary maiden result won win lost chase chasing powerplay death end start new big huge '
  + 'hey hi hello yo dear quick question thanks thank ok okay just curious siri google alexa claude krikbuzz bro bhai sir please '
  + 'cracking lovely superb shot magic oh wow what').split(' '));

// Real-world cricketers a model might drift towards. None of them is in this simulated game, so
// naming one (even in lower case or by surname alone) is always an invention.
const REAL_PLAYERS = ['kohli', 'virat', 'dhoni', 'tendulkar', 'sachin', 'rohit sharma', 'bumrah', 'jadeja', 'hardik', 'pandya', 'rishabh pant',
  'shubman', 'ashwin', 'shami', 'siraj', 'suryakumar', 'gavaskar', 'dravid', 'ganguly', 'sehwag', 'yuvraj', 'kapil dev', 'kumble',
  'babar azam', 'shaheen', 'rizwan', 'smith', 'warner', 'cummins', 'starc', 'maxwell', 'travis head', 'labuschagne', 'joe root', 'stokes',
  'buttler', 'anderson', 'stuart broad', 'williamson', 'boult', 'rabada', 'de kock', 'rashid khan', 'shakib', 'lara', 'ponting', 'warne'];
const REAL_RE = new RegExp(`\\b(${REAL_PLAYERS.join('|')})\\b`, 'i');

/** Real-world player names in the text that are not in the facts. */
export function realPlayersIn(text, factText) {
  const m = String(text).match(new RegExp(REAL_RE.source, 'gi')) || [];
  return [...new Set(m.map((x) => x.toLowerCase()))].filter((x) => !factText.toLowerCase().includes(x));
}

/** Capitalised multi-word name-like spans ("Virat Kohli", "Mumbai Monsoons"). */
export function nameSpans(text) {
  const spans = [];
  for (const m of String(text).matchAll(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g)) {
    const words = m[0].split(/\s+/);
    while (words.length && SPAN_STOP.has(words[0])) words.shift();
    if (words.length >= 2 && !words.some((w) => COMMON.has(w.toLowerCase()))) spans.push(words.join(' '));
  }
  return spans;
}

/**
 * @returns {{ok: boolean, badNumbers: string[], badPlayers: string[], badNames: string[]}}
 */
export function checkGrounded(text, facts, { strictNames = false } = {}) {
  const allowed = factNumbers(facts);
  const badNumbers = [...numbersIn(text)].filter((n) => !allowed.has(n));
  const factText = JSON.stringify(facts);
  const badPlayers = [...[...playersIn(text)].filter((p) => !factText.includes(p)), ...realPlayersIn(text, factText)];
  const badNames = strictNames ? nameSpans(text).filter((s) => !factText.includes(s)) : [];
  return { ok: !badNumbers.length && !badPlayers.length && !badNames.length, badNumbers, badPlayers, badNames };
}

/** Resolve a path like "innings[0].batting[2].runs" inside an object. */
export function resolvePath(obj, path) {
  if (typeof path !== 'string' || !path.trim()) return undefined;
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

const MAX_NUMBERS_PER_CITATION = 3; // a leaf like 21, "1.4" or "26/1"; a whole row would whitelist all its stats

/**
 * Binding check for Ask: each number in `text` must appear in the value of one of the
 * cited fact paths. Citations that don't resolve, or that point at a large subtree, fail.
 */
export function checkCitations(text, facts, citations) {
  // "first innings" / "second innings" are labels, not stats.
  const nums = [...numbersIn(String(text).replace(/\b(first|second|1st|2nd) innings\b/gi, 'innings'))];
  if (!nums.length) return { ok: true, unbound: [], badCitations: [] };
  if (!Array.isArray(citations) || !citations.length) return { ok: false, unbound: nums, badCitations: [] };
  const bound = new Set();
  const badCitations = [];
  for (const c of citations.slice(0, 20)) {
    const v = resolvePath(facts, c);
    // Only leaf fields bind numbers: citing an object (a player row, an over row) is rejected.
    const vn = v === undefined || (v !== null && typeof v === 'object') ? null : factNumbers(v);
    if (!vn || vn.size === 0 || vn.size > MAX_NUMBERS_PER_CITATION) { badCitations.push(c); continue; }
    vn.forEach((n) => bound.add(n));
  }
  const unbound = nums.filter((n) => !bound.has(n));
  return { ok: !unbound.length && !badCitations.length, unbound, badCitations };
}

export function oneLine(text, max = 220) {
  let s = String(text || '').replace(/\s+/g, ' ').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  if (s.length > max) s = `${s.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
  return s;
}
