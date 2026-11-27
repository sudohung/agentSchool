import type { ChatMessage } from '../protocol/types';

export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  // Rough heuristic: ~4 chars per token for mixed CJK/Latin text.
  return Math.ceil(text.length / 4);
}

export function estimateMessages(messages: ChatMessage[]): number {
  return messages.reduce((total, message) => total + estimateTokens(message.content) + 4, 0);
}

export interface ContextBudgetResult {
  messages: ChatMessage[];
  estimatedTokens: number;
  summarized: boolean;
  droppedMessages: number;
}

export interface ContextBudgetOptions {
  summaryLimit?: number;
  now?: number;
}

/**
 * Keeps system prompts + the newest messages that fit the budget.
 * Older turns are collapsed into a single system summary so the upstream
 * X never forwards an unbounded history.
 */
export function applyContextBudget(
  messages: ChatMessage[],
  budgetTokens: number,
  options: ContextBudgetOptions = {},
): ContextBudgetResult {
  const estimated = estimateMessages(messages);
  if (estimated <= budgetTokens) {
    return { messages: [...messages], estimatedTokens: estimated, summarized: false, droppedMessages: 0 };
  }

  const summaryLimit = Math.min(options.summaryLimit ?? 1200, Math.max(80, budgetTokens * 2));
  const systems = messages.filter((m) => m.role === 'system');
  const conversation = messages.filter((m) => m.role !== 'system');

  let keepFrom = conversation.length - 1;
  let used = estimateMessages(systems) + estimateTokens(conversation[keepFrom]?.content ?? '');
  let dropped = 0;
  while (keepFrom > 0) {
    const next = conversation[keepFrom - 1];
    const cost = estimateTokens(next.content) + 4;
    if (used + cost > budgetTokens) {
      break;
    }
    used += cost;
    keepFrom -= 1;
  }
  dropped = keepFrom;

  const kept = conversation.slice(keepFrom);
  let summary = '';
  if (dropped > 0) {
    const parts = conversation.slice(0, dropped).map((m) => `${m.role}: ${m.content.slice(0, 120)}`);
    summary = truncate(parts.join('\n'), summaryLimit);
  }

  const result: ChatMessage[] = [
    ...systems,
    ...(summary ? [{ role: 'system' as const, content: `[earlier context summary]\n${summary}` }] : []),
    ...kept,
  ];

  return {
    messages: result,
    estimatedTokens: estimateMessages(result),
    summarized: dropped > 0,
    droppedMessages: dropped,
  };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}…`;
}
