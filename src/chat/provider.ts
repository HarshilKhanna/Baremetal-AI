import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { classifyModel, readSettings } from '../config';
import { OllamaClient } from '../llm/client';
import { systemPrompt, userPromptWithContext, isAuditQuery } from '../llm/prompts';
import { formatContextBlock } from '../llm/context';
import { WorkspaceIndexer } from '../codebase/indexer';
import { ImportGraph } from '../codebase/graph';
import { ContextSelector } from '../codebase/selector';
import { EmbeddingStore } from '../codebase/embeddings';
import { ConversationStore, newMessageId } from './messages';
import {
  ChatMessage,
  HostToWebview,
  Settings,
  WebviewToHost,
} from '../types';

// The webview view provider — owns the chat panel and routes messages between
// the UI and the rest of the extension.

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'baremetalAi.chat';
  private view?: vscode.WebviewView;
  private settings: Settings;
  private client: OllamaClient;
  private store: ConversationStore;
  private selector: ContextSelector;
  private currentAbort?: AbortController;
  // Timestamp of the last successful first-token. Used to skip the "loading
  // model" phase message when the model is already warm in Ollama's keep_alive
  // window (10 min). Avoids the spurious "this may take 30s" banner on every
  // warm request.
  private lastWarmMs = 0;
  // Last text editor that held focus. VS Code sets activeTextEditor to undefined
  // when the webview (chat input) takes focus, so we remember the last real
  // editor here so context is still built around the file the user was viewing.
  private lastActiveFile?: string;
  // Diagnostic channel — shown via View → Output → "Baremetal AI". Every raw
  // model reply lands here so audit findings can be cross-checked against the
  // model's actual output.
  private log: vscode.OutputChannel;

  constructor(
    private context: vscode.ExtensionContext,
    private indexer: WorkspaceIndexer,
    private graph: ImportGraph,
    private embeddings: EmbeddingStore,
  ) {
    this.settings = readSettings();
    this.client = new OllamaClient(this.settings);
    this.store = new ConversationStore(context);
    this.selector = new ContextSelector(indexer, graph, embeddings);
    this.log = vscode.window.createOutputChannel('Baremetal AI');
  }

  applySettings(s: Settings) {
    this.settings = s;
    this.client.updateSettings(s);
    this.post({ type: 'settingsChanged', settings: s, modelTier: classifyModel(s.model) });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'src', 'chat')],
    };
    view.webview.html = this.renderHtml(view.webview);
    view.webview.onDidReceiveMessage((msg: WebviewToHost) => this.onMessage(msg));

    // Keep lastActiveFile updated so we don't lose the file reference when the
    // user clicks into the chat input (which clears activeTextEditor).
    this.context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (!editor || !this.indexer.rootPath) return;
        const rel = path.relative(this.indexer.rootPath, editor.document.uri.fsPath);
        if (!rel.startsWith('..')) this.lastActiveFile = rel.split(path.sep).join('/');
      }),
    );
    // Seed with whatever is already open.
    const seed = vscode.window.activeTextEditor;
    if (seed && this.indexer.rootPath) {
      const rel = path.relative(this.indexer.rootPath, seed.document.uri.fsPath);
      if (!rel.startsWith('..')) this.lastActiveFile = rel.split(path.sep).join('/');
    }
  }

  clearHistory() {
    this.store.clear();
    this.post({ type: 'historyCleared' });
  }

  async checkOllama() {
    const res = await this.client.ping();
    const installedModels = res.ok ? await this.client.listModels() : [];
    this.post({
      type: 'ollamaStatus',
      ok: res.ok,
      detail: res.ok ? undefined : res.detail,
      installedModels,
    });
    this.post({ type: 'settingsChanged', settings: this.settings, modelTier: classifyModel(this.settings.model) });
  }

  dispose() {
    this.currentAbort?.abort();
    this.log.dispose();
  }

  // ---- message handlers ----

  private async onMessage(msg: WebviewToHost) {
    switch (msg.type) {
      case 'ready':
        await this.sendInit();
        break;
      case 'sendMessage':
        await this.handleUserMessage(msg.text, msg.fileRefs);
        break;
      case 'resolveFileRefs':
        this.resolveFileRefs(msg.candidates);
        break;
      case 'cancel':
        this.currentAbort?.abort();
        this.currentAbort = undefined;
        break;
      case 'openFile':
        await this.openFile(msg.relPath);
        break;
      case 'clearHistory':
        this.clearHistory();
        break;
      case 'checkOllama':
        await this.checkOllama();
        break;
      case 'updateModel':
        await vscode.workspace.getConfiguration('baremetalAi').update('model', msg.model, vscode.ConfigurationTarget.Global);
        break;
      case 'prepareKb':
        await this.handlePrepareKb();
        break;
    }
  }

  private async sendInit() {
    const ping = await this.client.ping();
    this.post({
      type: 'init',
      settings: this.settings,
      history: this.store.list(),
      ollamaOk: ping.ok,
      modelTier: classifyModel(this.settings.model),
      workspaceFiles: this.indexer.list().map(f => f.relPath).sort(),
      installedModels: ping.ok ? await this.client.listModels() : [],
    });
  }

  private async handlePrepareKb() {
    this.postStatus('info', 'Preparing Knowledge Base...');
    await this.embeddings.prepare((progress, total) => {
      this.post({
        type: 'indexingProgress',
        progress,
        total,
        isDone: progress === total && total > 0,
      });
    });
    this.post({
        type: 'indexingProgress',
        progress: 1,
        total: 1,
        isDone: true,
    });
    this.postStatus('info', 'Knowledge Base is ready!');
  }

  private async handleUserMessage(text: string, fileRefs: string[] = []) {
    if (!text.trim()) return;

    if (this.currentAbort) {
      this.postStatus('warn', 'Already generating a reply. Press Stop or wait.');
      return;
    }

    const explicitFiles = this.collectExplicitFiles(text, fileRefs);
    const visibleContext = explicitFiles.length > 0
      ? `${text}\n\nContext files: ${explicitFiles.map(f => `@${f}`).join(', ')}`
      : text;

    const userMsg: ChatMessage = {
      id: newMessageId(),
      role: 'user',
      content: visibleContext,
      timestamp: Date.now(),
    };
    this.store.append(userMsg);
    this.post({ type: 'appendMessage', message: userMsg });

    const ping = await this.client.ping();
    if (!ping.ok) {
      this.postStatus('error', `Ollama unreachable: ${ping.detail}. Is it running on ${this.settings.ollamaUrl}?`);
      return;
    }

    const installed = await this.client.listModels();
    if (installed.length > 0 && !installed.includes(this.settings.model)) {
      this.postStatus(
        'error',
        `Model "${this.settings.model}" is not installed. Run: ollama pull ${this.settings.model}\n` +
        `Installed: ${installed.join(', ')}`,
      );
      return;
    }

    const currentRel = this.currentRelPath();
    const ctx = await this.selector.select({
      currentFile: currentRel,
      userMessage: text,
      settings: this.settings,
      explicitFiles,
    });
    const contextBlock = formatContextBlock(ctx);

    const tier = classifyModel(this.settings.model);
    const sys = systemPrompt(tier, isAuditQuery(text));
    const promptedUser = userPromptWithContext(text, contextBlock);
    const turns = this.store.buildTurns(sys, promptedUser, this.settings);

    const assistantMsg: ChatMessage = {
      id: newMessageId(),
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      streaming: true,
    };
    this.store.append(assistantMsg);
    this.post({ type: 'appendMessage', message: assistantMsg });

    const abort = new AbortController();
    this.currentAbort = abort;

    // Only show the cold-start warning when the model is genuinely cold.
    // keep_alive is 10 min; we use 8 min as a conservative threshold.
    const modelLikelyWarm = Date.now() - this.lastWarmMs < 8 * 60 * 1000;
    if (!modelLikelyWarm) {
      this.post({ type: 'streamPhase', messageId: assistantMsg.id, phase: 'loading-model' });
    }

    await new Promise<void>(resolve => {
      this.client.chatStream(
        turns,
        {
          onFirstChunk: () => {
            this.lastWarmMs = Date.now();
            this.post({ type: 'streamPhase', messageId: assistantMsg.id, phase: 'generating' });
          },
          onChunk: chunk => {
            this.post({ type: 'streamChunk', messageId: assistantMsg.id, chunk });
          },
          onDone: full => {
            this.log.appendLine(`\n=== reply @ ${new Date().toISOString()} (model=${this.settings.model}) ===`);
            this.log.appendLine(`USER: ${text}`);
            this.log.appendLine('---');
            this.log.appendLine(full);
            this.log.appendLine('=== end reply ===');

            this.store.update(assistantMsg.id, { content: full, streaming: false });
            this.post({ type: 'streamEnd', messageId: assistantMsg.id });
            this.currentAbort = undefined;
            resolve();
          },
          onError: err => {
            this.store.update(assistantMsg.id, {
              content: `**Error from Ollama:** ${err.message}`,
              streaming: false,
            });
            this.post({ type: 'streamEnd', messageId: assistantMsg.id });
            this.postStatus('error', err.message);
            this.currentAbort = undefined;
            resolve();
          },
        },
        abort.signal,
      );
    });
  }

  private async openFile(relPath: string) {
    const root = this.indexer.rootPath;
    if (!root) return;
    const uri = vscode.Uri.file(path.join(root, relPath));
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc);
    } catch (e: any) {
      this.postStatus('error', `Could not open ${relPath}: ${e?.message ?? e}`);
    }
  }

  private resolveFileRefs(candidates: string[]) {
    const files: string[] = [];
    const failed: string[] = [];
    for (const candidate of candidates) {
      const rel = this.resolveCandidateToRelPath(candidate);
      if (rel && !files.includes(rel)) {
        files.push(rel);
      } else if (candidate.trim()) {
        failed.push(candidate.trim());
      }
    }
    this.post({ type: 'fileRefsResolved', files, failed: failed.length > 0 ? failed : undefined });
  }

  // ---- helpers ----

  private collectExplicitFiles(text: string, fileRefs: string[]): string[] {
    const out: string[] = [];
    const add = (rel: string | undefined) => {
      if (rel && !out.includes(rel)) out.push(rel);
    };
    for (const ref of fileRefs) add(this.resolveCandidateToRelPath(ref));

    // Treat literal @path mentions in the composer as explicit context too.
    for (const meta of this.indexer.list()) {
      if (text.includes(`@${meta.relPath}`)) add(meta.relPath);
    }
    return out;
  }

  private resolveCandidateToRelPath(candidate: string): string | undefined {
    const root = this.indexer.rootPath;
    if (!root) return undefined;
    const raw = candidate.trim().replace(/^<|>$/g, '');
    if (!raw) return undefined;

    let fsPath = raw;
    if (/^file:\/\//i.test(raw)) {
      try {
        fsPath = vscode.Uri.parse(raw).fsPath;
      } catch {
        return undefined;
      }
    }

    const normalizedRaw = fsPath.replace(/\\/g, '/').replace(/^\/([a-zA-Z]:\/)/, '$1');
    const direct = this.indexer.get(normalizedRaw);
    if (direct) return direct.relPath;

    const abs = path.isAbsolute(fsPath) ? fsPath : path.join(root, fsPath);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    const posixRel = rel.split(path.sep).join('/');
    return this.indexer.get(posixRel)?.relPath;
  }

  private currentRelPath(): string | undefined {
    // Prefer the live active editor; fall back to lastActiveFile when focus is
    // in the chat input (activeTextEditor is undefined in that state).
    const editor = vscode.window.activeTextEditor;
    if (editor && this.indexer.rootPath) {
      const rel = path.relative(this.indexer.rootPath, editor.document.uri.fsPath);
      if (!rel.startsWith('..')) return rel.split(path.sep).join('/');
    }
    return this.lastActiveFile;
  }

  private post(msg: HostToWebview) {
    this.view?.webview.postMessage(msg);
  }

  private postStatus(level: 'info' | 'warn' | 'error', text: string) {
    this.post({ type: 'status', level, text });
  }

  private renderHtml(webview: vscode.Webview): string {
    const candidates = [
      path.join(this.context.extensionPath, 'out', 'chat', 'webview.html'),
      path.join(this.context.extensionPath, 'src', 'chat', 'webview.html'),
    ];
    const htmlPath = candidates.find(p => fs.existsSync(p)) ?? candidates[0];
    let html = fs.readFileSync(htmlPath, 'utf8');
    const cspSource = webview.cspSource;
    const nonce = makeNonce();
    html = html
      .replace(/{{CSP_SOURCE}}/g, cspSource)
      .replace(/{{NONCE}}/g, nonce);
    return html;
  }
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 24; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
