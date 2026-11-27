import type { CapabilityEntry } from '../protocol/types';

export type RegistryListener = (entries: CapabilityEntry[]) => void;

export interface CapabilityRegistryOptions {
  local: () => CapabilityEntry[];
}

export class CapabilityRegistry {
  private readonly remote = new Map<string, CapabilityEntry[]>();
  private readonly listeners = new Set<RegistryListener>();

  constructor(private readonly options: CapabilityRegistryOptions) {}

  local(): CapabilityEntry[] {
    return this.options.local();
  }

  snapshot(): CapabilityEntry[] {
    return [...this.local(), ...[...this.remote.values()].flat()];
  }

  setPeer(peerId: string, entries: CapabilityEntry[], version = Date.now()): void {
    this.remote.set(
      peerId,
      entries.map((entry) => ({ ...entry, source: 'peer', peerId, version })),
    );
    this.notify();
  }

  removePeer(peerId: string): void {
    if (this.remote.delete(peerId)) {
      this.notify();
    }
  }

  peers(): string[] {
    return [...this.remote.keys()];
  }

  entriesForPeer(peerId: string): CapabilityEntry[] {
    return this.remote.get(peerId) ?? [];
  }

  onChange(listener: RegistryListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    const entries = this.snapshot();
    for (const listener of this.listeners) {
      listener(entries);
    }
  }
}
