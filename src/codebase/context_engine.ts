import { createHash } from 'crypto';
import { Chunk, ContextEngine, FileMeta, Settings, Stratum, StratumName, SummarySource } from '../types';
import { WorkspaceIndexer } from './indexer';
import { ImportGraph } from './graph';
import { extractSymbols, SymbolIndex } from './symbols';
import { estimateTokens } from '../llm/context';
import { EmbeddingStore } from './embeddings';

// Fixed token-share per stratum. Sums to 1.0. Empty strata don't redistribute
// their share — that's deliberate. Stage 5 fills module-summary and
// codebase-summary; until then ~20% of the budget is intentionally unused so
// the *with*-summaries vs *without*-summaries comparison stays apples-to-apples.
export const STRATUM_RATIOS: Record<StratumName, number> = {
  'project-metadata': 0.10,
  'semantic-search': 0.30,
  'current-scope': 0.20,
  'direct-deps': 0.15,
  'recently-edited': 0.10,
  'module-summary': 0.10,
  'codebase-summary': 0.05,
};

const STRATUM_ORDER: StratumName[] = [
  'project-metadata',
  'semantic-search',
  'current-scope',
  'direct-deps',
  'recently-edited',
  'module-summary',
  'codebase-summary',
];

// Reserve a fraction of num_ctx for the system prompt, history, and the
// model's reply. 60% for context is a defensive default — small models on
// num_ctx=2048 can't afford to give context the whole window.
const CONTEXT_BUDGET_FRACTION = 0.60;
const MIN_BUDGET_TOKENS = 256;
const RECENT_FILES_CAP = 30;

export function deriveTokenBudget(settings: Settings): number {
  return Math.max(MIN_BUDGET_TOKENS, Math.floor(settings.numCtx * CONTEXT_BUDGET_FRACTION));
}

// ---------------------------------------------------------------------------
// CandidateGenerator: collects (stratum → chunk[]) without applying budgets.
// ---------------------------------------------------------------------------

export class CandidateGenerator {
  constructor(
    private indexer: WorkspaceIndexer,
    private graph: ImportGraph,
    private embeddings: EmbeddingStore,
  ) {}

  async generate(query: string, activeFile: string | undefined): Promise<Map<StratumName, Chunk[]>> {
    await this.graph.ensureBuilt();
    const out = new Map<StratumName, Chunk[]>();
    for (const name of STRATUM_ORDER) out.set(name, []);

    // Symbols mentioned in the user's message — used to rank direct-deps and
    // also folded into the CMS so repeated queries on the same identifier
    // raise its weight.
    const querySymbols = extractSymbols(query);
    const symbols = this.indexer.symbols;
    if (querySymbols.size > 0) symbols.recordQuery(querySymbols);

    const metaFiles = ['README.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'docker-compose.yml'];
    const metaChunks: Chunk[] = [];
    for (const file of metaFiles) {
      if (this.indexer.get(file)) {
        metaChunks.push(...(await this.indexer.getChunks(file)));
      }
    }
    out.set('project-metadata', metaChunks);

    out.set('semantic-search', await this.embeddings.search(query, 20));

    if (activeFile) {
      const chunks = await this.indexer.getChunks(activeFile);
      out.set('current-scope', rankWithinFile(chunks));
    }

    if (activeFile) {
      const fwd = this.graph.neighbors(activeFile, 3, 'forward');
      const rev = this.graph.neighbors(activeFile, 3, 'reverse');
      const dep: Array<{ rel: string; dist: number }> = [];
      for (const [rel, dist] of fwd) dep.push({ rel, dist });
      for (const [rel, dist] of rev) {
        if (!fwd.has(rel)) dep.push({ rel, dist: dist + 0.5 });
      }
      const directDepChunks: Chunk[] = [];
      for (const d of dep) {
        if (d.rel === activeFile) continue;
        const cs = await this.indexer.getChunks(d.rel);
        directDepChunks.push(...cs);
      }
      out.set('direct-deps', rankByFrequency(directDepChunks, querySymbols, symbols, dep));
    }

    // recently-edited replaces the old `git log` shellout with FileMeta.mtimeMs
    // sorting. No external process, no failures on non-git workspaces.
    const recentFiles = pickRecentFiles(this.indexer.list(), activeFile, RECENT_FILES_CAP);
    const recentChunks: Chunk[] = [];
    for (const meta of recentFiles) {
      const cs = await this.indexer.getChunks(meta.relPath);
      recentChunks.push(...rankWithinFile(cs));
    }
    out.set('recently-edited', recentChunks);

    const summaries = this.indexer.summaries;
    if (summaries) {
      out.set('module-summary', await this.buildModuleSummaryCandidates(summaries, querySymbols, symbols));
      out.set('codebase-summary', this.buildCodebaseSummaryCandidate(summaries));
    }

    return out;
  }

  private async buildModuleSummaryCandidates(
    summaries: SummarySource,
    querySymbols: Set<string>,
    symbols: SymbolIndex,
  ): Promise<Chunk[]> {
    const paths = summaries.listModulePaths();
    if (paths.length === 0) return [];
    const scored: Array<{ chunk: Chunk; score: number }> = [];
    for (const rel of paths) {
      const summary = summaries.getModuleSummary(rel);
      if (!summary) continue;
      const fileChunks = await this.indexer.getChunks(rel);
      let score = 0;
      for (const c of fileChunks) score += symbols.scoreChunk(c.id, querySymbols);
      scored.push({ chunk: makeSummaryChunk(rel, summary, 'module'), score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.map(s => s.chunk);
  }

  private buildCodebaseSummaryCandidate(summaries: SummarySource): Chunk[] {
    const text = summaries.getCodebaseSummary();
    if (!text) return [];
    return [makeSummaryChunk('<codebase>', text, 'codebase')];
  }
}

function makeSummaryChunk(relPath: string, summary: string, kind: 'module' | 'codebase'): Chunk {
  const label = kind === 'codebase' ? '(codebase summary)' : `(module summary)`;
  const content = `// ${relPath} ${label}\n${summary}`;
  const id = kind === 'codebase' ? 'summary:codebase' : `summary:module:${relPath}`;
  return {
    id,
    filePath: relPath,
    content,
    summary,
    startLine: 1,
    endLine: 1,
    type: 'module',
    tokens: estimateTokens(content),
  };
}

// Within a single file, prefer named symbols over module-level glue and put
// 'file' (whole-file fallback) chunks last.
function rankWithinFile(chunks: Chunk[]): Chunk[] {
  const kindWeight: Record<Chunk['type'], number> = {
    function: 3, class: 3, module: 1, file: 0,
  };
  return [...chunks].sort((a, b) => {
    const w = kindWeight[b.type] - kindWeight[a.type];
    if (w !== 0) return w;
    return a.startLine - b.startLine;
  });
}

// Rank direct-dep chunks by symbol-frequency overlap with the query, then by
// import-graph distance as a tiebreaker. This is the bit Stage 3 swapped in
// for the old git-log/recency hack.
function rankByFrequency(
  chunks: Chunk[],
  querySymbols: Set<string>,
  symbols: SymbolIndex,
  fileDistances: Array<{ rel: string; dist: number }>,
): Chunk[] {
  const distByFile = new Map<string, number>();
  for (const d of fileDistances) distByFile.set(d.rel, d.dist);
  const kindWeight: Record<Chunk['type'], number> = {
    function: 1, class: 1, module: 0.4, file: 0,
  };
  return [...chunks].sort((a, b) => {
    const sa = symbols.scoreChunk(a.id, querySymbols) + kindWeight[a.type];
    const sb = symbols.scoreChunk(b.id, querySymbols) + kindWeight[b.type];
    if (sa !== sb) return sb - sa;
    const da = distByFile.get(a.filePath) ?? 99;
    const db = distByFile.get(b.filePath) ?? 99;
    if (da !== db) return da - db;
    return a.startLine - b.startLine;
  });
}

function pickRecentFiles(files: FileMeta[], activeFile: string | undefined, cap: number): FileMeta[] {
  const filtered = activeFile
    ? files.filter(f => f.relPath !== activeFile)
    : files;
  return [...filtered]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, cap);
}

// ---------------------------------------------------------------------------
// BudgetAllocator: total token budget → per-stratum sub-budget.
// ---------------------------------------------------------------------------

export class BudgetAllocator {
  allocate(totalBudget: number, candidates: Map<StratumName, Chunk[]>): Stratum[] {
    const strata: Stratum[] = [];
    for (const name of STRATUM_ORDER) {
      const ratio = STRATUM_RATIOS[name];
      strata.push({
        name,
        budget: Math.floor(totalBudget * ratio),
        candidates: candidates.get(name) ?? [],
      });
    }
    return strata;
  }
}

// ---------------------------------------------------------------------------
// Packer: greedy fit candidates into per-stratum token budgets.
// Deduplicates by SHA1 of chunk content so the same code body never enters
// the prompt twice — a real concern once strata overlap (a recently-edited
// file is often also a direct dep). Stage 5 will produce summary chunks with
// different content from their source chunk, so summaries pass the dedup
// check by design.
// ---------------------------------------------------------------------------

export class Packer {
  pack(strata: Stratum[]): Chunk[] {
    const out: Chunk[] = [];
    const seen = new Set<string>();
    for (const s of strata) {
      let used = 0;
      for (const c of s.candidates) {
        const fp = fingerprint(c);
        if (seen.has(fp)) continue;
        if (used + c.tokens > s.budget) continue;
        seen.add(fp);
        out.push(c);
        used += c.tokens;
      }
    }
    return out;
  }
}

function fingerprint(c: Chunk): string {
  return createHash('sha1').update(c.content).digest('hex');
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class StratifiedContextEngine implements ContextEngine {
  private generator: CandidateGenerator;
  private allocator = new BudgetAllocator();
  private packer = new Packer();

  constructor(indexer: WorkspaceIndexer, graph: ImportGraph, embeddings: EmbeddingStore) {
    this.generator = new CandidateGenerator(indexer, graph, embeddings);
  }

  async buildContext(query: string, activeFile: string, tokenBudget: number): Promise<Chunk[]> {
    const candidates = await this.generator.generate(query, activeFile || undefined);
    const strata = this.allocator.allocate(tokenBudget, candidates);
    return this.packer.pack(strata);
  }
}
