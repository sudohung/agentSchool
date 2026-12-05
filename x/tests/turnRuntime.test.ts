import { describe, expect, it } from 'vitest';
import { TurnRuntime } from '../src/session/turnRuntime';

function runtime() {
  return new TurnRuntime({
    turnId: 'turn-1',
    executionId: 'exec-1',
    promptId: 'prompt-1',
    baselineMessageIds: ['old'],
  });
}

describe('turn runtime', () => {
  it('deduplicates cumulative parts and keeps reasoning separate', () => {
    const turn = runtime();
    expect(turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'Hel' })).toBe('Hel');
    expect(turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'Hello' })).toBe('lo');
    expect(turn.observePart({ messageId: 'm1', partId: 'r1', kind: 'reasoning', text: 'think' })).toBe('think');
    expect(turn.finalText).toBe('Hello');
    expect(turn.reasoningText).toBe('think');
  });

  it('accumulates v2 delta parts into readable full-part text', () => {
    const turn = runtime();
    turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'Hel', delta: true });
    turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'lo', delta: true });
    expect(turn.partText('m1', 'p1')).toBe('Hello');
    expect(turn.result().text).toBe('Hello');
  });

  it('ignores baseline messages and aggregates all assistant text for the turn', () => {
    const turn = runtime();
    expect(turn.observePart({ messageId: 'old', partId: 'p1', kind: 'text', text: 'old answer' })).toBe('');
    turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'intermediate' });
    turn.observeMessageFinish('m1', 'tool-calls');
    turn.observePart({ messageId: 'm2', partId: 'p1', kind: 'text', text: 'final answer' });
    turn.observeMessageFinish('m2', 'stop');
    expect(turn.result()).toMatchObject({
      text: 'intermediatefinal answer',
      sourceMessageId: 'm2',
      turnId: 'turn-1',
    });
  });

  it('replaces a divergent snapshot instead of appending it', () => {
    const turn = runtime();
    turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'Hello' });
    expect(turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'Hi' })).toBe('');
    expect(turn.partText('m1', 'p1')).toBe('Hi');
    expect(turn.result().text).toBe('Hi');
  });

  it('ignores a replayed identical snapshot', () => {
    const turn = runtime();
    turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'Hello' });
    expect(turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'Hello' })).toBe('');
    expect(turn.result().text).toBe('Hello');
  });

  it('prefers a longer snapshot over a partial streamed final message', () => {
    const turn = runtime();
    turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'short' });
    turn.observeMessageFinish('m1', 'stop');
    turn.applySnapshot({
      state: 'idle',
      finalMessageId: 'm1',
      text: 'a much longer final answer',
    });
    expect(turn.result().text).toBe('a much longer final answer');
  });

  it('allows a snapshot to supply the final stop message and reasoning', () => {
    const turn = runtime();
    turn.observePart({ messageId: 'm1', partId: 'p1', kind: 'text', text: 'partial' });
    turn.applySnapshot({
      state: 'idle',
      finalMessageId: 'm2',
      text: 'final snapshot text',
      reasoning: 'snapshot reasoning',
    });
    expect(turn.result()).toMatchObject({
      text: 'final snapshot text',
      reasoning: 'snapshot reasoning',
      sourceMessageId: 'm2',
    });
  });
});
