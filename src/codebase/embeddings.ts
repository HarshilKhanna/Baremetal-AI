import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Chunk, Settings } from '../types';
import { WorkspaceIndexer } from './indexer';
import { OllamaClient } from '../llm/client';

export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

export class EmbeddingStore {
  // chunk id -> vector
  private vectors = new Map<string, number[]>();
  private client: OllamaClient;
  private running = false;
  
  constructor(
    private indexer: WorkspaceIndexer,
    private getSettings: () => Settings,
  ) {
    this.client = new OllamaClient(this.getSettings());
  }

  start() {
    this.running = true;
    this.load().catch(e => console.error('Failed to load embeddings:', e));
    this.indexer.onChanged(() => this.enqueueSweep());
    this.enqueueSweep();
  }

  dispose() {
    this.running = false;
  }

  private async load() {
    if (!this.indexer.rootPath) return;
    const dbPath = path.join(this.indexer.rootPath, '.baremetal', 'embeddings.json');
    try {
      const data = await fs.promises.readFile(dbPath, 'utf8');
      const parsed = JSON.parse(data) as Record<string, number[]>;
      for (const [id, vec] of Object.entries(parsed)) {
        this.vectors.set(id, vec);
      }
    } catch {
      // file missing or invalid
    }
  }

  private async save() {
    if (!this.indexer.rootPath) return;
    const dir = path.join(this.indexer.rootPath, '.baremetal');
    const dbPath = path.join(dir, 'embeddings.json');
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      const obj = Object.fromEntries(this.vectors);
      await fs.promises.writeFile(dbPath, JSON.stringify(obj));
    } catch (e) {
      console.error('Failed to save embeddings:', e);
    }
  }

  private sweepTimer?: NodeJS.Timeout;
  private enqueueSweep() {
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = setTimeout(() => this.sweep(), 5000);
  }

  public async prepare(onProgress: (done: number, total: number) => void): Promise<void> {
    const chunks = await this.indexer.allChunks();
    const validIds = new Set(chunks.map(c => c.id));
    for (const id of this.vectors.keys()) {
      if (!validIds.has(id)) this.vectors.delete(id);
    }

    let changed = false;
    const settings = this.getSettings();
    this.client.updateSettings(settings);

    const ping = await this.client.ping();
    if (!ping.ok) {
      onProgress(0, 0);
      return;
    }

    let done = 0;
    for (const chunk of chunks) {
      if (this.vectors.has(chunk.id)) done++;
    }
    const total = chunks.length;
    onProgress(done, total);

    for (const chunk of chunks) {
      if (!this.running) break;
      if (this.vectors.has(chunk.id)) continue;

      try {
        const vec = await this.client.embed(settings.embeddingModel, chunk.content);
        if (vec.length > 0) {
          this.vectors.set(chunk.id, vec);
          changed = true;
          done++;
          onProgress(done, total);
        }
      } catch (e) {
        console.error('Embedding failed during prepare:', e);
        break;
      }
    }

    if (changed) {
      await this.save();
    }
  }

  private async sweep() {
    if (!this.running) return;
    const chunks = await this.indexer.allChunks();
    
    // remove stale
    const validIds = new Set(chunks.map(c => c.id));
    for (const id of this.vectors.keys()) {
      if (!validIds.has(id)) this.vectors.delete(id);
    }

    // embed missing
    let changed = false;
    const settings = this.getSettings();
    this.client.updateSettings(settings);

    const ping = await this.client.ping();
    if (!ping.ok) return; // fail silently, retry later

    for (const chunk of chunks) {
      if (!this.running) break;
      if (this.vectors.has(chunk.id)) continue;

      try {
        const vec = await this.client.embed(settings.embeddingModel, chunk.content);
        if (vec.length > 0) {
          this.vectors.set(chunk.id, vec);
          changed = true;
        }
      } catch (e) {
        // e.g. model not installed
        console.error('Embedding failed:', e);
        break;
      }
    }

    if (changed && this.running) {
      await this.save();
    }
  }

  async search(query: string, limit: number): Promise<Chunk[]> {
    const settings = this.getSettings();
    this.client.updateSettings(settings);
    let qVec: number[] = [];
    try {
      qVec = await this.client.embed(settings.embeddingModel, query);
    } catch {
      return [];
    }
    if (qVec.length === 0) return [];

    const chunks = await this.indexer.allChunks();
    const scored: { chunk: Chunk; score: number }[] = [];
    for (const chunk of chunks) {
      const vec = this.vectors.get(chunk.id);
      if (!vec) continue;
      const score = cosineSimilarity(qVec, vec);
      scored.push({ chunk, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(s => s.chunk);
  }
}
