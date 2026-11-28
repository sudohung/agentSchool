import type { LlmConfig } from '../config/config';
import { silentLogger, type Logger } from '../logger';
import type { CapabilityEntry, ChatMessage } from '../protocol/types';

export interface LlmChoiceInput {
  text: string;
  candidates: CapabilityEntry[];
  traceId: string;
  recentMessages?: ChatMessage[];
}

export interface LlmChoice {
  agentId: string;
  reason: string;
}

export interface LlmDecider {
  choose(input: LlmChoiceInput): Promise<LlmChoice | null>;
}

export interface OpenAiLlmDeciderOptions {
  config: LlmConfig;
  logger?: Logger;
  fetchImpl?: typeof fetch;
}

export class OpenAiLlmDecider implements LlmDecider {
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: OpenAiLlmDeciderOptions) {
    this.log = options.logger ?? silentLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async choose(input: LlmChoiceInput): Promise<LlmChoice | null> {
    const candidates = input.candidates.map((c) => ({
      agentId: c.agentId,
      peerId: c.peerId ?? null,
      source: c.source,
      tags: c.tags,
      model: c.model ?? null,
    }));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.config.timeoutMs ?? 15000);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(`${this.options.config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.config.apiKey ? { authorization: `Bearer ${this.options.config.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.options.config.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                'You route tasks to agents. Pick exactly one agentId from the provided candidates. ' +
                'Reply with JSON: {"agentId": "<id>", "reason": "<short reason>"}. Never invent ids.',
            },
            {
              role: 'user',
              content: JSON.stringify({
                task: truncate(input.text, 4000),
                recentMessages: (input.recentMessages ?? []).slice(-5).map((message) => ({
                  role: message.role,
                  content: truncate(message.content, 2000),
                })),
                candidates,
              }),
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const data = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      const content = data.choices?.[0]?.message?.content;
      if (!content) {
        return null;
      }
      const parsed = JSON.parse(content) as { agentId?: string; reason?: string };
      if (!parsed.agentId || !candidates.some((c) => c.agentId === parsed.agentId)) {
        return null;
      }
      return { agentId: parsed.agentId, reason: parsed.reason ?? 'llm choice' };
    } catch (error) {
      this.log.warn('llm routing failed', { error: (error as Error).message, traceId: input.traceId });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}
