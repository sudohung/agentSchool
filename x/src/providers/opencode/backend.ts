import type { AgentProfileConfig } from '../../config/config';
import type { AgentBackend, AgentBackendContext } from '../../agent/backend';
import type { AgentClient } from '../../pool/pool';
import { OpencodeClient } from '../../pool/opencodeClient';
import { OpenCodeProtocolRegistry } from './registry';

export class OpenCodeBackend implements AgentBackend {
  readonly provider = 'opencode';
  readonly transport = 'http-sse';
  private readonly protocols = new OpenCodeProtocolRegistry();

  validate(profile: AgentProfileConfig): void {
    if (!profile.baseUrl) {
      throw new Error(`opencode profile ${profile.id} requires baseUrl`);
    }
  }

  create(profile: AgentProfileConfig, context: AgentBackendContext): AgentClient {
    this.validate(profile);
    return new OpencodeClient({
      baseUrl: profile.baseUrl,
      token: profile.token,
      password: profile.password,
      version: profile.version,
      logger: context.logger,
      onStreamOpen: context.onStreamOpen,
      onStreamFailure: context.onStreamFailure,
      onReconnect: context.onReconnect,
      protocolRegistry: this.protocols,
    });
  }
}
