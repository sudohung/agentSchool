import type { OpencodeVersion } from '../../config/config';
import type { OpenCodeCredentials, OpenCodeProtocol, OpenCodeProtocolDescriptor } from './protocol';
import { V2Protocol } from './v2/protocol';
import { V1Protocol } from './v1/protocol';

interface ProbeResult {
  status: number;
  body?: { version?: unknown };
}

export type ProtocolProbe = (
  path: string,
  headers: Record<string, string>,
) => Promise<ProbeResult>;

const DEFAULT_DESCRIPTORS: OpenCodeProtocolDescriptor[] = [
  { id: 'v2', major: 2, create: () => new V2Protocol() },
  { id: 'v1', major: 1, create: () => new V1Protocol() },
];

export interface ResolvedProtocol {
  protocol: OpenCodeProtocol;
  cache: boolean;
}

export class OpenCodeProtocolRegistry {
  private readonly descriptors: OpenCodeProtocolDescriptor[];

  constructor(descriptors: OpenCodeProtocolDescriptor[] = DEFAULT_DESCRIPTORS) {
    this.descriptors = [...descriptors];
  }

  async resolve(
    hint: OpencodeVersion,
    credentials: OpenCodeCredentials,
    probe: ProtocolProbe,
  ): Promise<ResolvedProtocol> {
    if (hint !== 'auto') {
      return { protocol: this.create(hint), cache: true };
    }
    const fallback = this.create('v1');
    let result: ProbeResult | undefined;
    try {
      result = await probe('/api/info', this.create('v2').authHeaders(credentials));
    } catch {
      return { protocol: fallback, cache: false };
    }
    if (!result || result.status === 404) {
      return { protocol: fallback, cache: true };
    }
    if (result.status === 400 || result.status === 401 || result.status === 403) {
      return { protocol: fallback, cache: false };
    }
    const version = typeof result.body?.version === 'string' ? result.body.version : '';
    const major = Number.parseInt(version.split('.')[0] ?? '', 10);
    const descriptor = this.descriptors.find((item) => item.major === major);
    return { protocol: descriptor ? descriptor.create() : fallback, cache: true };
  }

  register(descriptor: OpenCodeProtocolDescriptor): void {
    if (this.descriptors.some((item) => item.id === descriptor.id)) {
      throw new Error(`opencode protocol ${descriptor.id} is already registered`);
    }
    this.descriptors.push(descriptor);
  }

  private create(id: string): OpenCodeProtocol {
    const descriptor = this.descriptors.find((item) => item.id === id);
    if (!descriptor) {
      throw new Error(`opencode protocol ${id} is not registered`);
    }
    return descriptor.create();
  }
}
