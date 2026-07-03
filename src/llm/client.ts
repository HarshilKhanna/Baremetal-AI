import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { Settings } from '../types';

// Minimal Ollama client. We avoid the official SDK so the extension stays
// dependency-free (faster install, smaller .vsix, no surprises on offline boxes).

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StreamHandlers {
  onChunk: (text: string) => void;
  onDone: (full: string) => void;
  onError: (err: Error) => void;
  onFirstChunk?: () => void;
}

export interface OllamaTag {
  name: string;
  size?: number;
  modified_at?: string;
}

export class OllamaClient {
  constructor(private settings: Settings) {}

  updateSettings(s: Settings) { this.settings = s; }

  async ping(): Promise<{ ok: true } | { ok: false; detail: string }> {
    try {
      const res = await this.request('GET', '/api/tags');
      if (res.statusCode !== 200) {
        return { ok: false, detail: `Ollama responded ${res.statusCode}` };
      }
      return { ok: true };
    } catch (e: any) {
      return { ok: false, detail: e?.message ?? String(e) };
    }
  }

  async listModels(): Promise<string[]> {
    try {
      const res = await this.request('GET', '/api/tags');
      const json = JSON.parse(res.body || '{}') as { models?: OllamaTag[] };
      return (json.models ?? []).map(m => m.name);
    } catch {
      return [];
    }
  }

  async embed(model: string, prompt: string): Promise<number[]> {
    try {
      const body = JSON.stringify({ model, prompt });
      const res = await this.request('POST', '/api/embeddings', body);
      if (res.statusCode !== 200) {
        throw new Error(`Ollama embeddings responded ${res.statusCode}: ${res.body}`);
      }
      const json = JSON.parse(res.body || '{}');
      return json.embedding ?? [];
    } catch (e: any) {
      throw new Error(`Embedding failed: ${e?.message ?? String(e)}`);
    }
  }

  // Streaming chat. Resolves once the stream is fully consumed; `handlers.onChunk`
  // fires for every text fragment as it arrives.
  chatStream(messages: ChatTurn[], handlers: StreamHandlers, signal?: AbortSignal): void {
    // num_ctx and num_thread go through Ollama's `options` block. Keeping the
    // window small is the single biggest RAM lever — a 4096-token context can
    // double a 7B model's footprint.
    const options: Record<string, number | number[] | string[]> = {
      temperature: this.settings.temperature,
      num_ctx: this.settings.numCtx,
      // Slightly stronger than the 1.1 default: small models on a tight context
      // window are prone to looping (repeating the same paragraph, simulating
      // fake user turns). 1.18 cuts loops without flattening normal output.
      repeat_penalty: 1.18,
      repeat_last_n: 256,
      // Hard stops for the most common failure modes: the model imagining a new
      // chat turn, an "instruction:" header, or a user-role tag. Once the stream
      // emits one of these, Ollama halts on its own — no need for client-side
      // truncation.
      stop: [
        '\nUser:', '\nuser:', '\nUSER:',
        '\n# Instruction', '\n#### Instruction', '\n### Instruction',
        '\n#### Response', '\n### Response',
        '<|user|>', '<|im_start|>user',
      ],
    };
    if (this.settings.numThread > 0) options.num_thread = this.settings.numThread;

    const body = JSON.stringify({
      model: this.settings.model,
      messages,
      stream: true,
      options,
      keep_alive: '10m',
    });

    const url = new URL('/api/chat', this.settings.ollamaUrl);
    const lib = url.protocol === 'https:' ? https : http;

    let firstChunkSeen = false;
    let timer: NodeJS.Timeout | undefined;
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = undefined; } };

    const req = lib.request(
      {
        method: 'POST',
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      res => {
        if (res.statusCode && res.statusCode >= 400) {
          let errBody = '';
          res.on('data', d => (errBody += d.toString()));
          res.on('end', () => {
            clearTimer();
            // Try to surface Ollama's own JSON error message (e.g. "model not found")
            let detail = errBody.slice(0, 500);
            try {
              const j = JSON.parse(errBody);
              if (j && typeof j.error === 'string') detail = j.error;
            } catch { /* not JSON */ }
            handlers.onError(new Error(`Ollama ${res.statusCode}: ${detail}`));
          });
          return;
        }

        let full = '';
        let buf = '';
        let aborted = false;
        res.setEncoding('utf8');
        res.on('data', chunk => {
          if (aborted) return;
          buf += chunk;
          // Ollama emits one JSON object per line.
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const obj = JSON.parse(line);
              const piece: string = obj?.message?.content ?? '';
              if (piece) {
                if (!firstChunkSeen) {
                  firstChunkSeen = true;
                  clearTimer();
                  handlers.onFirstChunk?.();
                }
                full += piece;
                handlers.onChunk(piece);

                // Runaway-loop guard. Small models on a tight context can fall
                // into a state where they repeat the same ~80-char window
                // forever (e.g. fake "Instruction ###" turns). If we detect 3
                // consecutive repeats of any 60-char window in the recent tail,
                // bail out instead of letting the user wait for num_predict.
                if (full.length > 600 && detectLoop(full)) {
                  aborted = true;
                  clearTimer();
                  req.destroy(new Error('runaway-loop'));
                  handlers.onDone(full + '\n\n_[stream stopped: model entered a repetition loop. Try a stronger model like qwen2.5-coder:3b or 7b.]_');
                  return;
                }
              }
              if (obj?.done) {
                clearTimer();
                handlers.onDone(full);
              }
            } catch {
              // Partial line — wait for the rest. Shouldn't happen given line-delim,
              // but defensive parsing here is cheap.
            }
          }
        });
        res.on('end', () => {
          clearTimer();
          if (full) handlers.onDone(full);
          else handlers.onError(new Error('Ollama returned empty stream'));
        });
        res.on('error', e => { clearTimer(); handlers.onError(e); });
      },
    );

    req.on('error', e => { clearTimer(); handlers.onError(e); });
    if (signal) {
      const abort = () => { clearTimer(); req.destroy(new Error('cancelled')); };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    req.write(body);
    req.end();

    // Start the first-token watchdog only after the request is in flight.
    timer = setTimeout(() => {
      if (firstChunkSeen) return;
      handlers.onError(new Error(
        `No response from model in ${this.settings.firstTokenTimeoutSec}s. ` +
        `On 8GB RAM the model may still be loading — try a smaller model ` +
        `(qwen2.5-coder:1.5b, phi3:mini) or raise baremetalAi.firstTokenTimeoutSec.`,
      ));
      req.destroy(new Error('first-token timeout'));
    }, Math.max(5, this.settings.firstTokenTimeoutSec) * 1000);
  }

  private request(
    method: string,
    path: string,
    body?: string,
  ): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolve, reject) => {
      const url = new URL(path, this.settings.ollamaUrl);
      const lib = url.protocol === 'https:' ? https : http;
      const req = lib.request(
        {
          method,
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search,
          headers: body
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
            : {},
          timeout: 5000,
        },
        res => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', d => (data += d));
          res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: data }));
        },
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Request timed out')));
      if (body) req.write(body);
      req.end();
    });
  }
}

// Cheap repetition check on the streaming tail. Looks for a 60-char window in
// the last ~500 chars that appears 3+ times — the signature of a small model
// stuck in a "## Instruction" / "#### Response" loop. Sliding-window scan, so
// O(tail_len) per invocation; called every chunk, fine.
function detectLoop(full: string): boolean {
  const tail = full.slice(-500);
  const win = 60;
  if (tail.length < win * 3) return false;
  // Sample a few candidate windows from the very end (most recent text) —
  // checking every offset is wasteful when 3 spaced samples catch the same loop.
  for (let off = tail.length - win; off >= 0; off -= 30) {
    const probe = tail.slice(off, off + win);
    if (!probe.trim()) continue;
    let count = 0;
    let idx = 0;
    while ((idx = tail.indexOf(probe, idx)) !== -1) {
      count++;
      if (count >= 3) return true;
      idx += win;
    }
    // Only need to test the freshest window; if it doesn't loop, older ones
    // can keep streaming.
    return false;
  }
  return false;
}
