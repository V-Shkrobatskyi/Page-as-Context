// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import { browser } from 'wxt/browser';
import { formats, levels, PolicyError, redactionMode, type EnterprisePolicy, type ExportPreferences } from './policy/model';
import { readPolicy } from './policy/runtime';

export const POPUP_SETTINGS_KEY = 'popup-settings';

export function readPopupPreferences(value: unknown): Partial<ExportPreferences> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return value as Partial<ExportPreferences>;
}

export function editableExportPreferences(policy: EnterprisePolicy) {
  return {
    compression: !policy.ForcedCompression && levels(policy).length > 1,
    format: !policy.ForcedExportFormat && formats(policy).length > 1,
    redactSensitiveData: redactionMode(policy) === 'user-controlled',
  };
}

/** Merge editable fields into the latest stored settings after rechecking organization policy. */
export async function savePopupPreferences(preferences: ExportPreferences): Promise<Partial<ExportPreferences>> {
  const { policy } = await readPolicy();
  if (policy.UserPreferencesSaveAllowed === false) throw new PolicyError('Saving preferences is disabled by your administrator.');
  const stored = await browser.storage.local.get(POPUP_SETTINGS_KEY);
  const saved = { ...readPopupPreferences(stored[POPUP_SETTINGS_KEY]) };
  const editable = editableExportPreferences(policy);
  if (editable.compression) saved.compression = preferences.compression;
  if (editable.format) saved.format = preferences.format;
  if (editable.redactSensitiveData) saved.redactSensitiveData = preferences.redactSensitiveData;
  await browser.storage.local.set({ [POPUP_SETTINGS_KEY]: saved });
  return saved;
}
