// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
const counters = { native: 0, custom: 0, open: 0, close: 0, next: 0, back: 0, async: 0, step: 1 };
const dialog = document.querySelector('dialog');
const output = document.getElementById('counters');
const message = document.getElementById('error');
if (!dialog || !output || !message) throw new Error('Targeted fixture is missing its dialog, counters, or observation message');
const render = () => { output.textContent = JSON.stringify(counters); };

/**
 * @param {string | null} value
 * @returns {value is Exclude<keyof typeof counters, 'step'>}
 */
function isEffect(value) {
  return value !== null && value !== 'step' && Object.hasOwn(counters, value);
}

for (const element of document.querySelectorAll('[data-effect]')) {
  const effect = element.getAttribute('data-effect');
  if (!isEffect(effect)) throw new Error(`Unknown targeted fixture effect: ${effect}`);
  element.addEventListener('click', () => {
    counters[effect]++;
    if (effect === 'open') dialog.showModal();
    if (effect === 'close') dialog.close();
    if (effect === 'next') counters.step++;
    if (effect === 'back') counters.step--;
    if (effect === 'async') setTimeout(() => { message.textContent = 'Async observation completed.'; render(); }, 100);
    render();
  });
}
render();
