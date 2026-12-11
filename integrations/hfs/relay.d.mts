import type { EventEmitter } from 'node:events';

export interface RelayConfig { endpoint: string; providerSecret: string }

export interface RelayContext {
  path: string;
  host: string;
  method: string;
  querystring: string;
  req: AsyncIterable<Buffer> & { destroy(): void };
  res: Pick<EventEmitter, 'once' | 'off'> & { destroyed?: boolean };
  status: number;
  body?: unknown;
  get(key: string): string;
  set(key: string, value: string): void;
  stop(): void;
}

export function createRelay(config: RelayConfig, cryptoApi?: Crypto): { middleware(ctx: RelayContext): Promise<void>; unload(): void };
