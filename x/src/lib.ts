export { createXNode } from './core/node';
export { generateIdentity } from './connection/crypto';
export type { XNode, XNodeOptions } from './core/node';
export { loadConfig, DEFAULT_BINDINGS, resolveTransport } from './config/config';
export type {
  XConfig,
  BindingsConfig,
  AgentProfileConfig,
  AgentInstanceConfig,
  PeerConfig,
  PeerPolicy,
} from './config/config';
export { openDatabase, closeDatabase } from './store/db';
export { Store } from './store/dao';
export type { SessionRecord, TurnRecord, StoredMessage } from './store/dao';
export { startPeerServer } from './access/peerServer';
export type { PeerServerOptions, PeerServerHandle } from './access/peerServer';
export { SessionManager } from './session/sessionManager';
export { BindingManager } from './session/bindingManager';
export { ProviderRegistry } from './executor/registry';
export { OpencodeProvider } from './executor/opencodeProvider';
export { XPeerProvider } from './executor/xpeerProvider';
export {
  parseExecutorRef,
  executorKey,
  executorUri,
  localExecutorRef,
  peerExecutorRef,
} from './decision/executorRef';
export type {
  Binding,
  BindingState,
  ExecutorRef,
  ExecutorProvider,
  ExecutorEvent,
  ProviderCapabilities,
} from './executor/types';
