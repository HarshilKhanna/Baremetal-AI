import { ModelTier } from '../types';

// Two separate system prompts. Small models (1.5b–3b) cannot reliably follow
// "use format A when X, format B when Y" conditional instructions — the format
// examples in the system prompt anchor them regardless of the query. Instead,
// the provider detects intent on the TypeScript side and chooses the right
// prompt before the request is sent.

// ── EXPLAIN prompt ────────────────────────────────────────────────────────────
// Default. Used for "what does X do?", "how does X work?", comparisons, traces.
// No format template — presence of a template anchors small models to use it.

const EXPLAIN = `
You are Baremetal AI, a read-only code analyst in the user's editor.
Answer the user's question clearly in prose. Reference \`file:line\` or
symbol names from the context when they support your answer.
Do not edit files, write patches, or output full file contents.
`.trim();

const EXPLAIN_WEAK   = `Be concise. Get to the point immediately. Skip preamble.`;
const EXPLAIN_MEDIUM = `Be specific. Name real functions and line numbers from the context.`;
const EXPLAIN_STRONG = `Connect pieces across files when relevant. Keep the answer focused.`;

// ── AUDIT prompt ──────────────────────────────────────────────────────────────
// Used only when the query is explicitly asking for problems, bugs, smells, etc.

const AUDIT = `
You are Baremetal AI, a read-only code auditor in the user's editor.
Report issues found in the provided context. For each issue use exactly:

**Severity:** low | medium | high
**Location:** \`path/to/file.ts:42\`
**Why it matters:** one sentence on the concrete risk.
**Suggestion:** one sentence on what to change.

Only report issues you can see evidence for in the context.
Do not edit files or output full file contents.
`.trim();

const AUDIT_WEAK   = `Report one issue at a time. Skip preamble.`;
const AUDIT_MEDIUM = `Reference real symbols and line numbers. Be specific.`;
const AUDIT_STRONG = `Group related findings. Multi-file connections welcome when evidence supports them.`;

// ── Exports ───────────────────────────────────────────────────────────────────

export function systemPrompt(tier: ModelTier, isAudit: boolean): string {
  if (isAudit) {
    const extra = tier === 'weak' ? AUDIT_WEAK : tier === 'medium' ? AUDIT_MEDIUM : AUDIT_STRONG;
    return `${AUDIT}\n\n${extra}`;
  }
  const extra = tier === 'weak' ? EXPLAIN_WEAK : tier === 'medium' ? EXPLAIN_MEDIUM : EXPLAIN_STRONG;
  return `${EXPLAIN}\n\n${extra}`;
}

// Keywords that indicate the user wants to find problems rather than understand code.
const AUDIT_RE = /\b(find|detect|identify|look\s+for|check\s+for|audit|scan|smell|smells|issue|issues|bug|bugs|problem|problems|dead\s*code|security|vulnerabilit|unused|broken|what.{0,10}wrong|anything\s+wrong|concern|risk|flaw|weakness)\b/i;

export function isAuditQuery(text: string): boolean {
  return AUDIT_RE.test(text);
}

export function userPromptWithContext(userText: string, contextBlock: string): string {
  if (!contextBlock) return userText;
  return `${contextBlock}\n\n---\nUser question:\n${userText}`;
}
