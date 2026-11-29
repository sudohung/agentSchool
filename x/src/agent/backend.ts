import type { AgentProfileConfig } from '../config/config';
import type { Logger } from '../logger';
import type { AgentClient } from '../pool/pool';

export type AgentTransportKind = 'http-sse' | 'stdio' | 'websocket' | 'custom';

export interface AgentBackendContext {
  logger: Logger;
  onStreamOpen?: () => void;
  onStreamFailure?: (error: Error) => void;
  onReconnect?: () => void;
}

export interface AgentBackend {
  readonly provider: string;
  readonly transport: AgentTransportKind;

  validate(profile: AgentProfileConfig): void;
  create(profile: AgentProfileConfig, context: AgentBackendContext): AgentClient;
}

export interface AgentBackendDescriptor {
  provider: string;
  transport: AgentTransportKind;
}
