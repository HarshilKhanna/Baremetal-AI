import { Chunk, ChunkKind, FileMeta } from '../types';
import { estimateTokens } from '../llm/context';
import { readFileFull } from './reader';

// Splits a file into chunks at function/class boundaries. Pure heuristic —
// regex for headers, brace-counting (JS/TS) or indent-tracking (Python) for
// the body. Files in unsupported languages or with no detected symbols become
// a single 'file' chunk; that keeps every file representable as a Chunk[]
// without special-casing downstream.

interface SymbolHeader {
  kind: 'function' | 'class';
  name: string;
  startLine: number;        // 1-indexed
  endLine: number;          // 1-indexed inclusive
}

export async function chunkFile(meta: FileMeta): Promise<Chunk[]> {
  const content = await readFileFull(meta.absPath);
  if (content === undefined) return [];
  return chunkContent(meta, content);
}

export function chunkContent(meta: FileMeta, content: string): Chunk[] {
  const lines = content.split('\n');
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return [];

  let symbols: SymbolHeader[] = [];
  if (meta.language === 'javascript' || meta.language === 'typescript') {
    symbols = findJsSymbols(lines);
  } else if (meta.language === 'python') {
    symbols = findPySymbols(lines);
  } else if (meta.language === 'markdown') {
    symbols = findMdSymbols(lines);
  }
  symbols = dedupeOverlap(symbols);

  if (symbols.length === 0) {
    return [makeChunk(meta, lines.slice(0), 1, lines.length, 'file')];
  }

  const chunks: Chunk[] = [];
  let cursor = 1;
  for (const sym of symbols) {
    if (sym.startLine > cursor) {
      const slice = lines.slice(cursor - 1, sym.startLine - 1);
      if (hasContent(slice)) {
        chunks.push(makeChunk(meta, slice, cursor, sym.startLine - 1, 'module'));
      }
    }
    const slice = lines.slice(sym.startLine - 1, sym.endLine);
    chunks.push(makeChunk(meta, slice, sym.startLine, sym.endLine, sym.kind, sym.name));
    cursor = sym.endLine + 1;
  }
  if (cursor <= lines.length) {
    const slice = lines.slice(cursor - 1);
    if (hasContent(slice)) {
      chunks.push(makeChunk(meta, slice, cursor, lines.length, 'module'));
    }
  }
  return chunks;
}

function makeChunk(
  meta: FileMeta,
  lines: string[],
  startLine: number,
  endLine: number,
  type: ChunkKind,
  name?: string,
): Chunk {
  const content = lines.join('\n');
  return {
    id: `${meta.relPath}:${startLine}-${endLine}`,
    filePath: meta.relPath,
    content,
    startLine,
    endLine,
    symbolName: name,
    type,
    tokens: estimateTokens(content),
  };
}

function hasContent(lines: string[]): boolean {
  for (const l of lines) if (l.trim().length > 0) return true;
  return false;
}

// JS/TS symbol headers we recognise. Top-level only — nested defs are folded
// into their parent because dedupeOverlap drops anything that starts before
// the previous chunk ended. Misses uncommon idioms (decorators, generators
// declared with `function*`) but those still fall into the surrounding
// 'module' chunk, so nothing is lost.
function findJsSymbols(lines: string[]): SymbolHeader[] {
  const out: SymbolHeader[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;

    if ((m = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([\w$]+)/.exec(line))) {
      const end = findJsBlockEnd(lines, i);
      out.push({ kind: 'function', name: m[1], startLine: i + 1, endLine: end + 1 });
      continue;
    }
    if ((m = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([\w$]+)/.exec(line))) {
      const end = findJsBlockEnd(lines, i);
      out.push({ kind: 'class', name: m[1], startLine: i + 1, endLine: end + 1 });
      continue;
    }
    if ((m = /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>/.exec(line))) {
      const end = findJsBlockEnd(lines, i);
      out.push({ kind: 'function', name: m[1], startLine: i + 1, endLine: end + 1 });
      continue;
    }
    if ((m = /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?function/.exec(line))) {
      const end = findJsBlockEnd(lines, i);
      out.push({ kind: 'function', name: m[1], startLine: i + 1, endLine: end + 1 });
      continue;
    }
  }
  return out;
}

// Brace counter. Ignores braces inside `'...'`, `"..."`, "`...`", `//...`, and
// `/* ... */`. Best-effort — escaped quotes inside strings are handled, but
// regex-literal `/.../` braces are not. Acceptable: worst case the chunk runs
// to EOF and we still get a usable (if oversized) chunk.
function findJsBlockEnd(lines: string[], start: number): number {
  let depth = 0;
  let opened = false;
  let inStr: '"' | "'" | '`' | null = null;
  let inBlockComment = false;

  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    let inLineComment = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];

      if (inLineComment) break;
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; j++; }
        continue;
      }
      if (inStr) {
        if (ch === '\\') { j++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '/' && next === '/') { inLineComment = true; break; }
      if (ch === '/' && next === '*') { inBlockComment = true; j++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') {
        depth--;
        if (opened && depth === 0) return i;
      }
    }
  }
  return lines.length - 1;
}

// Python: header indent decides the body. The body extends until we hit a
// non-blank line at <= header indent. Decorators on the line above are not
// included in the chunk; that's a deliberate trade-off for simplicity.
function findPySymbols(lines: string[]): SymbolHeader[] {
  const out: SymbolHeader[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    let kind: 'function' | 'class' | undefined;
    let name: string | undefined;
    let indent = 0;

    if ((m = /^(\s*)(?:async\s+)?def\s+([\w_]+)/.exec(line))) {
      kind = 'function';
      name = m[2];
      indent = m[1].length;
    } else if ((m = /^(\s*)class\s+([\w_]+)/.exec(line))) {
      kind = 'class';
      name = m[2];
      indent = m[1].length;
    }
    if (kind && name) {
      const end = findPyBlockEnd(lines, i, indent);
      out.push({ kind, name, startLine: i + 1, endLine: end + 1 });
    }
  }
  return out;
}

function findPyBlockEnd(lines: string[], start: number, headerIndent: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= headerIndent) return i - 1;
  }
  return lines.length - 1;
}

// Sort by start line; drop any symbol that starts inside the previous one.
// This collapses nested defs into their enclosing chunk — fine, because the
// parent will carry them.
function dedupeOverlap(symbols: SymbolHeader[]): SymbolHeader[] {
  const sorted = [...symbols].sort((a, b) => a.startLine - b.startLine);
  const out: SymbolHeader[] = [];
  let lastEnd = 0;
  for (const s of sorted) {
    if (s.startLine <= lastEnd) continue;
    out.push(s);
    lastEnd = s.endLine;
  }
  return out;
}

// Markdown: split at any header. This prevents the entire README from being
// one giant chunk that gets dropped by the BudgetAllocator.
function findMdSymbols(lines: string[]): SymbolHeader[] {
  const out: SymbolHeader[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,6})\s+(.*)/.exec(line))) {
      const end = findMdBlockEndAny(lines, i);
      out.push({ kind: 'function', name: m[2], startLine: i + 1, endLine: end + 1 });
    }
  }
  return out;
}

function findMdBlockEndAny(lines: string[], start: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (/^(#{1,6})\s+/.test(lines[i])) return i - 1;
  }
  return lines.length - 1;
}
