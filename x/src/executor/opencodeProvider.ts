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
  snapshot: true,
  replay: 'auto',
  attachments: true,
};

export class OpencodeProvider implements ExecutorProvider {
  readonly type = 'opencode' as const;
  readonly capabilities = CAPABILITIES;

  constructor(private readonly host: ExecutorHost) {}

  async probe(_executor: ExecutorRef): Promise<{ healthy: boolean; detail?: string }> {
    return { healthy: true };
  }

  open(binding: Binding, input: OpenInput): Promise<OpenResult> {
    return this.host.prepareLocalBinding(binding, input);
  }

  resume(binding: Binding, _context: ChatMessage[]): Promise<OpenResult> {
    return this.host.probeLocalBinding(binding);
  }

  prompt(binding: Binding, turn: TurnRef, text: string): Promise<void> {
    return this.host.runLocalPrompt(binding, turn, text);
  }

  cancel(binding: Binding, turn: TurnRef, reason: string): Promise<void> {
    return this.host.abortLocalPrompt(binding, turn, reason);
  }

  answer(binding: Binding, interaction: InteractionRef, input: AnswerInput): Promise<void> {
    return this.host.answerLocalInteraction(binding, interaction, input);
  }

  async park(_binding: Binding): Promise<void> {
    // Local bindings keep their agentSessionId; there is no remote lease to release.
  }

  async close(_binding: Binding, _reason: string): Promise<void> {
    // Never delete the underlying opencode session: it may be reused by another binding.
  }
}
