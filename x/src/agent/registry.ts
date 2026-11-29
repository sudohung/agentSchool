import type { AgentProfileConfig } from '../config/config';
import type { AgentBackendContext, AgentBackendDescriptor } from './backend';
import type { AgentBackend } from './backend';
import type { AgentClient } from '../pool/pool';
import { OpenCodeBackend } from '../providers/opencode/backend';

export class AgentBackendRegistry {
  private readonly backends = new Map<string, AgentBackend>();

  constructor(backends: AgentBackend[] = [new OpenCodeBackend()]) {
    for (const backend of backends) {
      this.register(backend);
    }
  }

  register(backend: AgentBackend): void {
    if (this.backends.has(backend.provider)) {
      throw new Error(`agent backend ${backend.provider} is already registered`);
    }
    this.backends.set(backend.provider, backend);
  }

  create(profile: AgentProfileConfig, context: AgentBackendContext): AgentClient {
    const provider = profile.provider ?? 'opencode';
    const backend = this.backends.get(provider);
    if (!backend) {
      throw new Error(`agent backend ${provider} is not registered`);
    }
    backend.validate(profile);
    return backend.create(profile, context);
  }

  list(): AgentBackendDescriptor[] {
    return [...this.backends.values()].map((backend) => ({
      provider: backend.provider,
      transport: backend.transport,
    }));
  }
}
