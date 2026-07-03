import * as vscode from 'vscode';
import { ChatMessage, Settings } from '../types';
import { ChatTurn } from '../llm/client';

// Conversation memory. Persisted to globalState so chats survive a reload.
// We keep it small on purpose — re-sending huge histories hurts both quality
// and latency on local models.

const KEY = 'baremetalAi.history.v1';

export class ConversationStore {
  private messages: ChatMessage[] = [];

  constructor(private context: vscode.ExtensionContext) {
    const stored = context.globalState.get<ChatMessage[]>(KEY);
    if (stored && Array.isArray(stored)) this.messages = stored;
  }

  list(): ChatMessage[] {
    return this.messages;
  }

  append(msg: ChatMessage) {
    this.messages.push(msg);
    this.persist();
  }

  update(id: string, patch: Partial<ChatMessage>) {
    const i = this.messages.findIndex(m => m.id === id);
    if (i < 0) return;
    this.messages[i] = { ...this.messages[i], ...patch };
    this.persist();
  }

  clear() {
    this.messages = [];
    this.persist();
  }

  // Build the turns we send to the LLM. We trim to the last N turns and strip
  // out any per-turn context block (we re-build that fresh each time).
  buildTurns(systemPrompt: string, latestUserContent: string, settings: Settings): ChatTurn[] {
    const cap = Math.max(2, settings.historyTurns) * 2;
    const tail = this.messages.slice(-cap);
    const turns: ChatTurn[] = [{ role: 'system', content: systemPrompt }];
    for (const m of tail) {
      if (m.role === 'system') continue;
      turns.push({ role: m.role, content: m.content });
    }
    turns.push({ role: 'user', content: latestUserContent });
    return turns;
  }

  private persist() {
    // Cap stored history to avoid bloating globalState forever.
    const trimmed = this.messages.slice(-100);
    this.context.globalState.update(KEY, trimmed);
  }
}

let _idCounter = 0;
export function newMessageId(): string {
  return `m_${Date.now()}_${++_idCounter}`;
}
