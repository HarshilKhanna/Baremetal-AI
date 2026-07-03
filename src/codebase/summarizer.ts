import * as vscode from 'vscode';
import { Chunk, Settings, SummarySource } from '../types';
import { WorkspaceIndexer } from './indexer';
import { OllamaClient } from '../llm/client';

// Background hierarchical summariser. Runs whenever the indexer says files
// changed; produces three layers of summaries:
//
//   chunk  → 1-2 sentence per function/class
//   module → 1-2 sentence per file, rolled up from chunk summaries
//   codebase → 2-3 sentences across all module summaries
//
// Persisted to globalState keyed by chunkId / relPath so reopening a
// workspace doesn't re-pay the LLM cost. Rate-limited to one Ollama call
// every 2 seconds and only when the user isn't actively chatting (the chat
// provider holds its own client and shares the Ollama process — back-pressure
// is voluntary).

const KEY_CHUNKS   = 'baremetalAi.summaries.chunks.v1';
const KEY_MODULES  = 'baremetalAi.summaries.modules.v1';
const KEY_CODEBASE = 'baremetalAi.summaries.codebase.v1';

// Skip code-fenced or near-trivial chunks. Summarising a 6-line getter is
// pure cost: the chunk's own header tells the model what it does.
const MIN_CHUNK_TOKENS_TO_SUMMARISE = 30;
const RATE_LIMIT_MS = 2000;

interface ModuleEntry { mtimeMs: number; summary: string; }
interface CodebaseEntry { builtAt: number; summary: string; signature: string; }

export class Summarizer implements SummarySource {
  private chunkSummaries = new Map<string, string>();
  private moduleSummaries = new Map<string, ModuleEntry>();
  private codebaseEntry?: CodebaseEntry;
  private busy = false;
  private disposed = false;
  private currentAbort?: AbortController;
  private timer?: NodeJS.Timeout;
  private dirty = false;

  constructor(
    private indexer: WorkspaceIndexer,
    private getSettings: () => Settings,
    private state: vscode.Memento,
  ) {
    this.loadFromState();
  }

  start(): void {
    this.indexer.onChanged(() => this.kick());
    this.kick();
  }

  dispose(): void {
    this.disposed = true;
    this.currentAbort?.abort();
    if (this.timer) clearTimeout(this.timer);
  }

  // SummarySource impl ------------------------------------------------------

  getChunkSummary(chunkId: string): string | undefined {
    return this.chunkSummaries.get(chunkId);
  }

  getModuleSummary(relPath: string): string | undefined {
    return this.moduleSummaries.get(relPath)?.summary;
  }

  getCodebaseSummary(): string | undefined {
    return this.codebaseEntry?.summary;
  }

  listModulePaths(): string[] {
    return Array.from(this.moduleSummaries.keys());
  }

  // Scheduling --------------------------------------------------------------

  private kick(): void {
    if (this.busy || this.disposed) return;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, RATE_LIMIT_MS);
  }

  private async run(): Promise<void> {
    if (this.busy || this.disposed) return;
    this.busy = true;
    try {
      while (!this.disposed) {
        const did = await this.tick();
        if (!did) break;
        if (this.dirty) {
          this.persist();
          this.dirty = false;
        }
        await sleep(RATE_LIMIT_MS);
      }
      if (this.dirty) {
        this.persist();
        this.dirty = false;
      }
    } finally {
      this.busy = false;
    }
  }

  // One unit of work. Returns true if work was done (so the loop continues),
  // false when there's nothing left and we should idle until the next kick.
  private async tick(): Promise<boolean> {
    const client = this.makeClient();

    const chunkJob = await this.findChunkToSummarise();
    if (chunkJob) {
      const summary = await this.askLLM(client, chunkPrompt(chunkJob));
      if (summary) {
        this.chunkSummaries.set(chunkJob.id, summary);
        this.dirty = true;
      }
      return true;
    }

    const moduleJob = await this.findModuleToBuild();
    if (moduleJob) {
      const summary = await this.askLLM(client, modulePrompt(moduleJob.relPath, moduleJob.chunkSummaries));
      if (summary) {
        this.moduleSummaries.set(moduleJob.relPath, { mtimeMs: moduleJob.mtimeMs, summary });
        this.dirty = true;
      }
      return true;
    }

    const codebaseJob = this.findCodebaseToBuild();
    if (codebaseJob) {
      const summary = await this.askLLM(client, codebasePrompt(codebaseJob.modules));
      if (summary) {
        this.codebaseEntry = { builtAt: Date.now(), summary, signature: codebaseJob.signature };
        this.dirty = true;
      }
      return true;
    }

    return false;
  }

  private makeClient(): OllamaClient {
    return new OllamaClient(this.getSettings());
  }

  // Job discovery -----------------------------------------------------------

  private async findChunkToSummarise(): Promise<Chunk | undefined> {
    for (const meta of this.indexer.list()) {
      const chunks = await this.indexer.getChunks(meta.relPath);
      for (const c of chunks) {
        if (c.tokens < MIN_CHUNK_TOKENS_TO_SUMMARISE) continue;
        if (c.type !== 'function' && c.type !== 'class') continue;
        if (this.chunkSummaries.has(c.id)) continue;
        return c;
      }
    }
    return undefined;
  }

  private async findModuleToBuild(): Promise<{ relPath: string; mtimeMs: number; chunkSummaries: string[] } | undefined> {
    for (const meta of this.indexer.list()) {
      const existing = this.moduleSummaries.get(meta.relPath);
      if (existing && existing.mtimeMs >= meta.mtimeMs) continue;
      const chunks = await this.indexer.getChunks(meta.relPath);
      const lines: string[] = [];
      let pending = false;
      for (const c of chunks) {
        if (c.type !== 'function' && c.type !== 'class') continue;
        if (c.tokens < MIN_CHUNK_TOKENS_TO_SUMMARISE) {
          // Trivial chunk: synthesise a one-liner from its signature.
          lines.push(`- ${c.symbolName ?? c.type}: (small ${c.type})`);
          continue;
        }
        const s = this.chunkSummaries.get(c.id);
        if (!s) { pending = true; break; }
        lines.push(`- ${c.symbolName ?? c.type}: ${s}`);
      }
      if (pending) continue;
      if (lines.length === 0) {
        // No nameable symbols — record an empty marker so we don't keep
        // re-checking this file forever.
        this.moduleSummaries.set(meta.relPath, { mtimeMs: meta.mtimeMs, summary: `(${meta.language} file with no top-level symbols)` });
        this.dirty = true;
        continue;
      }
      return { relPath: meta.relPath, mtimeMs: meta.mtimeMs, chunkSummaries: lines };
    }
    return undefined;
  }

  private findCodebaseToBuild(): { modules: Array<{ relPath: string; summary: string }>; signature: string } | undefined {
    if (this.moduleSummaries.size === 0) return undefined;
    // Only build if every indexed file has a current module summary — keeps
    // the codebase summary stable instead of thrashing while modules churn.
    for (const meta of this.indexer.list()) {
      const m = this.moduleSummaries.get(meta.relPath);
      if (!m || m.mtimeMs < meta.mtimeMs) return undefined;
    }
    const modules = Array.from(this.moduleSummaries.entries())
      .map(([relPath, e]) => ({ relPath, summary: e.summary }));
    // Largest 25 files (by summary count weighting) so the codebase prompt
    // stays under num_ctx; pure size cap also fine.
    const top = modules.slice(0, 25);
    const signature = top.map(m => `${m.relPath}:${m.summary.length}`).join('|');
    if (this.codebaseEntry?.signature === signature) return undefined;
    return { modules: top, signature };
  }

  // Ollama call -------------------------------------------------------------

  private askLLM(client: OllamaClient, prompt: string): Promise<string | undefined> {
    return new Promise(resolve => {
      const abort = new AbortController();
      this.currentAbort = abort;
      let full = '';
      try {
        client.chatStream(
          [
            { role: 'system', content: 'You are a code summariser. Reply ONLY with the requested summary text. No preamble, no INTENT line, no code blocks.' },
            { role: 'user', content: prompt },
          ],
          {
            onChunk: c => { full += c; },
            onDone: text => {
              this.currentAbort = undefined;
              resolve(cleanSummary(text || full));
            },
            onError: () => {
              this.currentAbort = undefined;
              resolve(undefined);
            },
          },
          abort.signal,
        );
      } catch {
        this.currentAbort = undefined;
        resolve(undefined);
      }
    });
  }

  // Persistence -------------------------------------------------------------

  private loadFromState(): void {
    const chunks = this.state.get<Record<string, string>>(KEY_CHUNKS);
    if (chunks) for (const [k, v] of Object.entries(chunks)) this.chunkSummaries.set(k, v);
    const modules = this.state.get<Record<string, ModuleEntry>>(KEY_MODULES);
    if (modules) for (const [k, v] of Object.entries(modules)) this.moduleSummaries.set(k, v);
    const cb = this.state.get<CodebaseEntry>(KEY_CODEBASE);
    if (cb) this.codebaseEntry = cb;
  }

  private persist(): void {
    void this.state.update(KEY_CHUNKS, Object.fromEntries(this.chunkSummaries));
    void this.state.update(KEY_MODULES, Object.fromEntries(this.moduleSummaries));
    void this.state.update(KEY_CODEBASE, this.codebaseEntry);
  }
}

function chunkPrompt(c: Chunk): string {
  const label = c.symbolName ? `${c.type} \`${c.symbolName}\`` : `${c.type} block`;
  return `Summarize this ${label} from \`${c.filePath}\` in 1-2 sentences. Focus on what it does, not how. Reply with just the summary.\n\n\`\`\`\n${c.content}\n\`\`\``;
}

function modulePrompt(relPath: string, chunkSummaries: string[]): string {
  return `These are summaries of every top-level function/class in \`${relPath}\`:\n\n${chunkSummaries.join('\n')}\n\nIn 1-2 sentences, describe what this file is for. Reply with just the summary.`;
}

function codebasePrompt(modules: Array<{ relPath: string; summary: string }>): string {
  const lines = modules.map(m => `- ${m.relPath}: ${m.summary}`).join('\n');
  return `These are per-file summaries of a codebase:\n\n${lines}\n\nIn 2-3 sentences, describe what this codebase is and how its modules fit together. Reply with just the summary.`;
}

// Strip stray INTENT lines, code fences, and trailing chatter that
// instruction-tuned models sometimes append despite the system prompt.
function cleanSummary(s: string): string {
  let out = s.trim();
  out = out.replace(/^INTENT:[^\n]*\n+/i, '');
  out = out.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '');
  // First paragraph only — guards against models that elaborate.
  const para = out.split(/\n\s*\n/)[0];
  return para.trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
