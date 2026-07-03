# Setup

Step-by-step guide to get Baremetal AI working on a fresh machine.

## 1. Install Ollama

- **Mac/Linux**: `curl -fsSL https://ollama.com/install.sh | sh`
- **Windows**: download installer from https://ollama.com/download/windows

Verify:

```bash
ollama --version
```

## 2. Start the Ollama daemon

On Mac/Windows, the installer adds it to login items — it's probably already running. Otherwise:

```bash
ollama serve
```

By default it listens on `http://localhost:11434`. Confirm:

```bash
curl http://localhost:11434/api/tags
```

You should get a JSON response (possibly with an empty `models` array).

## 3. Pull a model

Pick **one** to start. Disk requirements in parentheses.

```bash
ollama pull deepseek-coder:6.7b   # ~3.8 GB — best code quality
ollama pull mistral:7b            # ~4.1 GB — balanced
ollama pull llama2:7b             # ~3.8 GB — baseline
```

Confirm it's there:

```bash
ollama list
```

## 4. Test the model directly

```bash
ollama run deepseek-coder:6.7b "Write a python function that reverses a string"
```

If you get a sensible answer, the model works.

## 5. Build & install the extension

From the extension repo root:

```bash
npm install
npm run compile
```

### Option A — Develop in-place

Open the repo in VS Code and press **F5**. A second VS Code window opens with the extension loaded ("Extension Development Host"). Look for the Baremetal AI icon in the activity bar.

### Option B — Install as `.vsix`

```bash
npm install -g @vscode/vsce
npm run package          # produces baremetal-ai-0.1.0.vsix
code --install-extension baremetal-ai-0.1.0.vsix
```

## 6. Configure the extension

Open VS Code Settings → search "Baremetal AI". At minimum, set `baremetalAi.model` to whatever you pulled.

## 7. First-run checklist

In a real project:

- [ ] Open the **Baremetal AI** view from the activity bar.
- [ ] Status dot at top-left should be green ("Ollama connected").
- [ ] Open any source file.
- [ ] Type a question in the chat (e.g. "what does this file do?") and hit `Ctrl+Enter`.
- [ ] Watch the response stream in.
- [ ] Try requesting an edit ("add JSDoc to the exported functions"). A diff should appear with **Accept** / **Reject** buttons per hunk.
- [ ] Click **Accept** on a hunk and confirm the file changes in the editor (and is undoable with `Ctrl+Z`).

If any of these fail, see [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
