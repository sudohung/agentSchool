import type { ExecutorProvider, ExecutorProviderType, ProviderCapabilities } from './types';

export class ProviderRegistry {
  private readonly providers = new Map<ExecutorProviderType, ExecutorProvider>();

  constructor(providers: ExecutorProvider[] = []) {
    for (const provider of providers) {
      this.register(provider);
    }
  }

  register(provider: ExecutorProvider): void {
    if (this.providers.has(provider.type)) {
      throw new Error(`executor provider ${provider.type} is already registered`);
    }
    this.providers.set(provider.type, provider);
  }

  has(type: string): boolean {
    return this.providers.has(type as ExecutorProviderType);
  }

  get(type: string): ExecutorProvider | undefined {
    return this.providers.get(type as ExecutorProviderType);
  }

  require(type: string): ExecutorProvider {
    const provider = this.get(type);
    if (!provider) {
      throw new Error(`PROVIDER_UNSUPPORTED: executor provider ${type} is not registered`);
    }
    return provider;
  }

  capabilities(type: string): ProviderCapabilities {
    return this.require(type).capabilities;
  }

  list(): { type: ExecutorProviderType; capabilities: ProviderCapabilities }[] {
    return [...this.providers.values()].map((provider) => ({
      type: provider.type,
      capabilities: provider.capabilities,
    }));
  }
}
