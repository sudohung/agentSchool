import type { AgentCapabilities } from '../../src/agent/types';

export const TEST_AGENT_CAPABILITIES: AgentCapabilities = {
  streaming: true,
  sessions: true,
  sessionReuse: true,
  snapshot: true,
  abort: true,
  permission: true,
  question: true,
  modelSelection: true,
  agentSelection: true,
  workdirSelection: true,
  catalog: true,
  reconnectRecovery: 'snapshot',
};
