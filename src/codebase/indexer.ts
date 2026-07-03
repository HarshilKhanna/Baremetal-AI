import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Chunk, FileMeta, Language, SummarySource } from '../types';
import { chunkFile } from './chunker';
import { SymbolIndex } from './symbols';

// Workspace indexer. Builds an in-memory list of files we might send as
// context. Watches for changes so the list stays current without re-scanning.

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'out', 'dist', 'build', '.next', '.nuxt',
  '.cache', 'coverage', 'target', '__pycache__', '.venv', 'venv',
  '.idea', '.vscode-test', '.gradle', 'vendor',
]);

const MAX_INDEX_SIZE = 1024 * 1024; // 1 MB; bigger files are skipped from index

const EXT_LANG: Record<string, Language> = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript',
  '.py': 'python',
  '.java': 'java',
  '.go': 'go',
  '.rs': 'rust',
  '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp',
  '.c': 'c', '.h': 'c',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.json': 'json',
  '.md': 'markdown',
  '.html': 'html', '.htm': 'html',
  '.css': 'css', '.scss': 'css',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
};

export function detectLanguage(filePath: string): Language {
  return EXT_LANG[path.extname(filePath).toLowerCase()] ?? 'unknown';
}

export class WorkspaceIndexer {
  // Keyed by relative posix path.
  private files = new Map<string, FileMeta>();
  // Chunk cache. Lazy-built per file on first read; invalidated when the
  // file changes on disk. Keeping it in the indexer (not the chunker) so the
  // file watcher can clear stale entries without an extra subscription.
  private chunks = new Map<string, Chunk[]>();
  // Symbol index — populated as chunks are computed. Exposed so the context
  // engine can rank candidates by symbol rarity at query time.
  readonly symbols = new SymbolIndex();
  // Hierarchical summary source. Wired by extension.ts after construction so
  // the indexer doesn't need to know about Ollama or the summarizer's
  // implementation. Optional — engine handles a missing source gracefully.
  summaries?: SummarySource;
  private watcher?: vscode.FileSystemWatcher;
  private root?: string;
  private onChangedEmitter = new vscode.EventEmitter<void>();
  readonly onChanged = this.onChangedEmitter.event;

  get rootPath(): string | undefined { return this.root; }

  async start(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return;
    this.root = folders[0].uri.fsPath;
    await this.scan();
    this.watch();
  }

  dispose() {
    this.watcher?.dispose();
    this.onChangedEmitter.dispose();
  }

  list(): FileMeta[] {
    return Array.from(this.files.values());
  }

  get(relPath: string): FileMeta | undefined {
    return this.files.get(toPosix(relPath));
  }

  /** Resolve a maybe-imported module string to a known indexed file. */
  resolveImport(fromRelPath: string, importPath: string): FileMeta | undefined {
    if (!this.root) return undefined;
    if (!importPath.startsWith('.')) return undefined; // skip externals
    const fromAbs = path.join(this.root, fromRelPath);
    const baseDir = path.dirname(fromAbs);
    const target = path.normalize(path.join(baseDir, importPath));
    const candidates = expandCandidates(target);
    for (const c of candidates) {
      const rel = toPosix(path.relative(this.root, c));
      const meta = this.files.get(rel);
      if (meta) return meta;
    }
    return undefined;
  }

  async reindex(): Promise<void> {
    this.files.clear();
    this.chunks.clear();
    this.symbols.resetCms();
    await this.scan();
    this.onChangedEmitter.fire();
  }

  /** Lazy chunk fetch. Cached until the file changes on disk. */
  async getChunks(relPath: string): Promise<Chunk[]> {
    const meta = this.files.get(relPath);
    if (!meta) return [];
    const cached = this.chunks.get(relPath);
    if (cached) return cached;
    const built = await chunkFile(meta);
    this.chunks.set(relPath, built);
    for (const c of built) this.symbols.add(c);
    return built;
  }

  /** All chunks across the workspace. Built lazily — call sparingly. */
  async allChunks(): Promise<Chunk[]> {
    const out: Chunk[] = [];
    for (const meta of this.files.values()) {
      const cs = await this.getChunks(meta.relPath);
      out.push(...cs);
    }
    return out;
  }

  private async scan(): Promise<void> {
    if (!this.root) return;
    await walk(this.root, this.root, this.files);
  }

  private watch(): void {
    if (!this.root) return;
    this.watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const upsert = async (uri: vscode.Uri) => {
      if (!this.root) return;
      const rel = toPosix(path.relative(this.root, uri.fsPath));
      if (shouldSkip(rel)) return;
      try {
        const stat = await fs.promises.stat(uri.fsPath);
        if (!stat.isFile() || stat.size > MAX_INDEX_SIZE) {
          this.files.delete(rel);
          this.chunks.delete(rel);
          this.symbols.removeFile(rel);
        } else {
          this.files.set(rel, {
            relPath: rel,
            absPath: uri.fsPath,
            language: detectLanguage(rel),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
          this.chunks.delete(rel);
          this.symbols.removeFile(rel);
        }
        this.onChangedEmitter.fire();
      } catch {
        this.files.delete(rel);
        this.chunks.delete(rel);
        this.symbols.removeFile(rel);
        this.onChangedEmitter.fire();
      }
    };
    const remove = (uri: vscode.Uri) => {
      if (!this.root) return;
      const rel = toPosix(path.relative(this.root, uri.fsPath));
      this.files.delete(rel);
      this.chunks.delete(rel);
      this.symbols.removeFile(rel);
      this.onChangedEmitter.fire();
    };
    this.watcher.onDidCreate(upsert);
    this.watcher.onDidChange(upsert);
    this.watcher.onDidDelete(remove);
  }
}

async function walk(root: string, dir: string, out: Map<string, FileMeta>): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith('.git')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await walk(root, abs, out);
    } else if (entry.isFile()) {
      const rel = toPosix(path.relative(root, abs));
      if (shouldSkip(rel)) continue;
      try {
        const stat = await fs.promises.stat(abs);
        if (stat.size > MAX_INDEX_SIZE) continue;
        out.set(rel, {
          relPath: rel,
          absPath: abs,
          language: detectLanguage(rel),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch { /* unreadable file — skip */ }
    }
  }
}

function shouldSkip(relPath: string): boolean {
  for (const part of relPath.split('/')) {
    if (IGNORED_DIRS.has(part)) return true;
  }
  return false;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

// For an import like './foo', try ./foo.ts, ./foo/index.ts, etc.
function expandCandidates(target: string): string[] {
  const exts = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py'];
  const out: string[] = [];
  for (const ext of exts) out.push(target + ext);
  for (const ext of exts.filter(e => e !== '')) {
    out.push(path.join(target, 'index' + ext));
    out.push(path.join(target, '__init__' + ext));
  }
  return out;
}
