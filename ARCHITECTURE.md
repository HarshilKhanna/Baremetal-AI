# Baremetal AI Architecture

Baremetal AI is a read-only VS Code extension that brings local LLM code analysis into the editor through Ollama. The extension indexes the current workspace, selects relevant code context, builds a structured prompt, and streams the model response into a webview chat panel.

The core design goal is simple: give the model useful code context without giving it write access to the workspace.

## System Overview

```text
VS Code Extension Host
├─ activation and commands
├─ workspace indexing
├─ context selection
├─ prompt construction
├─ Ollama HTTP streaming
└─ webview message routing

VS Code Webview
├─ chat UI
├─ streamed markdown rendering
├─ @ file mention picker
└─ drag-and-drop file context

Ollama
├─ /api/tags for health/model checks
└─ /api/chat for streamed local model responses
```

Baremetal AI has no production npm dependencies. The extension uses the VS Code API, Node.js built-ins, and a small custom Ollama client.

## Runtime Flow

```text
User opens VS Code
        |
        v
activate(context)
        |
        ├─ WorkspaceIndexer scans the first workspace folder
        ├─ ImportGraph is created on top of the index
        ├─ Summarizer starts background summary generation
        ├─ ChatViewProvider registers the webview
        └─ commands/settings listeners are registered
```

When the user sends a chat message:

```text
webview.html
        |
        | postMessage({ type: "sendMessage", text, fileRefs })
        v
ChatViewProvider.handleUserMessage
        |
        ├─ validates generation state
        ├─ appends the user message to ConversationStore
        ├─ checks Ollama availability and installed models
        ├─ resolves explicit @/dragged file references
        ├─ asks ContextSelector for workspace context
        ├─ builds system + user prompts
        ├─ sends turns to OllamaClient.chatStream
        └─ streams chunks back to the webview
```

The model never receives direct filesystem tools. It only receives text context selected by the extension.

## Main Modules

### `src/extension.ts`

The activation entry point. It wires together the long-lived extension services:

- `WorkspaceIndexer`
- `ImportGraph`
- `Summarizer`
- `ChatViewProvider`
- command registrations
- configuration change listener

It also performs a best-effort Ollama health check after activation and shows a warning if the configured server is unavailable.

### `src/types.ts`

The shared contract layer. It defines:

- chat messages
- file metadata
- selected context objects
- chunk and summary types
- settings shape
- model tier classification type
- webview-to-host and host-to-webview message unions

All messages crossing the webview boundary are represented here as tagged unions, which keeps the protocol easy to audit.

### `src/config.ts`

Reads VS Code configuration under the `baremetalAi` section and returns a normalized `Settings` object.

It also classifies model names into:

- `weak`
- `medium`
- `strong`

That tier is used to choose prompt wording appropriate for smaller or larger local models.

## Chat Layer

### `src/chat/provider.ts`

`ChatViewProvider` owns the chat view and coordinates the main request lifecycle.

Responsibilities:

- render the webview HTML
- receive messages from the webview
- maintain the current active generation abort controller
- remember the last active editor file
- resolve `@` and dragged file references
- call the context selector
- construct prompt turns
- stream Ollama chunks back to the UI
- open referenced files when requested
- log raw model replies to the `Baremetal AI` output channel

This class is the bridge between UI events and extension-host services.

### `src/chat/webview.html`

A single-file vanilla HTML/CSS/JavaScript UI. It provides:

- chat transcript rendering
- basic markdown rendering for model replies
- streaming updates
- status toasts
- send/cancel controls
- clear/recheck buttons
- `@` file mention picker
- drag-and-drop file context chips

The webview does not read files directly. It sends candidate references to the extension host, and the host resolves them against the indexed workspace.

### `src/chat/messages.ts`

`ConversationStore` persists recent chat messages in VS Code global state. It builds the final turn list sent to the LLM:

```text
system prompt
recent user/assistant turns
latest user message with fresh context
```

Stored history is capped to avoid unbounded global-state growth.

## Codebase Context Layer

### `src/codebase/indexer.ts`

`WorkspaceIndexer` scans the first workspace folder and builds an in-memory map of indexed files.

It skips common generated or heavy directories:

- `node_modules`
- `.git`
- `out`
- `dist`
- `build`
- `.next`
- `.nuxt`
- `coverage`
- virtual environments and similar directories

Files larger than 1 MB are skipped. The indexer also watches the workspace with `createFileSystemWatcher('**/*')` and invalidates stale metadata/chunks when files change.

### `src/codebase/reader.ts`

Provides full-file reading with BOM stripping. The reader is intentionally small and central so file reads are easy to reason about.

### `src/codebase/chunker.ts`

Splits indexed files into chunks.

Current behavior:

- JavaScript/TypeScript: regex headers plus brace counting
- Python: regex headers plus indentation tracking
- unsupported/no-symbol files: one fallback `file` chunk

Chunking is heuristic rather than AST-backed. The goal is useful context selection, not perfect parsing.

### `src/codebase/graph.ts`

Builds a forward and reverse import graph.

Supported import extraction:

- JavaScript/TypeScript `import`
- JavaScript/TypeScript `require`
- JavaScript/TypeScript dynamic `import(...)`
- Python `from ... import ...`
- Python `import ...`

Only relative imports are resolved. External package imports are ignored.

### `src/codebase/symbols.ts`

Maintains approximate symbol frequency using a Count-Min Sketch.

This helps rank chunks by identifier relevance. A rare symbol mentioned in the user query should contribute more signal than a common word that appears everywhere.

### `src/codebase/context_engine.ts`

The main context-selection engine.

It works in three stages:

1. `CandidateGenerator` collects candidates from fixed strata.
2. `BudgetAllocator` assigns token budgets per stratum.
3. `Packer` greedily packs chunks while deduplicating by content hash.

Current strata:

| Stratum | Ratio | Purpose |
| --- | ---: | --- |
| `current-scope` | `0.40` | Chunks from the active editor file. |
| `direct-deps` | `0.20` | Forward/reverse import neighbors ranked by symbol overlap. |
| `recently-edited` | `0.20` | Recently modified files by `mtimeMs`. |
| `module-summary` | `0.10` | Cached file-level summaries from the background summarizer. |
| `codebase-summary` | `0.10` | Cached project-level summary. |

The context budget is derived from `baremetalAi.numCtx`, with a conservative fraction reserved for system prompt, history, and model output.

### `src/codebase/selector.ts`

Adapts chunk-level context back into file-level prompt blocks.

It also handles explicit file context:

- files selected through `@`
- files dragged into the chat composer
- literal `@path/to/file` mentions in the prompt

Explicit files are placed before automatic context so the user can override the selector when they know what matters.

### `src/codebase/summarizer.ts`

Runs a background summarization loop using the same Ollama client.

It produces:

- chunk summaries for functions/classes
- module summaries for files
- a codebase summary from module summaries

Summaries are persisted in VS Code global state and exposed to the context engine through the `SummarySource` interface.

## LLM Layer

### `src/llm/client.ts`

A minimal Ollama HTTP client using Node's `http` and `https` modules.

Supported operations:

- `ping()` via `GET /api/tags`
- `listModels()` via `GET /api/tags`
- `chatStream()` via `POST /api/chat`

`chatStream()` supports:

- streamed response chunks
- first-token timeout
- cancellation through `AbortSignal`
- keep-alive configuration
- repeat-loop detection for small local models
- basic Ollama error extraction

The client intentionally avoids the official SDK to keep the extension lightweight and offline-friendly.

### `src/llm/prompts.ts`

Defines system prompts for two modes:

- explanation mode
- audit mode

Audit mode is selected by keyword detection in the user's message. The prompt asks the model to produce findings with severity, location, risk, and suggestion.

### `src/llm/context.ts`

Formats selected context into fenced code blocks:

````text
Project context:

```language file=path/to/file.ts
...
```

---
User question:
...
````

It also contains the lightweight token estimator used by the context engine.

## Webview Protocol

The webview communicates with the extension host using `postMessage`.

Webview-to-host messages include:

- `ready`
- `sendMessage`
- `resolveFileRefs`
- `cancel`
- `openFile`
- `clearHistory`
- `checkOllama`

Host-to-webview messages include:

- `init`
- `appendMessage`
- `streamChunk`
- `streamEnd`
- `streamPhase`
- `status`
- `ollamaStatus`
- `fileRefsResolved`
- `settingsChanged`
- `historyCleared`

The protocol is declared in `src/types.ts`.

## Persistence

Baremetal AI stores two categories of data in VS Code global state:

1. Conversation history through `ConversationStore`.
2. Background summaries through `Summarizer`.

No code files are modified. The extension does not store API keys because it does not use remote APIs.

## Configuration

All user-facing configuration is contributed through `package.json` under `contributes.configuration`.

Current settings:

- `baremetalAi.ollamaUrl`
- `baremetalAi.model`
- `baremetalAi.temperature`
- `baremetalAi.maxContextFiles`
- `baremetalAi.maxContextBytes`
- `baremetalAi.maxFileBytes`
- `baremetalAi.historyTurns`
- `baremetalAi.firstTokenTimeoutSec`
- `baremetalAi.numCtx`
- `baremetalAi.numThread`

## Security Model

Baremetal AI is designed to be read-only.

Important boundaries:

- no command execution based on model output
- no file editing APIs exposed to the model
- no patch application pipeline
- no remote LLM provider
- no API keys or credentials
- webview file references are resolved in the extension host
- markdown content is escaped before rendering
- webview CSP denies default sources and uses a nonce for scripts

The model can suggest changes in prose, but it cannot apply them.

## Design Decisions

### Read-Only Over Agentic Editing

The extension intentionally stops at analysis. This keeps the project safer, easier to audit, and more appropriate for small local models.

### No Production Dependencies

The runtime uses only the VS Code API and Node built-ins. This keeps installation small and reduces dependency risk.

### Heuristic Context Instead of Embeddings

The project does not use vector embeddings. It uses active file context, import graph neighbors, recently edited files, symbol frequency, and summaries. This is simpler, local-first, and dependency-free.

### Regex Parsing Instead of AST Parsing

Regex-based import and symbol extraction is less precise than AST parsing, but it is fast, small, language-tolerant, and resilient to partially written files.

### Tagged Message Protocol

Webview messages are discriminated unions. This makes the UI/host boundary explicit and easy to review.

## Current Limitations

- Only the first workspace folder is indexed.
- The extension activates on startup instead of lazily on first use.
- Background summarization is automatic and not currently user-toggleable.
- Context selection is heuristic and can miss relevant files.
- Chunking is not parser-backed for every supported language.
- Explicit file context can dominate the context budget.
- There is no automated test suite yet.
- No `LICENSE` file is present in the repository.

## Future Improvements

- Lazy activation on view/command usage.
- Multi-root workspace support.
- Configurable background summarization.
- Stronger path validation for all host-side file operations.
- Unit tests for chunking, indexing, context packing, and stream parsing.
- Integration tests for the VS Code webview protocol.
- Optional parser-backed chunking for TypeScript and Python.
- Retention controls for history and summaries.

## Build Artifacts

Source files live under `src/`.

Compiled output is written to `out/` by:

```sh
npm run compile
```

The compile script runs TypeScript and copies `src/chat/webview.html` into `out/chat/webview.html` so the packaged extension can load the webview asset.
