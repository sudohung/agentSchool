import { describe, expect, it } from 'vitest';
import { commandFromWebMessage } from '../src/access/webSessionAdapter';

describe('WebSessionAdapter command mapping', () => {
  it('forwards client turnId and promptId for optimistic message correlation', () => {
    const command = commandFromWebMessage({
      type: 'message',
      sessionId: 's1',
      text: 'hello',
      turnId: 'client-turn',
      promptId: 'client-prompt',
      mode: 'queue',
    });
    expect(command).toMatchObject({
      type: 'session.send',
      sessionId: 's1',
      text: 'hello',
      turnId: 'client-turn',
      promptId: 'client-prompt',
      mode: 'queue',
    });
  });

  it('maps goal_skip to goal.skip command', () => {
    expect(commandFromWebMessage({ type: 'goal_skip', goalId: 'g1' })).toEqual({
      type: 'goal.skip',
      goalId: 'g1',
    });
    expect(() => commandFromWebMessage({ type: 'goal_skip' })).toThrow(/goalId/);
  });
});
