import * as vscode from 'vscode';
import { ModelTier, Settings } from './types';

const SECTION = 'baremetalAi';

export function readSettings(): Settings {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return {
    ollamaUrl: (cfg.get<string>('ollamaUrl') ?? 'http://localhost:11434').replace(/\/$/, ''),
    model: cfg.get<string>('model') ?? 'qwen2.5-coder:1.5b',
    embeddingModel: cfg.get<string>('embeddingModel') ?? 'nomic-embed-text',
    temperature: cfg.get<number>('temperature') ?? 0.2,
    maxContextFiles: cfg.get<number>('maxContextFiles') ?? 6,
    maxContextBytes: cfg.get<number>('maxContextBytes') ?? 16384,
    maxFileBytes: cfg.get<number>('maxFileBytes') ?? 3500,
    historyTurns: cfg.get<number>('historyTurns') ?? 4,
    firstTokenTimeoutSec: cfg.get<number>('firstTokenTimeoutSec') ?? 120,
    numCtx: cfg.get<number>('numCtx') ?? 2048,
    numThread: cfg.get<number>('numThread') ?? 0,
  };
}

export function onSettingsChanged(handler: (s: Settings) => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration(SECTION)) {
      handler(readSettings());
    }
  });
}

// Coarse tier so prompts can adapt. We could ask Ollama for parameter count,
// but pattern-matching the model name is reliable enough and avoids a network
// call. Anything we don't recognise defaults to 'weak' — safer to over-explain.
export function classifyModel(model: string): ModelTier {
  const m = model.toLowerCase();
  if (/(deepseek|codellama:13|codellama:34|qwen.*coder|wizardcoder|starcoder|phind)/.test(m)) {
    return 'strong';
  }
  if (/(mistral|mixtral|qwen|llama3|gemma|phi-?3|codellama:7)/.test(m)) {
    return 'medium';
  }
  return 'weak';
}
