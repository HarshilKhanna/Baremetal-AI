# Baremetal AI

Baremetal AI is a read-only VS Code chat extension that uses a local Ollama model to explain and audit code in your workspace.

## Features

- **Architected a local AI chat sidebar** powered by Ollama for read-only codebase analysis, ensuring zero data exfiltration by keeping all LLM interactions strictly on-device.
- **Implemented intelligent workspace indexing** across common source and text files to establish a foundational knowledge base for repository-wide queries.
- **Developed a dynamic context selection engine** that aggregates data from the active file, import graphs, recently modified files, symbols, and cached summaries for highly relevant prompt construction.
- **Designed a multimodal context inclusion system**, supporting explicit file context injection through `@` file mentions and seamless drag-and-drop file references.
- **Engineered real-time streaming responses** with robust cancellation support, optimizing perceived latency and resource utilization during generation.
- **Built a persistent conversational memory system** leveraging VS Code's global state to maintain multi-turn context across editor sessions.
- **Integrated an asynchronous background summarization pipeline** that generates hierarchical chunk, module, and codebase summaries to efficiently inject additional context.
- **Deployed essential user commands** to seamlessly open the chat, reindex the workspace, clear history, and verify Ollama connection status.

## Requirements

- Visual Studio Code `^1.85.0`.
- Node.js and npm for source builds.
- Ollama installed and running locally or at a configured endpoint.
- At least one Ollama model pulled locally.

Recommended starter models:

```sh
ollama pull qwen2.5-coder:1.5b
ollama pull phi3:mini
```

Larger models such as `qwen2.5-coder:7b` or `deepseek-coder:6.7b` may provide better code analysis if your machine has enough memory.

## Installation

Baremetal AI is not currently configured with a marketplace publishing workflow in this repository.

### Run From Source

```sh
npm install
npm run compile
```

Then open this folder in VS Code and press `F5` to start an Extension Development Host.

### Install From a VSIX

Build the package:

```sh
npm install
npm run package
```

Install the generated `.vsix`:

```sh
code --install-extension baremetal-ai-0.1.0.vsix
```

The `package` script expects `vsce` to be available on your machine.

## Setup & Configuration

1. Start Ollama:

   ```sh
   ollama serve
   ```

2. Pull a model:

   ```sh
   ollama pull qwen2.5-coder:1.5b
   ```

3. Open VS Code settings and search for `Baremetal AI`.

4. Set `baremetalAi.ollamaUrl` if Ollama is not running at `http://localhost:11434`.

5. Set `baremetalAi.model` to the model you pulled.

6. Use `Baremetal AI: Check Ollama Connection` to verify connectivity.

## Usage

Open the Baremetal AI activity bar view, then ask questions in the chat panel.

Examples:

```text
Explain how the chat provider builds context.
```

```text
Audit the current file for security and reliability issues.
```

```text
Trace how Ollama streaming errors are handled.
```

To force specific files into context, type `@` in the chat input and select an indexed workspace file. You can also drag a workspace file into the chat composer. Selected files appear as chips and are included before automatic context selection.

Use `Stop` or `Escape` to cancel an active response. Use `clear` in the chat header or the clear-history command to remove stored conversation history.

## Commands

| Command | Description | Keybinding |
| --- | --- | --- |
| `Baremetal AI: Open Chat` | Opens the Baremetal AI activity bar view. | None |
| `Baremetal AI: Reindex Workspace` | Re-scans indexed workspace files. | None |
| `Baremetal AI: Clear Conversation History` | Clears persisted chat history. | None |
| `Baremetal AI: Check Ollama Connection` | Checks the configured Ollama endpoint and lists installed models. | None |

## Extension Settings

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `baremetalAi.ollamaUrl` | `string` | `http://localhost:11434` | Base URL of the Ollama server. |
| `baremetalAi.model` | `string` | `qwen2.5-coder:1.5b` | Ollama model name. The model must already be installed with `ollama pull`. |
| `baremetalAi.embeddingModel` | `string` | `nomic-embed-text` | Ollama embedding model used for semantic search. |
| `baremetalAi.temperature` | `number` | `0.2` | Sampling temperature. Lower values are more deterministic. |
| `baremetalAi.maxContextFiles` | `number` | `6` | Maximum number of files to send as context. |
| `baremetalAi.maxContextBytes` | `number` | `16384` | Hard cap on total bytes of file context. |
| `baremetalAi.maxFileBytes` | `number` | `3500` | Maximum bytes included from a single file. |
| `baremetalAi.historyTurns` | `number` | `4` | Number of recent user/assistant turns to keep in model context. |
| `baremetalAi.firstTokenTimeoutSec` | `number` | `120` | Timeout before aborting a request that has not produced a first token. |
| `baremetalAi.numCtx` | `number` | `2048` | Ollama context window in tokens. |
| `baremetalAi.numThread` | `number` | `0` | Ollama CPU thread count. `0` lets Ollama choose automatically. |

## Known Issues

- Startup scans the first workspace folder immediately on activation.
- Only the first workspace folder is indexed in multi-root workspaces.
- Background summarization can compete with chat requests for the local Ollama process.
- Context selection and chunking are heuristic, not parser-backed for every language.
- The extension stores conversation history and summaries in VS Code global state without a retention setting.
- No automated test suite is currently included.

## Roadmap

- Add automated tests for indexing, context selection, prompt construction, and Ollama streaming.
- Improve multi-root workspace support.
- Add user controls for background summarization.
- Add retention controls for stored chat history and summaries.
- Improve parser-backed chunking for more languages.

## Contributing

Install dependencies:

```sh
npm install
```

Compile:

```sh
npm run compile
```

Watch during development:

```sh
npm run watch
```

Run the extension:

1. Open this repository in VS Code.
2. Press `F5`.
3. Use the Extension Development Host window to test Baremetal AI.

Package a VSIX:

```sh
npm run package
```

Before contributing, run:

```sh
npm run compile
npm audit --audit-level=low
```

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
