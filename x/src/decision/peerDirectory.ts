import type { PeerDescriptorPayload } from '../protocol/types';

export interface PeerDirectoryEntry {
  descriptor: PeerDescriptorPayload;
  updatedAt: number;
}

export class PeerDirectory {
  private readonly entries = new Map<string, PeerDirectoryEntry>();

  set(peerId: string, descriptor: PeerDescriptorPayload): void {
    this.entries.set(peerId, { descriptor, updatedAt: Date.now() });
  }

  get(peerId: string): PeerDirectoryEntry | undefined {
    return this.entries.get(peerId);
  }

  list(): { peerId: string; descriptor: PeerDescriptorPayload; updatedAt: number }[] {
    return [...this.entries.entries()].map(([peerId, entry]) => ({ peerId, ...entry }));
  }

  remove(peerId: string): void {
    this.entries.delete(peerId);
  }
}
