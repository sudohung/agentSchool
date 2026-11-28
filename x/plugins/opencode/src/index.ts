import type { Plugin, PluginOptions } from '@opencode-ai/plugin';
import { resolveOptions } from './config.js';
import { XClient } from './client.js';
import { setupX } from './v2.js';

/**
 * OpenCode 1.x server plugin (legacy hook API).
 *
 * Registers tools that let an OpenCode agent talk to an X node natively:
 * discover agents/peers, delegate tasks, poll results, cancel, and answer
 * permission/question prompts.
 */
export const XPlugin: Plugin = async (_input, rawOptions?: PluginOptions) => {
  const options = resolveOptions(rawOptions as Record<string, unknown> | undefined);
  if (!options.enabled) {
    return {};
  }

  const client = new XClient({
    baseUrl: options.baseUrl,
    adminBaseUrl: options.adminBaseUrl,
    token: options.token,
  });

  // Loaded lazily so OpenCode 2.x never imports the 1.x tool SDK.
  const { createXTools } = await import('./tools.js');
  return {
    tool: createXTools(client, options),
  };
};

/**
 * Hybrid module default:
 * - OpenCode 1.x (>=1.19) reads `{ id, server }` and runs the legacy plugin.
 * - OpenCode 2.x reads `{ id, setup }` (extra `server` is stripped) and runs the
 *   `Plugin.define`-compatible setup that registers namespaced tools.
 */
const pluginModule = {
  id: 'x.opencode',
  server: XPlugin,
  setup: setupX,
};

export default pluginModule;
