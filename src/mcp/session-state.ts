// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import type { McpAction } from './policy';
import type { TransportKind } from './transport';

export const UNLIMITED_EXPIRY = 8640000000000000;

export interface Client { explicitTabAccess?: boolean; id: string; hash: string; addedAt?: number; name?: string; shared?: boolean; transport?: TransportKind; actions?: McpAction[] }
export interface Grant { transport?: TransportKind; lease?: string; id: string; clientId: string; clientHash: string; tabId: number; origin: string; expires: number; revision: string; write: boolean; sessionApproval: boolean; busy?: boolean }
export interface Share { clientIds?: string[]; ref: string; tabId: number; origin: string; url: string; expires: number; revision: string; write: boolean; idleMs: number; hardExpires: number; loading?: boolean }
export interface Source { tabId: number; url: string; expires: number }
export interface PairingRequest {
  id: string;
  hash: string;
  code: string;
  expires: number;
  name?: string;
  transport?: TransportKind;
}

export const clientKind = (client: Client): TransportKind => client.transport ?? 'native';
