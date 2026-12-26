import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { buildObjectLabelOperation, objectLabelTools, runObjectLabelOperation } from '../src/object-labels.mjs';

const collection = members => ({ Count: members.length, Item(index) { return members[index - 1]; } });
const shape = (id, x = 0, extra = {}) => ({ StaticID: id, Type: 1, LeftX: x, BottomY: 0, SizeWidth: 5, SizeHeight: 5,
  Layer: { Name: 'Artwork' }, Name: '', RotationAngle: 0, ...extra });
const text = (id, x = 0, value = 'Name') => shape(id, x, { Type: 6, Text: { Story: { Text: value } } });
const group = (id, children, x = 0) => shape(id, x, { Type: 7, Shapes: collection(children) });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'corel-labels-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cdr = join(directory, 'art.cdr');
  const manifestPath = join(directory, 'art.labels.json');
  await writeFile(cdr, Buffer.from('RIFF\0\0\0\0CDR2 mock document'));
  const doc = { FullFileName: cdr, Name: 'art.cdr', Unit: 3, Dirty: false,
    Activate() { assert.fail('read-only label scan must not activate a document'); } };
  const host = { Documents: collection([doc]), ActiveDocument: doc };
  const bridge = { calls: 0, run(code) {
    this.calls++;
    const result = vm.runInNewContext('(function(){' + code + '\n})()', { host });
    return JSON.parse(JSON.stringify(result));
  } };
  const args = { document: 'path:' + cdr, manifestPath };
  const setup = (pages, active = 1) => {
    const members = pages.map((items, i) => ({ Index: i + 1, Name: 'Page ' + (i + 1), Shapes: collection(items) }));
    doc.Pages = collection(members);
    doc.ActivePage = members[active - 1];
  };
  const save = (params) => runObjectLabelOperation(bridge, { ...args, ...params, mode: 'save' });
  const resolve = (params) => runObjectLabelOperation(bridge, { ...args, ...params, mode: 'resolve' });
  return { directory, cdr, manifestPath, doc, bridge, setup, save, resolve };
}

test('label builders have explicit document/path targets and leave unrelated operations alone', () => {
  assert.deepEqual(objectLabelTools.map(tool => tool.name), ['coreldraw_save_object_labels', 'coreldraw_resolve_object_labels']);
  assert.equal(buildObjectLabelOperation('coreldraw_list_objects', {}), null);
  assert.deepEqual(buildObjectLabelOperation('coreldraw_resolve_object_labels', { document: 'path:/art.cdr' }),
    { objectLabels: { mode: 'resolve', document: 'path:/art.cdr' } });
});

test('unchanged saved CDR resolves fresh IDs for grouped labels after reopening on a different active page', async t => {
  const f = await fixture(t);
  f.setup([[shape(1)], [group(20, [text(21), shape(22, 12)])]]);
  const saved = await f.save({ pageIndex: 2, groupId: 20, labels: [{ name: 'Title', shapeId: 21 }, { name: 'Box', shapeId: 22 }] });
  assert.equal(saved.pageIndex, 2);
  assert.equal(saved.groupId, 20);
  assert.deepEqual(saved.textFields, [{ name: 'Title', shapeId: 21 }]);
  const raw = await readFile(f.manifestPath, 'utf8');
  assert.equal(raw.includes('shapeId'), false);
  assert.equal(raw.includes('"Title"'), true);
  f.setup([[shape(100)], [group(120, [text(121), shape(122, 12)])]]);
  const reopened = await f.resolve();
  assert.equal(f.doc.ActivePage.Index, 1);
  assert.equal(reopened.groupId, 120);
  assert.deepEqual(reopened.namedShapes, [{ name: 'Title', shapeId: 121 }, { name: 'Box', shapeId: 122 }]);
  assert.deepEqual(reopened.textFields, [{ name: 'Title', shapeId: 121 }]);
});

test('unchanged CDR resolves labels after a reopen changes display units from mm to inches', async t => {
  const f = await fixture(t);
  const label = { LeftX: 55, BottomY: 25.25, SizeWidth: 13.2121, SizeHeight: 5.1111 };
  const shapeIn = (id, units) => shape(id, 0, Object.fromEntries(Object.entries(label).map(([key, value]) => [key, value / units])));
  f.setup([[shapeIn(1, 1)]]);
  await f.save({ labels: [{ name: 'Patch', shapeId: 1 }] });
  const manifest = JSON.parse(await readFile(f.manifestPath, 'utf8'));

  f.doc.Unit = 1;
  const reopened = shapeIn(31, 25.4);
  f.setup([[reopened]]);
  assert.deepEqual((await f.resolve()).namedShapes, [{ name: 'Patch', shapeId: 31 }]);
  assert.equal(manifest.version, 2);
  assert.deepEqual(manifest.page, { index: 1, name: 'Page 1' });
  assert.equal(f.doc.Unit, 1);
  f.doc.ActivePage.Name = 'Renamed';
  await assert.rejects(f.resolve(), /page metadata changed/);
  f.doc.ActivePage.Name = 'Page 1';
  reopened.LeftX += 0.0001 / 25.4;
  await assert.rejects(f.resolve(), /address no longer matches/);
  f.doc.Unit = 999;
  await assert.rejects(f.resolve(), /unsupported.*unit/i);
});

test('version 1 resolves unchanged same-unit manifests and refuses a different unit', async t => {
  const f = await fixture(t);
  const contents = await readFile(f.cdr);
  const descriptor = [1, 2, 0, 5, 5, 'Artwork', '', 0];
  const fingerprint = createHash('sha256').update(JSON.stringify([descriptor, []])).digest('hex');
  const write = {
    format: 'coreldraw-object-labels', version: 1, document: 'path:' + f.cdr,
    sha256: createHash('sha256').update(contents).digest('hex'),
    page: { index: 1, name: 'Page 1', unit: 3 }, group: null,
    labels: [{ name: 'Legacy', address: { path: [1], fingerprint } }],
  };
  await writeFile(f.manifestPath, JSON.stringify(write));
  f.setup([[shape(22, 2)]]);
  assert.deepEqual((await f.resolve()).namedShapes, [{ name: 'Legacy', shapeId: 22 }]);
  f.doc.Unit = 1;
  await assert.rejects(f.resolve(), /page metadata changed/);
});

test('capture refuses ambiguously identical objects, duplicate labels, and labels outside the group', async t => {
  const f = await fixture(t);
  f.setup([[group(10, [shape(11), shape(12)]), shape(20, 10)]]);
  await assert.rejects(f.save({ labels: [{ name: 'One', shapeId: 11 }] }), /ambiguous structural match/);
  await assert.rejects(f.save({ labels: [{ name: 'Box', shapeId: 20 }, { name: 'Box', shapeId: 11 }] }), /unique/);
  await assert.rejects(f.save({ groupId: 10, labels: [{ name: 'One', shapeId: 20 }] }), /outside the source group/);
  await assert.rejects(f.save({ labels: [{ name: 'One', shapeId: 90 }] }), /not found/);
  await assert.rejects(readFile(f.manifestPath), { code: 'ENOENT' });
});

test('capture refuses dirty drawings and cannot replace an existing manifest', async t => {
  const f = await fixture(t);
  f.setup([[shape(1)]]);
  const labels = [{ name: 'Box', shapeId: 1 }];
  f.doc.Dirty = true;
  await assert.rejects(f.save({ labels }), /clean document state/);
  f.doc.Dirty = false;
  await f.save({ labels });
  const original = await readFile(f.manifestPath);
  await assert.rejects(f.save({ labels }), /already exists/);
  assert.deepEqual(await readFile(f.manifestPath), original);
});

test('resolver rejects changes to the saved CDR, native snapshot drift, and copied CDR paths', async t => {
  const f = await fixture(t);
  f.setup([[text(1)]]);
  await f.save({ labels: [{ name: 'Title', shapeId: 1 }] });
  const copied = join(f.directory, 'copy.cdr');
  await copyFile(f.cdr, copied);
  await assert.rejects(f.resolve({ document: 'path:' + copied }), /exact requested CDR/);
  f.setup([[text(2, 0, 'Changed text')]]);
  await assert.rejects(f.resolve(), /address no longer matches/);
  await writeFile(f.cdr, 'RIFF\0\0\0\0CDR2 different saved artwork');
  const calls = f.bridge.calls;
  await assert.rejects(f.resolve(), /saved CDR changed since labeling/);
  assert.equal(f.bridge.calls, calls);
});

test('label files refuse symlink entry points and fail if the CDR changes during scanning', async t => {
  const f = await fixture(t);
  f.setup([[shape(1)]]);
  const symlinkCdr = join(f.directory, 'link.cdr');
  await symlink(f.cdr, symlinkCdr);
  const labels = [{ name: 'Box', shapeId: 1 }];
  await assert.rejects(f.save({ labels, document: 'path:' + symlinkCdr }), { code: 'ELOOP' });
  const run = f.bridge.run;
  f.bridge.run = async function(code) {
    const result = run.call(this, code);
    await writeFile(f.cdr, 'RIFF\0\0\0\0CDR2 changed while scanning');
    return result;
  };
  await assert.rejects(f.save({ labels }), /changed during label verification/);
  await assert.rejects(readFile(f.manifestPath), { code: 'ENOENT' });
});
