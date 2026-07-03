import { Chunk, ContextFile, SelectedContext, Settings } from '../types';
import { WorkspaceIndexer } from './indexer';
import { ImportGraph } from './graph';
import { StratifiedContextEngine, deriveTokenBudget } from './context_engine';
import { readFileFull } from './reader';
import { EmbeddingStore } from './embeddings';

// Adapter between the chat provider (which still expects SelectedContext /
// ContextFile) and the new chunk-level stratified engine. All ranking and
// budget logic lives in context_engine.ts; this file only groups chunks back
// into per-file blocks so the existing prompt formatter still works.

export class ContextSelector {
  private engine: StratifiedContextEngine;

  constructor(
    private indexer: WorkspaceIndexer,
    graph: ImportGraph,
    embeddings: EmbeddingStore,
  ) {
    this.engine = new StratifiedContextEngine(indexer, graph, embeddings);
  }

  async select(opts: {
    currentFile?: string;
    userMessage: string;
    settings: Settings;
    explicitFiles?: string[];
  }): Promise<SelectedContext> {
    const tokenBudget = deriveTokenBudget(opts.settings);
    const chunks = await this.engine.buildContext(
      opts.userMessage,
      opts.currentFile ?? '',
      tokenBudget,
    );
    const automatic = this.groupChunksByFile(chunks);
    if (!opts.explicitFiles || opts.explicitFiles.length === 0) return automatic;
    return this.mergeExplicitFiles(opts.explicitFiles, automatic, opts.settings);
  }

  private async mergeExplicitFiles(
    explicitFiles: string[],
    automatic: SelectedContext,
    settings: Settings,
  ): Promise<SelectedContext> {
    const explicit: ContextFile[] = [];
    const seen = new Set<string>();

    for (const rel of explicitFiles) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      const meta = this.indexer.get(rel);
      if (!meta) continue;
      const full = await readFileFull(meta.absPath);
      if (full === undefined) continue;
      const { content, truncated } = truncateUtf8(full, settings.maxFileBytes);
      explicit.push({
        meta,
        content,
        truncated,
        reason: 'explicit @ mention',
        score: Number.MAX_SAFE_INTEGER,
      });
    }

    const explicitPaths = new Set(explicit.map(f => f.meta.relPath));
    const merged: ContextFile[] = [...explicit];
    let totalBytes = explicit.reduce((n, f) => n + Buffer.byteLength(f.content, 'utf8'), 0);
    let truncated = explicit.some(f => f.truncated) || automatic.truncated;

    for (const f of automatic.files) {
      if (explicitPaths.has(f.meta.relPath)) continue;
      if (merged.length >= settings.maxContextFiles) {
        truncated = true;
        break;
      }
      const size = Buffer.byteLength(f.content, 'utf8');
      if (totalBytes + size > settings.maxContextBytes) {
        truncated = true;
        continue;
      }
      merged.push(f);
      totalBytes += size;
    }

    return { files: merged, totalBytes, truncated };
  }

  private groupChunksByFile(chunks: Chunk[]): SelectedContext {
    const order: string[] = [];
    const grouped = new Map<string, Chunk[]>();
    for (const c of chunks) {
      if (!grouped.has(c.filePath)) {
        grouped.set(c.filePath, []);
        order.push(c.filePath);
      }
      grouped.get(c.filePath)!.push(c);
    }

    const files: ContextFile[] = [];
    let totalBytes = 0;
    let truncated = false;

    for (const rel of order) {
      const meta = this.indexer.get(rel);
      if (!meta) continue;
      const fileChunks = grouped.get(rel)!;
      const sorted = [...fileChunks].sort((a, b) => a.startLine - b.startLine);
      const isPartial = !sorted.some(c => c.type === 'file');
      const parts = sorted.map(c =>
        isPartial ? `// [lines ${c.startLine}-${c.endLine}]\n${c.content}` : c.content,
      );
      const content = parts.join('\n');
      const reasonBits = sorted
        .map(c => c.symbolName ?? c.type)
        .filter((s): s is string => Boolean(s))
        .slice(0, 4);
      const score = sorted.reduce((s, c) => s + c.tokens, 0);
      files.push({
        meta,
        content,
        truncated: isPartial,
        reason: reasonBits.join(', ') || 'chunk',
        score,
      });
      totalBytes += Buffer.byteLength(content, 'utf8');
      if (isPartial) truncated = true;
    }

    return { files, totalBytes, truncated };
  }
}

function truncateUtf8(s: string, maxBytes: number): { content: string; truncated: boolean } {
  if (maxBytes <= 0) return { content: '', truncated: s.length > 0 };
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { content: s, truncated: false };
  return { content: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
}
