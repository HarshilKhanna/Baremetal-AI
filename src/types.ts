// Shared types. The webview, extension host, and helper modules all read these,
// so any new message or settings field starts here.

export type Role = 'user' | 'assistant' | 'system';

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  timestamp: number;
  // True while the assistant message is still streaming in.
  streaming?: boolean;
}

// What the indexer stores about every file in the workspace.
export interface FileMeta {
  relPath: string;           // posix-style relative path
  absPath: string;
  language: Language;
  size: number;
  mtimeMs: number;
}

export type Language =
  | 'javascript' | 'typescript' | 'python' | 'java' | 'go' | 'rust'
  | 'cpp' | 'c' | 'csharp' | 'ruby' | 'php' | 'json' | 'markdown'
  | 'html' | 'css' | 'shell' | 'unknown';

// Output of the context selector — what we actually pack into the prompt.
export interface SelectedContext {
  files: ContextFile[];
  totalBytes: number;
  truncated: boolean;
}

export interface ContextFile {
  meta: FileMeta;
  content: string;           // possibly truncated
  truncated: boolean;
  reason: string;            // why this file was selected (debug/UI)
  score: number;
}

// Settings as resolved from VS Code configuration.
export interface Settings {
  ollamaUrl: string;
  model: string;
  embeddingModel: string;
  temperature: number;
  maxContextFiles: number;
  maxContextBytes: number;
  maxFileBytes: number;
  historyTurns: number;
  firstTokenTimeoutSec: number;
  numCtx: number;
  numThread: number;
}

// Coarse model tiers — drives prompt selection.
export type ModelTier = 'weak' | 'medium' | 'strong';

// A chunk is the unit the context engine reasons about. Files are split on
// function/class boundaries so we can drop *parts* of files when a budget is
// tight, instead of byte-truncating mid-token. `tokens` is a cheap estimate
// (~chars/4) — good enough for budget allocation.
export type ChunkKind = 'function' | 'class' | 'module' | 'file';

export interface Chunk {
  id: string;
  filePath: string;          // posix-style relative path
  content: string;
  summary?: string;
  startLine: number;         // 1-indexed
  endLine: number;           // 1-indexed inclusive
  symbolName?: string;
  type: ChunkKind;
  tokens: number;
}

// One slice of the token budget. Stage 2 fills `candidates` per stratum and
// the BudgetAllocator hands each stratum its `budget` in tokens.
export type StratumName =
  | 'project-metadata'
  | 'semantic-search'
  | 'current-scope'
  | 'direct-deps'
  | 'recently-edited'
  | 'module-summary'
  | 'codebase-summary';

export interface Stratum {
  name: StratumName;
  budget: number;            // tokens
  candidates: Chunk[];
}

// Public contract for the context engine. Returns the chunks we'd pack into
// the prompt, in priority order. Mapping to ContextFile happens at the
// extension/webview boundary.
export interface ContextEngine {
  buildContext(query: string, activeFile: string, tokenBudget: number): Promise<Chunk[]>;
}

// Read-only view onto the hierarchical summary store. Implemented by the
// background Summarizer; consumed by the context engine to fill the
// module-summary and codebase-summary strata. Thin so the indexer can hold a
// reference without taking on summarizer-specific coupling.
export interface SummarySource {
  getChunkSummary(chunkId: string): string | undefined;
  getModuleSummary(relPath: string): string | undefined;
  getCodebaseSummary(): string | undefined;
  listModulePaths(): string[];
}

// Messages between webview <-> extension host. Tagged unions so the protocol
// is greppable in one place — when something breaks, find the type by name.

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'sendMessage'; text: string; fileRefs?: string[] }
  | { type: 'resolveFileRefs'; candidates: string[] }
  | { type: 'cancel' }
  | { type: 'openFile'; relPath: string }
  | { type: 'clearHistory' }
  | { type: 'checkOllama' }
  | { type: 'updateModel'; model: string }
  | { type: 'prepareKb' };

export type HostToWebview =
  | { type: 'init'; settings: Settings; history: ChatMessage[]; ollamaOk: boolean; modelTier: ModelTier; workspaceFiles: string[]; installedModels: string[] }
  | { type: 'appendMessage'; message: ChatMessage }
  | { type: 'streamChunk'; messageId: string; chunk: string }
  | { type: 'streamEnd'; messageId: string }
  | { type: 'streamPhase'; messageId: string; phase: 'loading-model' | 'generating' }
  | { type: 'status'; level: 'info' | 'warn' | 'error'; text: string }
  | { type: 'ollamaStatus'; ok: boolean; detail?: string; installedModels?: string[] }
  | { type: 'fileRefsResolved'; files: string[]; failed?: string[] }
  | { type: 'settingsChanged'; settings: Settings; modelTier: ModelTier }
  | { type: 'historyCleared' }
  | { type: 'indexingProgress'; progress: number; total: number; isDone: boolean };
