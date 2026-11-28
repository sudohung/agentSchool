import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { peersFileSchema, type PeerConfig } from './config';

/**
 * Reads and writes the peer connection file (config/peers.json).
 * Entries hold the peer URL + its RSA public key (PEM); the fingerprint is
 * derived from the key and used for pinning during the handshake.
 */
export class PeerConfigStore {
  constructor(private readonly filePath: string) {}

  load(): PeerConfig[] {
    if (!existsSync(this.filePath)) {
      return [];
    }
    const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
    return peersFileSchema.parse(raw).peers;
  }

  save(peers: PeerConfig[]): PeerConfig[] {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify({ peers }, null, 2) + '\n', { mode: 0o600 });
    return peers;
  }

  get(id: string): PeerConfig | undefined {
    return this.load().find((peer) => peer.id === id);
  }

  upsert(peer: PeerConfig): PeerConfig[] {
    const peers = this.load();
    const index = peers.findIndex((entry) => entry.id === peer.id);
    if (index >= 0) {
      peers[index] = peer;
    } else {
      peers.push(peer);
    }
    return this.save(peers);
  }

  remove(id: string): PeerConfig[] {
    const peers = this.load().filter((peer) => peer.id !== id);
    return this.save(peers);
  }
}
