import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Logger } from '../logger';
import type { PeerManager } from '../connection/peerManager';

export interface PeerServerOptions {
  host: string;
  port: number;
  peers: PeerManager;
  logger?: Logger;
  maxPayload?: number;
}

export interface PeerServerHandle {
  port: number;
  ready: Promise<void>;
  close(): void;
}

/**
 * Minimal peer-only WebSocket listener. Unlike AccessServer it does not expose
 * the web UI or admin API, which makes it suitable for agentBot-style hosts
 * that only need to be reachable as an X peer.
 */
export function startPeerServer(options: PeerServerOptions): PeerServerHandle {
  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxPayload ?? 2 * 1024 * 1024,
  });
  let settleReady: (() => void) | undefined;
  let failReady: ((error: Error) => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    settleReady = resolve;
    failReady = reject;
  });
  server.on('error', (error) => {
    options.logger?.error('peer server error', { error: error.message });
    failReady?.(error);
  });
  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path !== '/peer') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      options.peers.accept(ws, req);
    });
  });
  server.listen(options.port, options.host, () => {
    settleReady?.();
    options.logger?.info('peer server listening', {
      host: options.host,
      port: options.port,
    });
  });
  return {
    get port() {
      const address = server.address();
      return typeof address === 'object' && address ? address.port : options.port;
    },
    ready,
    close() {
      wss.close();
      server.close();
    },
  };
}
