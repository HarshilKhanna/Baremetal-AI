import { Chunk } from '../types';

// Approximate symbol frequency counter. d independent hashes × w counters per
// row. Estimate is the min across rows — overestimates with bounded error,
// never underestimates. d=4, w=2048 keeps memory at 32 KB and gives ~ε=0.0005
// false-positive rate on workspace-sized streams (a few hundred thousand
// references). No deletion: file edits leave stale counts behind, which is
// fine because the sketch is a *signal*, not a source of truth.
export class CountMinSketch {
  private rows: Uint32Array[];

  constructor(private d = 4, private w = 2048) {
    this.rows = Array.from({ length: d }, () => new Uint32Array(w));
  }

  add(key: string, count = 1): void {
    for (let i = 0; i < this.d; i++) {
      this.rows[i][hash(key, i) % this.w] += count;
    }
  }

  estimate(key: string): number {
    let min = Infinity;
    for (let i = 0; i < this.d; i++) {
      const v = this.rows[i][hash(key, i) % this.w];
      if (v < min) min = v;
    }
    return min === Infinity ? 0 : min;
  }

  reset(): void {
    for (const r of this.rows) r.fill(0);
  }
}

// FNV-1a with a per-row seed mixed into the basis. Cheap, well-distributed
// for short identifier strings. Good enough for a sketch.
function hash(s: string, seed: number): number {
  let h = (2166136261 ^ Math.imul(seed + 1, 16777619)) >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Identifiers we never want to count — they're noise that drags every chunk's
// score toward the same value. Keeping the list small on purpose; over-aggressive
// stoplisting hides real signal (e.g. "request" or "response" can be the user's
// actual target in a web codebase).
const STOPWORDS = new Set([
  'the', 'and', 'for', 'this', 'that', 'with', 'from', 'into', 'have', 'has',
  'not', 'are', 'was', 'will', 'you', 'your', 'can', 'but', 'all', 'any',
  'true', 'false', 'null', 'undefined', 'void', 'return', 'const', 'let',
  'var', 'function', 'class', 'import', 'export', 'default', 'async', 'await',
  'new', 'typeof', 'instanceof', 'string', 'number', 'boolean', 'object',
  'array', 'else', 'for', 'while', 'break', 'continue', 'try', 'catch',
  'throw', 'finally', 'switch', 'case', 'def', 'self', 'cls', 'pass', 'lambda',
  'print', 'len', 'range', 'list', 'dict', 'set', 'tuple', 'int', 'str',
]);

export function extractSymbols(text: string): Set<string> {
  const out = new Set<string>();
  const re = /[A-Za-z_$][\w$]{2,}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const tok = m[0];
    if (STOPWORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

// Tracks which symbols belong to which chunks plus a CMS over all references.
// At query time, scoreChunk weights matches by symbol rarity — a chunk that
// shares the user's bespoke symbol "OllamaClient" is worth far more than one
// that shares the project-wide symbol "config".
export class SymbolIndex {
  private chunkSymbols = new Map<string, Set<string>>();
  private cms = new CountMinSketch();

  add(chunk: Chunk): void {
    const prev = this.chunkSymbols.get(chunk.id);
    if (prev) return; // already indexed; avoid double-counting the CMS
    const syms = extractSymbols(chunk.content);
    if (chunk.symbolName) syms.add(chunk.symbolName);
    this.chunkSymbols.set(chunk.id, syms);
    for (const s of syms) this.cms.add(s);
  }

  removeFile(relPath: string): void {
    const prefix = relPath + ':';
    for (const id of Array.from(this.chunkSymbols.keys())) {
      if (id.startsWith(prefix)) this.chunkSymbols.delete(id);
    }
    // CMS doesn't support deletion. Drift is acceptable — if it grows, callers
    // can call resetCms() during a full reindex.
  }

  resetCms(): void {
    this.cms.reset();
    for (const syms of this.chunkSymbols.values()) {
      for (const s of syms) this.cms.add(s);
    }
  }

  // Bump the CMS for symbols mentioned in the user's message. This makes
  // repeated queries on the same identifier raise its weight slightly —
  // a cheap form of session memory.
  recordQuery(symbols: Iterable<string>): void {
    for (const s of symbols) this.cms.add(s);
  }

  estimate(symbol: string): number {
    return this.cms.estimate(symbol);
  }

  // Score a chunk for a given query-symbol set. Rare symbols (low CMS count)
  // contribute more than common ones — IDF-style weighting using log dampening.
  scoreChunk(chunkId: string, querySymbols: Set<string>): number {
    const set = this.chunkSymbols.get(chunkId);
    if (!set || querySymbols.size === 0) return 0;
    let score = 0;
    for (const s of querySymbols) {
      if (!set.has(s)) continue;
      const freq = this.cms.estimate(s);
      score += 1 / Math.log(2 + freq);
    }
    return score;
  }
}
