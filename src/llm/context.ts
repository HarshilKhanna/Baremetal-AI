import { SelectedContext } from '../types';

// Packs the selected files into a single string the model can read.
// Format mirrors what we ask the model to emit, so it can copy-paste structure.

export function formatContextBlock(ctx: SelectedContext): string {
  if (ctx.files.length === 0) return '';
  const parts: string[] = [];
  parts.push(
    `Project context (${ctx.files.length} file${ctx.files.length === 1 ? '' : 's'}` +
      `${ctx.truncated ? ', truncated to fit' : ''}):`,
  );
  for (const f of ctx.files) {
    const trunc = f.truncated ? ' [truncated]' : '';
    parts.push(`\n\`\`\`${f.meta.language} file=${f.meta.relPath}${trunc}\n${f.content}\n\`\`\``);
  }
  return parts.join('\n');
}

// Cheap token estimate: ~4 chars per token. Good enough to decide when to trim.
export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 4);
}
