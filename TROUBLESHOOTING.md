# Troubleshooting

## "Ollama unreachable" / red status dot

1. Is the daemon running?
   ```bash
   curl http://localhost:11434/api/tags
   ```
   Should return JSON. If the connection refuses, start it:
   ```bash
   ollama serve
   ```
2. Did you change the URL in settings? Check `baremetalAi.ollamaUrl` (default `http://localhost:11434`, no trailing slash).
3. Firewall? Some corporate firewalls block `localhost:11434`. Try `127.0.0.1:11434` instead.

## "Ollama 404" or "model not found"

You haven't pulled the model named in `baremetalAi.model`.

```bash
ollama list                        # what do I have?
ollama pull deepseek-coder:6.7b   # get one
```

Then update the `baremetalAi.model` setting to match exactly (including the tag).

## Extension doesn't appear in the activity bar

1. Did you compile? `npm run compile` must produce `out/extension.js`.
2. Reload the window: `Ctrl+Shift+P` → "Developer: Reload Window".
3. Check the Extension Host log: `Ctrl+Shift+P` → "Developer: Show Logs..." → "Extension Host". Errors during activation show up here.

## Diff appears but [Apply] does nothing / fails

The most common cause: **the file changed since the suggestion was generated**. The extension refuses to overwrite content it didn't see. Solutions:

- Click **Revise** on the suggestion and tell the AI to regenerate against the current file.
- Or simply ask again — the next response will work against the current state.

If apply fails for another reason, the toast will tell you why (permissions, file deleted, etc.).

## Code suggestions are low-quality / wrong

- `llama2:7b` is genuinely weak for code. Switch to `deepseek-coder:6.7b` or `qwen2.5-coder:7b`.
- Lower the temperature (`baremetalAi.temperature: 0.1`) for more deterministic output.
- The model can only see the files in context. If your question depends on a file that wasn't selected, mention it by name in the prompt — the selector will pick it up.
- Run `Baremetal AI: Reindex Workspace` after large file moves.

## "Cannot find module 'vscode'" when building

You're running `tsc` outside VS Code without `@types/vscode` installed. Run `npm install` first.

## Streaming response stops mid-way

Two common causes:
1. The model output completed but Ollama held the socket open. Refresh the chat (clear history and try again).
2. You hit the model's context window. Reduce `baremetalAi.maxContextBytes` and `baremetalAi.historyTurns`.

## Performance: indexing freezes on huge repos

The indexer skips files larger than 1 MB and ignores common build dirs (`node_modules`, `dist`, `.git`, etc.), but on monorepos with hundreds of thousands of files, the initial scan still takes a few seconds. Future fix: incremental indexing on demand.

## Where are logs?

- VS Code's **Extension Host** log (the path is shown by `Developer: Open Logs Folder`).
- Ollama's log: `~/.ollama/logs/server.log` (Mac/Linux), `%LOCALAPPDATA%\Ollama\server.log` (Windows).

## Still stuck?

Run `Baremetal AI: Check Ollama Connection` from the command palette. The notification will tell you exactly what's reachable and which models are installed.
