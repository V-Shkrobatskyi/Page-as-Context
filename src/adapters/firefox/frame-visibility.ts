// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { inspectFrameOwner, type FrameVisibility } from '../frame-owner-visibility';

export type { FrameVisibility } from '../frame-owner-visibility';

/** Inspect the owner and its ancestors before reading an embedded document. */
export function frameVisibility(element: Element): FrameVisibility {
  return inspectFrameOwner.call(element, 'firefox');
}
