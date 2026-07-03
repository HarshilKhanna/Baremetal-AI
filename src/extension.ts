import * as vscode from 'vscode';
import { onSettingsChanged, readSettings } from './config';
import { WorkspaceIndexer } from './codebase/indexer';
import { ImportGraph } from './codebase/graph';
import { Summarizer } from './codebase/summarizer';
import { ChatViewProvider } from './chat/provider';
import { OllamaClient } from './llm/client';
import { EmbeddingStore } from './codebase/embeddings';

export async function activate(context: vscode.ExtensionContext) {
  const indexer = new WorkspaceIndexer();
  await indexer.start();
  const graph = new ImportGraph(indexer);

  // Background summariser. Attaches to the indexer so the context engine can
  // pull module/codebase summaries; runs Ollama calls on a slow timer so it
  // doesn't compete with the user's chat for inference.
  const summarizer = new Summarizer(indexer, () => readSettings(), context.globalState);
  indexer.summaries = summarizer;
  summarizer.start();

  const embeddings = new EmbeddingStore(indexer, () => readSettings());
  embeddings.start();

  const provider = new ChatViewProvider(context, indexer, graph, embeddings);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    onSettingsChanged(s => provider.applySettings(s)),
    vscode.commands.registerCommand('baremetalAi.openChat', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.baremetal-ai');
    }),
    vscode.commands.registerCommand('baremetalAi.reindex', async () => {
      await indexer.reindex();
      vscode.window.showInformationMessage('Baremetal AI: workspace reindexed.');
    }),
    vscode.commands.registerCommand('baremetalAi.clearHistory', () => {
      provider.clearHistory();
      vscode.window.showInformationMessage('Baremetal AI: conversation cleared.');
    }),
    vscode.commands.registerCommand('baremetalAi.checkOllama', async () => {
      const client = new OllamaClient(readSettings());
      const res = await client.ping();
      if (res.ok) {
        const models = await client.listModels();
        vscode.window.showInformationMessage(
          `Baremetal AI: Ollama OK. Models: ${models.length ? models.join(', ') : '(none installed)'}`,
        );
      } else {
        vscode.window.showErrorMessage(
          `Baremetal AI: Ollama not reachable — ${res.detail}`,
        );
      }
      provider.checkOllama();
    }),
    { dispose: () => provider.dispose() },
    { dispose: () => indexer.dispose() },
    { dispose: () => summarizer.dispose() },
    { dispose: () => embeddings.dispose() },
  );

  // Best-effort: warn the user once if Ollama isn't reachable on activation.
  // We don't await this — extension activation should never block on the network.
  void (async () => {
    const client = new OllamaClient(readSettings());
    const res = await client.ping();
    if (!res.ok) {
      vscode.window.showWarningMessage(
        `Baremetal AI: Ollama not reachable (${res.detail}). Run "ollama serve" or update baremetalAi.ollamaUrl.`,
        'Open Settings',
      ).then(choice => {
        if (choice === 'Open Settings') {
          vscode.commands.executeCommand('workbench.action.openSettings', 'baremetalAi');
        }
      });
    }
  })();
}

export function deactivate() {
  // Resources are released through context.subscriptions.
}
