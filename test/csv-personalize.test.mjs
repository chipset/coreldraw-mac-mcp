import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { csvRecords, detectDelimiter, parseCsv } from '../src/csv-personalize.mjs';
import { buildOperation } from '../src/tools.mjs';
import { getPrompt } from '../src/prompts.mjs';

const dir = mkdtempSync(join(tmpdir(), 'coreldraw-csv-'));

test('CSV parsing handles quotes, doubled quotes, line breaks, BOM and blank rows', () => {
  const { rows } = parseCsv('\uFEFFName,Note\r\n"Smith, Jo","Said ""hi""\nthen left"\r\n\r\nAnn,\n');
  assert.deepEqual(rows.map(r => r.cells), [['Name', 'Note'], ['Smith, Jo', 'Said "hi"\nthen left'], ['Ann', '']]);
  assert.deepEqual(rows.map(r => r.line), [1, 2, 5]);
  assert.throws(() => parseCsv('a,b\n"open,1\n'), /unclosed quote starting on line 2/);
  assert.equal(detectDelimiter('a;b;"c,d"\n1;2;3'), ';');
  assert.equal(detectDelimiter('a\tb\n1\t2'), '\t');
  assert.equal(detectDelimiter('single'), ',');
});

test('CSV rows become personalize records by matching or mapped columns', () => {
  const text = 'First name;Team;Number\nAva;Hawks;7\nBo;Owls;12\n';
  let csv = csvRecords(text, { columns: { Name: 'First name', No: 'Number' }, nameColumn: 'First name' });
  assert.deepEqual(csv.records[1], { replacements: [{ name: 'Name', text: 'Bo' }, { name: 'No', text: '12' }], name: 'Bo' });
  assert.deepEqual(csv.mapping, { Name: 'First name', No: 'Number' });
  assert.equal(csv.delimiter, ';');
  csv = csvRecords(text, { fields: [{ name: 'Team', shapeId: 4 }, { name: 'Other', shapeId: 5 }] });
  assert.deepEqual(csv.records[0].replacements, [{ name: 'Team', text: 'Hawks' }]);
  assert.throws(() => csvRecords(text, { columns: { Name: 'Surname' } }), /no column named Surname/);
  assert.throws(() => csvRecords(text, { fields: [{ name: 'X', shapeId: 1 }] }), /No CSV column matches/);
  assert.throws(() => csvRecords(text, { columns: { X: 'Team' }, fields: [{ name: 'Team', shapeId: 1 }] }), /Not in fields: X/);
  assert.throws(() => csvRecords('A,B\n1,2,3\n'), /line 2 has 3 values/);
  assert.throws(() => csvRecords('A,A\n1,2\n'), /two columns named A/);
  assert.throws(() => csvRecords('A\n'), /header row and at least one data row/);
});

test('long CSV files are used 100 rows at a time', () => {
  const text = 'Name\n' + Array.from({ length: 250 }, (_, i) => `P${i + 1}`).join('\n');
  let csv = csvRecords(text);
  assert.equal(csv.records.length, 100);
  assert.deepEqual([csv.rows, csv.nextStartRow, csv.dataRows], [[1, 100], 101, 250]);
  csv = csvRecords(text, { startRow: 201 });
  assert.deepEqual([csv.records.length, csv.records[0].replacements[0].text, csv.nextStartRow], [50, 'P201', null]);
  assert.throws(() => csvRecords(text, { startRow: 251 }), /past the last data row/);
});

test('personalize from CSV builds a personalize batch and reports the CSV rows', async () => {
  const path = join(dir, 'names.csv');
  writeFileSync(path, 'Name\nAva\nBo\n');
  const operation = await buildOperation('coreldraw_personalize_from_csv', { document: 'name:Art', path, sourceId: 9, offsetX: 0, offsetY: -30 });
  assert.match(operation.code, /"records":\[\{"replacements":\[\{"name":"Name","text":"Ava"\}\]\}/);
  assert.equal(operation.mutates, true);
  const result = await operation.finish({ copies: 2 });
  assert.deepEqual([result.copies, result.csv.delimiter, result.csv.nextStartRow], [2, 'comma', null]);
  const link = join(dir, 'link.csv');
  symlinkSync(path, link);
  await assert.rejects(buildOperation('coreldraw_personalize_from_csv', { document: 'name:Art', path: link, sourceId: 9, offsetX: 0, offsetY: 0 }), /symbolic links/);
  await assert.rejects(buildOperation('coreldraw_personalize_from_csv', { document: 'name:Art', path: join(dir, 'x.xlsx'), sourceId: 9, offsetX: 0, offsetY: 0 }), /\.csv/);
});

test('the personalize prompt accepts a CSV path instead of records', () => {
  const text = getPrompt('personalize_from_list', { document: 'name:Art', csv_path: '/tmp/names.csv' }).messages[0].content.text;
  assert.match(text, /coreldraw_personalize_from_csv with path \/tmp\/names.csv/);
  assert.match(getPrompt('personalize_from_list', { document: 'name:Art', records: 'Ava' }).messages[0].content.text, /coreldraw_personalize_batch/);
  assert.throws(() => getPrompt('personalize_from_list', { document: 'name:Art' }), /records or csv_path/);
});
