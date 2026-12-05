export type AgentSessionId = string;

export type AgentSessionState = 'running' | 'idle' | 'error' | 'missing' | 'unknown';

export interface AgentEvent {
  type: string;
  /** Upstream event id, when the provider exposes one (used to drop replayed duplicates). */
  id?: string;
  properties?: Record<string, unknown>;
}

export interface PromptReceipt {
  messageId?: string;
  turnId?: string;
  raw?: unknown;
}

export interface AgentSnapshotAnchor {
  baselineMessageIds: string[];
  userMessageId?: string;
  userMessageOrder?: number;
}

export interface AgentSnapshot {
  state: AgentSessionState;
  text?: string;
  reasoning?: string;
  error?: string;
  reason?:
    | 'idle-stop'
    | 'idle'
    | 'current-turn-error'
    | 'historical-error'
    | 'tool-step'
    | 'legacy-completed'
    | 'missing-anchor'
    | 'missing'
    | 'unknown';
  finalMessageId?: string;
  messageIds?: string[];
  anchor?: AgentSnapshotAnchor;
}

export interface AgentCatalogOption {
  value: string;
  label: string;
  provider?: string;
}

export interface AgentPathOption {
  value: string;
  label: string;
  projectID?: string;
}

export interface AgentCatalog {
  models: AgentCatalogOption[];
  agents: AgentCatalogOption[];
  paths: AgentPathOption[];
}

export interface AgentCreateSessionInput {
  title?: string;
  directory?: string;
  model?: string;
  agent?: string;
}

export interface AgentPromptInput {
  agent?: string;
  model?: string;
  workdir?: string;
}

export interface AgentCapabilities {
  streaming: boolean;
  sessions: boolean;
  sessionReuse: boolean;
  snapshot: boolean;
  abort: boolean;
  permission: boolean;
  question: boolean;
  modelSelection: boolean;
  agentSelection: boolean;
  workdirSelection: boolean;
  catalog: boolean;
  reconnectRecovery: 'snapshot' | 'replay' | 'none';
}
