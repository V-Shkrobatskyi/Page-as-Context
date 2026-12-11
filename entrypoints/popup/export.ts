// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { browser } from 'wxt/browser';
import { CAPTURE_ACTIVE_TAB_MESSAGE, isCaptureActiveTabResponse, type CaptureActiveTabRequest } from '@/src/capture-message';
import type { CaptureWarningCode } from '@/src/capture-warnings';
import { wrapClipboardContext } from '@/src/clipboard-context';
import type { PreparedExport, SupportedExportFormat } from '@/src/core';
import { technicalEvent } from '@/src/diagnostics/client';
import { openFirefoxSave } from '@/src/firefox-save';
import { PolicyError } from '@/src/policy/model';
import { checkPolicy, policyMessage, type PolicyContext } from '@/src/policy/runtime';
import { openPreview } from '@/src/preview-session';
import { saveContextFile } from '@/src/save-context';

export type ExportAction = 'copy' | 'save' | 'preview';

export const SAVE_UNAVAILABLE_MESSAGE = 'Saving files is unavailable in this browser. Use Copy context.';
export const UNSUPPORTED_PAGE_MESSAGE = 'This browser page cannot be captured. Open a regular web page and try again.';

const ERROR_MESSAGES: Record<string, string> = {
  'unsupported-page': UNSUPPORTED_PAGE_MESSAGE,
  'permission-denied': 'The browser denied access to this page.',
  'debugger-busy': 'Chrome debugging is already in use for this tab. Close DevTools and try again.',
  'invalid-tree': 'The browser returned an invalid semantic tree. Try again.',
  'capture-failed': 'Unable to capture this page’s semantic structure. Try again.',
  'capture-unavailable': 'Page capture is not available in this build yet.',
  'capture-limit': 'This page exceeds the capture limits. Try a smaller page.',
  'capture-timeout': 'Page capture took too long. Try again.',
  'page-changed': 'The page changed during capture. Wait for it to finish loading and try again.',
  'copy-failed': 'Unable to copy the page context. Check browser clipboard access and try again.',
  'preview-failed': 'Unable to open the preview. Keep the popup open until the editor is ready and try again.',
  'redaction-settings': 'Unable to load redaction filters. Open Filters to reload or restore them.',
  'save-failed': 'Unable to save the page context. Try again.',
};

type PopupExportOutcome =
  | { kind: 'notice'; message: string }
  | { kind: 'preview' }
  | ({ kind: 'exported'; format: SupportedExportFormat; warnings: CaptureWarningCode[] }
    & Pick<PreparedExport, 'characterCount' | 'approximateTokenCount' | 'reductionRatio' | 'redactionCount'>);

const notice = (message: string): PopupExportOutcome => ({ kind: 'notice', message });

/** Requests capture, checks the policy again, and sends the result to the selected destination. */
export async function runPopupExport(
  action: ExportAction,
  firefox: boolean,
  readContext: () => Omit<PolicyContext, 'operationId'>,
): Promise<PopupExportOutcome> {
  let destinationStarted = false;
  try {
    // Request from the click handler before awaiting capture, preserving the user gesture.
    if (action === 'save' && firefox) {
      const granted = await browser.permissions.request({ permissions: ['downloads'] });
      if (!granted) {
        technicalEvent({ code: 'download-complete', result: 'error', reason: 'permission-denied' });
        return notice('Download permission was not granted. Use Copy or try Save again.');
      }
      if (typeof browser.downloads?.download !== 'function') return notice(SAVE_UNAVAILABLE_MESSAGE);
    }
    const { format, compression, redactSensitiveData, policyRevision } = readContext();
    const request: CaptureActiveTabRequest = { type: CAPTURE_ACTIVE_TAB_MESSAGE, compression, format, redactSensitiveData };
    const context = { ...request, policyRevision, operationId: undefined as string | undefined } satisfies PolicyContext;
    await checkPolicy(action, context);
    const response = await browser.runtime.sendMessage(request);
    if (!isCaptureActiveTabResponse(response)) return notice(ERROR_MESSAGES['capture-failed']!);
    if (!response.ok) {
      return notice(response.error.code === 'policy-blocked'
        ? response.error.message : ERROR_MESSAGES[response.error.code] ?? ERROR_MESSAGES['capture-failed']!);
    }
    context.policyRevision = response.policyRevision;
    context.operationId = response.operationId;
    await checkPolicy(action, context);

    const result = response.export;
    const content = result.serialized.content;
    const warnings = response.warnings ?? [];
    const { redactionCount, reductionRatio } = result;
    destinationStarted = true;
    if (action === 'preview') {
      await openPreview({
        operationId: response.operationId, policyRevision: response.policyRevision,
        content, compression, format, redactSensitiveData, redactionCount, reductionRatio, warnings,
      });
      return { kind: 'preview' };
    }
    let { characterCount, approximateTokenCount } = result;
    if (action === 'copy') {
      const clipboardContent = wrapClipboardContext(content, compression);
      await navigator.clipboard.writeText(clipboardContent);
      technicalEvent({ code: 'clipboard-complete', result: 'success', operation: response.operationId });
      characterCount = clipboardContent.length;
      approximateTokenCount = Math.ceil(characterCount / 4);
    } else if (firefox) await openFirefoxSave(content, format, context);
    else await saveContextFile(content, format, undefined, context);
    return { kind: 'exported', format, warnings, characterCount, approximateTokenCount, redactionCount, reductionRatio };
  } catch (error) {
    const policyBlocked = error instanceof PolicyError;
    if (destinationStarted) technicalEvent({
      code: action === 'copy' ? 'clipboard-complete' : action === 'preview' ? 'preview-transfer' : 'download-complete',
      result: 'error', reason: policyBlocked ? 'policy-blocked' : 'failed',
    });
    return notice(policyBlocked ? policyMessage(error) : ERROR_MESSAGES[destinationStarted ? `${action}-failed` : 'capture-failed']!);
  }
}
