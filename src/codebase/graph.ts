import * as fs from 'fs';
import { FileMeta } from '../types';
import { WorkspaceIndexer } from './indexer';

// Forward + reverse import graph. We don't run a full parser — regex extraction
// catches >95% of real imports and never throws on syntactically broken files.

const JS_PATTERNS = [
  /(?:^|\s)import\s+(?:[^'"\n]+from\s+)?['"]([^'"\n]+)['"]/g,
  /(?:^|\s)require\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  /(?:^|\s)import\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];

const PY_PATTERNS = [
  /(?:^|\s)from\s+([.\w]+)\s+import\s+/g,
  /(?:^|\s)import\s+([.\w]+)/g,
];

interface GraphState {
  // forward[A] = set of files A imports
  forward: Map<string, Set<string>>;
  // reverse[B] = set of files that import B
  reverse: Map<string, Set<string>>;
}

export class ImportGraph {
  private state: GraphState = { forward: new Map(), reverse: new Map() };
  private built = false;

  constructor(private indexer: WorkspaceIndexer) {
    indexer.onChanged(() => { this.built = false; });
  }

  async ensureBuilt(): Promise<void> {
    if (this.built) return;
    this.state = { forward: new Map(), reverse: new Map() };
    for (const meta of this.indexer.list()) {
      if (!isImportableLanguage(meta)) continue;
      try {
        const text = await fs.promises.readFile(meta.absPath, 'utf8');
        const imports = extractImports(text, meta);
        for (const imp of imports) {
          const target = this.indexer.resolveImport(meta.relPath, imp);
          if (!target) continue;
          addEdge(this.state.forward, meta.relPath, target.relPath);
          addEdge(this.state.reverse, target.relPath, meta.relPath);
        }
      } catch { /* skip unreadable */ }
    }
    this.built = true;
  }

  /** Files imported by `relPath`. */
  forward(relPath: string): string[] {
    return Array.from(this.state.forward.get(relPath) ?? []);
  }

  /** Files that import `relPath`. */
  reverse(relPath: string): string[] {
    return Array.from(this.state.reverse.get(relPath) ?? []);
  }

  // BFS up to `maxDepth`. Returns map: relPath -> distance (1 = direct).
  // Cycles are handled by the visited set.
  neighbors(relPath: string, maxDepth: number, direction: 'forward' | 'reverse' | 'both'): Map<string, number> {
    const out = new Map<string, number>();
    const visited = new Set<string>([relPath]);
    let frontier = [relPath];
    for (let depth = 1; depth <= maxDepth; depth++) {
      const next: string[] = [];
      for (const node of frontier) {
        const edges: string[] = [];
        if (direction !== 'reverse') edges.push(...this.forward(node));
        if (direction !== 'forward') edges.push(...this.reverse(node));
        for (const e of edges) {
          if (visited.has(e)) continue;
          visited.add(e);
          if (!out.has(e)) out.set(e, depth);
          next.push(e);
        }
      }
      if (next.length === 0) break;
      frontier = next;
    }
    return out;
  }
}

function addEdge(map: Map<string, Set<string>>, from: string, to: string): void {
  let s = map.get(from);
  if (!s) { s = new Set(); map.set(from, s); }
  s.add(to);
}

function isImportableLanguage(meta: FileMeta): boolean {
  return ['javascript', 'typescript', 'python'].includes(meta.language);
}

function extractImports(text: string, meta: FileMeta): string[] {
  const patterns = meta.language === 'python' ? PY_PATTERNS : JS_PATTERNS;
  const out = new Set<string>();
  for (const p of patterns) {
    p.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.exec(text)) !== null) {
      const raw = m[1];
      // For python `from .foo import x`, treat `.foo` as `./foo`.
      if (meta.language === 'python') {
        if (raw.startsWith('.')) {
          // Convert dotted relative path to ./foo/bar.
          const ups = raw.match(/^\.+/)?.[0].length ?? 0;
          const rest = raw.slice(ups).replace(/\./g, '/');
          out.add('.' + '/..'.repeat(Math.max(ups - 1, 0)) + (rest ? '/' + rest : ''));
        }
        // Skip absolute python imports — we can't resolve them without sys.path.
      } else {
        out.add(raw);
      }
    }
  }
  return Array.from(out);
}
