import { describe, expect, it } from 'vitest';
import { applyContextBudget, estimateMessages, estimateTokens } from '../src/decision/contextBudget';
import type { ChatMessage } from '../src/protocol/types';

describe('context budget', () => {
  it('estimates tokens and leaves small histories untouched', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'be helpful' },
      { role: 'user', content: 'hi' },
    ];
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateMessages(messages)).toBeGreaterThan(0);
    const result = applyContextBudget(messages, 1000);
    expect(result.summarized).toBe(false);
    expect(result.messages).toHaveLength(2);
  });

  it('summarizes older turns and keeps the newest message', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `message-${i}-`.repeat(20) });
    }
    const result = applyContextBudget(messages, 80);
    expect(result.summarized).toBe(true);
    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(result.messages.at(-1)?.content).toBe('message-19-'.repeat(20));
    expect(result.messages.some((m) => m.content.includes('earlier context summary'))).toBe(true);
    expect(result.estimatedTokens).toBeLessThanOrEqual(200);
  });

  it('never drops the final message even if it alone exceeds budget', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'old '.repeat(100) },
      { role: 'user', content: 'latest '.repeat(100) },
    ];
    const result = applyContextBudget(messages, 10);
    expect(result.messages.at(-1)?.content.startsWith('latest')).toBe(true);
  });
});
