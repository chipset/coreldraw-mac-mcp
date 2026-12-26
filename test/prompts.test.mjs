import test from 'node:test';
import assert from 'node:assert/strict';
import { prompts, getPrompt } from '../src/prompts.mjs';
import { tools } from '../src/tools.mjs';

test('every tool a prompt names exists', () => {
  const names = new Set(tools.map(tool => tool.name));
  for (const prompt of prompts) {
    const args = Object.fromEntries(prompt.arguments.map(item => [item.name, 'value']));
    // personalize_from_list takes records or csv_path, not both; check each form.
    const variants = prompt.name === 'personalize_from_list'
      ? [{ ...args, csv_path: undefined }, { ...args, records: undefined }].map(v => JSON.parse(JSON.stringify(v))) : [args];
    for (const variant of variants) {
      const text = getPrompt(prompt.name, variant).messages[0].content.text;
      for (const name of text.match(/coreldraw_[a-z_]+/g)) assert.ok(names.has(name), `${prompt.name} names missing tool ${name}`);
    }
  }
});

test('prompt arguments are checked', () => {
  assert.throws(() => getPrompt('build_gang_sheet', { document: 'd', sheet_width_mm: '1' }), /sheet_height_mm/);
  assert.throws(() => getPrompt('build_gang_sheet', { document: 'd', sheet_width_mm: '1', sheet_height_mm: '1', extra: 'x' }), /Unknown prompt argument/);
  assert.throws(() => getPrompt('build_gang_sheet', { document: 'd', sheet_width_mm: 1, sheet_height_mm: '1' }), /must be a string/);
});
