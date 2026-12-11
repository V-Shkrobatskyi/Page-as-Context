// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

export type FrameVisibility = 'visible' | 'hidden' | 'technical' | 'unknown';

/** Self-contained so Chrome can serialize it for evaluation against the iframe owner. */
export function inspectFrameOwner(this: Element, mode: 'chrome' | 'firefox' = 'chrome'): FrameVisibility {
  const view = this.ownerDocument.defaultView;
  if (!this.isConnected || !view) return 'unknown';
  const rect = this.getBoundingClientRect();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return 'unknown';
  const firefox = mode === 'firefox';
  if (firefox && ![rect.left, rect.right, rect.top, rect.bottom].every(Number.isFinite)) return 'unknown';
  for (let ancestor: Element | null = this; ancestor; ) {
    const style = view.getComputedStyle(ancestor);
    // Firefox reads the DOM directly and also applies DOM hiding rules.
    if (firefox && (ancestor.hasAttribute('hidden') || ancestor.hasAttribute('inert') || ancestor.getAttribute('aria-hidden') === 'true' ||
        ancestor.localName === 'dialog' && !ancestor.hasAttribute('open') ||
        ancestor.localName === 'details' && !ancestor.hasAttribute('open') && !ancestor.querySelector('summary')?.contains(this))) return 'hidden';
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
        style.contentVisibility === 'hidden' || Number(firefox ? style.opacity || '1' : style.opacity) === 0) return 'hidden';
    if (ancestor !== this) {
      const clip = ancestor.getBoundingClientRect();
      const clipsX = ['hidden', 'clip'].includes(style.overflowX) || ['hidden', 'clip'].includes(style.overflow);
      const clipsY = ['hidden', 'clip'].includes(style.overflowY) || ['hidden', 'clip'].includes(style.overflow);
      if (clipsX && (clip.right <= rect.left || clip.left >= rect.right) ||
          clipsY && (clip.bottom <= rect.top || clip.top >= rect.bottom)) return 'hidden';
    }
    // Continue through shadow hosts as well as ordinary DOM parents.
    const root = ancestor.getRootNode();
    ancestor = ancestor.parentElement ?? (root instanceof view.ShadowRoot ? root.host : null);
  }
  if (rect.width <= 0 || rect.height <= 0) return 'hidden';
  if (rect.width <= 1 && rect.height <= 1 || this.clientWidth === 1 && this.clientHeight === 1) return 'technical';
  // A frame below the viewport is still part of the user's scrollable document.
  return 'visible';
}
