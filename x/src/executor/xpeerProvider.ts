import type { ChatMessage } from '../protocol/types';
import type {
  AnswerInput,
  Binding,
  ExecutorHost,
  ExecutorProvider,
  ExecutorRef,
  InteractionRef,
  OpenInput,
  OpenResult,
  ProviderCapabilities,
  TurnRef,
} from './types';

const CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  interactions: true,
  cancel: true,
  park: true,
  resume: true,
  snapshot: false,
  replay: 'auto',
  attachments: false,
};

export class XPeerProvider implements ExecutorProvider {
  readonly type = 'xpeer' as const;
  readonly capabilities = CAPABILITIES;

  constructor(private readonly host: ExecutorHost) {}

  async probe(executor: ExecutorRef): Promise<{ healthy: boolean; detail?: string }> {
    if (!executor.nodeId) {
      return { healthy: false, detail: 'missing peer id' };
    }
    return { healthy: true };
  }

  open(binding: Binding, input: OpenInput): Promise<OpenResult> {
    return this.host.preparePeerBinding(binding, input);
  }

  resume(binding: Binding, context: ChatMessage[]): Promise<OpenResult> {
    return this.host.resumePeerBinding(binding, context);
  }

  prompt(binding: Binding, turn: TurnRef, text: string): Promise<void> {
    return this.host.runPeerPrompt(binding, turn, text);
  }

  cancel(binding: Binding, turn: TurnRef, reason: string): Promise<void> {
    return this.host.abortPeerPrompt(binding, turn, reason);
  }

  answer(binding: Binding, interaction: InteractionRef, input: AnswerInput): Promise<void> {
    return this.host.answerPeerInteraction(binding, interaction, input);
  }

  async park(_binding: Binding): Promise<void> {
    // Keep the remote session and lease alive so switching back resumes instantly.
  }

  close(binding: Binding, reason: string): Promise<void> {
    return this.host.closePeerBinding(binding, reason);
  }
}
