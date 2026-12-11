// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
const counts = { input: 0, textarea: 0, choice: 0, checkbox: 0, clicks: 0 };

/** @param {string} id */
function field(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Desktop fixture is missing #${id}`);
  return element;
}

const input = field('input');
const textarea = field('textarea');
const choice = field('choice');
const checkbox = field('checkbox');
if (!(input instanceof HTMLInputElement && textarea instanceof HTMLTextAreaElement && choice instanceof HTMLSelectElement &&
    checkbox instanceof HTMLInputElement && checkbox.type === 'checkbox')) {
  throw new Error('Desktop fixture controls have unexpected types');
}
const clicks = field('clicks');
const state = field('state');

const render = () => {
  clicks.textContent = String(counts.clicks);
  state.textContent = JSON.stringify({ input: input.value, textarea: textarea.value,
    choice: choice.value, checked: checkbox.checked, events: counts }, null, 2);
};

const controls = /** @type {const} */ ([
  ['input', input, 'input'],
  ['textarea', textarea, 'input'],
  ['choice', choice, 'change'],
  ['checkbox', checkbox, 'change'],
]);
for (const [name, element, event] of controls) {
  element.addEventListener(event, () => { counts[name]++; render(); });
}
field('increment').addEventListener('click', () => { counts.clicks++; render(); });
render();
