/**
 * Where the search text sits inside a line of text, for marking every occurrence (the server marks
 * only the first). Mirrors the engine that answered, not the sort: a literal or regular expression
 * when grep answered (regex, Match case, or grep standing in for an index that is not ready), and
 * each word, the last one also as a prefix, ignoring case, when the index answered. Pure, shared by
 * the screen, the preview and the chat rows.
 */

export interface HighlightQuery {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  /** The index answered: mark each word in any case. False when grep matched the text as written. */
  ranked: boolean;
}

export interface Range { start: number; end: number }
export type Segment = { text: string; mark: boolean };

const MAX_RANGES = 60;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Unicode-aware when the engine allows it; built at runtime so an older engine never fails to load. */
function wordChars(): { split: RegExp; test: RegExp; unicode: boolean } {
  try {
    return { split: new RegExp("[^\\p{L}\\p{N}]+", "u"), test: new RegExp("[\\p{L}\\p{N}]", "u"), unicode: true };
  } catch {
    return { split: /[^A-Za-z0-9\u00C0-\uFFFF]+/, test: /[A-Za-z0-9\u00C0-\uFFFF]/, unicode: false };
  }
}

interface RankedWords { words: string[]; letter: string; unicode: boolean; split: RegExp }

/** The words ranked search matches on, as FTS5 tokenises them (letters and digits). */
function rankedWords(query: string): RankedWords | null {
  const chars = wordChars();
  const words = query.split(/\s+/).map((word) => word.replace(/["*]/g, "")).filter((word) => chars.test.test(word));
  if (words.length === 0) return null;
  return { words, letter: chars.unicode ? "[\\p{L}\\p{N}]" : "[A-Za-z0-9\\u00C0-\\uFFFF]", unicode: chars.unicode, split: chars.split };
}

/** One word at a word start, with whatever letters follow it: close to the index's stemming and last-word prefix. */
function wordSource(word: string, { letter, split }: RankedWords): string {
  return `${word.split(split).filter(Boolean).map(escapeRegExp).join(`(?:(?!${letter}).)+`)}${letter}*`;
}

function wordRegExp(sources: string[], words: string[], ranked: RankedWords, global: boolean): RegExp {
  try {
    return new RegExp(`(?<!${ranked.letter})(?:${sources.join("|")})`, `${global ? "g" : ""}i${ranked.unicode ? "u" : ""}`);
  } catch {
    // An engine without lookbehind still finds the words themselves.
    return new RegExp(words.map(escapeRegExp).join("|"), global ? "gi" : "i");
  }
}

/** Every word of the query, any case: marks the lines the index answered with. */
function rankedPattern(query: string): RegExp | null {
  const ranked = rankedWords(query);
  return ranked ? wordRegExp(ranked.words.map((word) => wordSource(word, ranked)), ranked.words, ranked, true) : null;
}

/**
 * One pattern per word, so a name can be required to hold every word the way the index requires
 * every term (in any order, any case). Null when the query has no word the index would match.
 */
export function indexedWordPatterns(query: string): RegExp[] | null {
  const ranked = rankedWords(query);
  return ranked ? ranked.words.map((word) => wordRegExp([wordSource(word, ranked)], [word], ranked, false)) : null;
}

export function buildPattern(q: HighlightQuery): RegExp | null {
  const query = q.query;
  if (query.trim().length === 0) return null;
  if (q.ranked && !q.regex) return rankedPattern(query);
  try {
    return new RegExp(q.regex ? query : escapeRegExp(query), q.caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
}

export function highlightRanges(text: string, q: HighlightQuery, pattern = buildPattern(q)): Range[] {
  if (!pattern || !text) return [];
  const ranges: Range[] = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match && ranges.length < MAX_RANGES; match = pattern.exec(text)) {
    if (match[0].length === 0) { pattern.lastIndex += 1; continue; }
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}

/** Splits text into plain and marked runs. `fallback` marks a known span when the pattern finds none. */
export function segments(text: string, q: HighlightQuery, fallback?: Range | null, pattern?: RegExp | null): Segment[] {
  let ranges = highlightRanges(text, q, pattern === undefined ? buildPattern(q) : pattern);
  if (ranges.length === 0 && fallback && fallback.end > fallback.start) ranges = [fallback];
  if (ranges.length === 0) return [{ text, mark: false }];
  const out: Segment[] = [];
  let at = 0;
  for (const range of ranges) {
    if (range.start > at) out.push({ text: text.slice(at, range.start), mark: false });
    out.push({ text: text.slice(range.start, range.end), mark: true });
    at = range.end;
  }
  if (at < text.length) out.push({ text: text.slice(at), mark: false });
  return out;
}
