import assert from 'node:assert/strict';
import { appendFile, link, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { CorelBridge } from '../src/bridge.mjs';
import { buildDocumentLifecycleOperation, documentLifecycleTools } from '../src/document-lifecycle.mjs';

const cdrHeader = Buffer.from('52494646080000004344523944415441', 'hex');

async function drawingFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'corel-lifecycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const canonicalDirectory = await realpath(dir);
  const path = join(canonicalDirectory, 'Sketch.cdr');
  await writeFile(path, cdrHeader);
  return { dir: canonicalDirectory, path, id: 'path:' + path };
}

function nativeFixture() {
  const events = [];
  const documents = [];
  const host = {
    ActiveDocument: null,
    Documents: { get Count() { return documents.length; }, Item(index) { return documents[index - 1]; } },
    OpenDocument(path) {
      events.push(['open', path]);
      return add(basename(path), { path, dirty: false });
    },
  };
  function add(name, { path = '', dirty = false } = {}) {
    const doc = {
      Name: name, FileName: path ? basename(path) : '', FullFileName: path, Unit: 3, Dirty: dirty,
      Pages: { Count: 1 }, ActivePage: { Name: 'Page 1', SizeWidth: 10, SizeHeight: 10, Shapes: { Count: 0 } },
      Selection() { return { Shapes: { Count: 0 } }; },
      Activate() { host.ActiveDocument = this; events.push(['activate', name]); },
      Close() {
        events.push(['close', name]);
        documents.splice(documents.indexOf(this), 1);
        if (host.ActiveDocument === this) host.ActiveDocument = documents.at(-1) || null;
      },
      Save() { this.Dirty = false; events.push(['save', name]); },
      Undo(levels) { this.ActivePage.Shapes.Count -= levels; events.push(['undo', name, levels]); },
      Redo(levels) { this.ActivePage.Shapes.Count += levels; events.push(['redo', name, levels]); },
      BeginCommandGroup() { throw new Error('Document lifecycle must not open a command group'); },
    };
    documents.push(doc);
    host.ActiveDocument = doc;
    return doc;
  }
  return { host, events, add };
}

const run = (operation, host) => vm.runInNewContext(`(function(){${operation.code}\n})()`, { host });

test('lifecycle tool schemas require exact targets and expose no discard switch', () => {
  assert.equal(documentLifecycleTools.length, 6);
  for (const tool of documentLifecycleTools) {
    const required = tool.name === 'coreldraw_open_document' ? 'path' : 'document';
    assert.deepEqual(tool.inputSchema.required, [required]);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

test('opens an exact CDR once, then activates the same existing drawing', async t => {
  const { path, id } = await drawingFile(t);
  const setup = nativeFixture();
  setup.add('Other');
  const operation = await buildDocumentLifecycleOperation('coreldraw_open_document', { path });
  const first = run(operation, setup.host);
  assert.equal(first.opened, true);
  assert.equal(first.document.id, id);
  setup.add('Different');
  const second = run(operation, setup.host);
  assert.equal(second.opened, false);
  assert.equal(second.alreadyOpen, true);
  assert.equal(second.document.id, id);
  assert.equal(setup.events.filter(([event]) => event === 'open').length, 1);
  assert.equal(setup.host.ActiveDocument.FullFileName, path);
});

test('open refuses invalid local sources and native identity mismatches', async t => {
  const { dir, path } = await drawingFile(t);
  const name = 'coreldraw_open_document';
  await assert.rejects(buildDocumentLifecycleOperation(name, { path: 'Sketch.cdr' }), /absolute local/);
  await assert.rejects(buildDocumentLifecycleOperation(name, { path: `${path}.svg` }), /absolute local/);
  const alias = join(dir, 'alias.cdr');
  await symlink(path, alias);
  await assert.rejects(buildDocumentLifecycleOperation(name, { path: alias }), /regular CDR/);
  const setup = nativeFixture();
  setup.host.OpenDocument = () => setup.add('Wrong', { path: '/different.cdr' });
  const operation = await buildDocumentLifecycleOperation(name, { path });
  assert.throws(() => run(operation, setup.host), /Open not verified/);
});

test('activation pins the exact drawing, rejecting ambiguous and failed activation', async () => {
  const setup = nativeFixture();
  const first = setup.add('First');
  setup.add('Second');
  const operation = await buildDocumentLifecycleOperation('coreldraw_activate_document', { document: 'name:First' });
  assert.equal(run(operation, setup.host).document.id, 'name:First');
  setup.add('Third');
  first.Activate = () => {};
  assert.throws(() => run(operation, setup.host), /activation mismatch/);
  setup.add('First');
  assert.throws(() => run(operation, setup.host), /selector is ambiguous/);
});

test('close refuses dirty and unreadable targets and confirms the clean target is gone', async () => {
  const setup = nativeFixture();
  const dirty = setup.add('Sketch', { dirty: true });
  const other = setup.add('Other');
  const operation = await buildDocumentLifecycleOperation('coreldraw_close_document', { document: 'name:Sketch' });
  assert.throws(() => run(operation, setup.host), /unsaved changes/);
  dirty.Dirty = undefined;
  assert.throws(() => run(operation, setup.host), /modified state/);
  dirty.Dirty = false;
  const realClose = dirty.Close;
  dirty.Close = () => {};
  assert.throws(() => run(operation, setup.host), /Close not verified/);
  dirty.Close = realClose;
  assert.equal(run(operation, setup.host).closed, true);
  assert.equal(setup.host.ActiveDocument, other);
  assert.deepEqual(setup.events, [['close', 'Sketch']]);
});

test('history calls operate on the selected drawing outside an Undo group', async () => {
  const setup = nativeFixture();
  const sketch = setup.add('Sketch');
  sketch.ActivePage.Shapes.Count = 3;
  setup.add('Other').ActivePage.Shapes.Count = 9;
  const target = { document: 'name:Sketch' };
  const undo = await buildDocumentLifecycleOperation('coreldraw_undo', target);
  const redo = await buildDocumentLifecycleOperation('coreldraw_redo', target);
  const previous = run(undo, setup.host);
  assert.equal(previous.before.activePage.shapeCount, 3);
  assert.equal(previous.document.activePage.shapeCount, 2);
  assert.equal(run(redo, setup.host).document.activePage.shapeCount, 3);
  assert.deepEqual(setup.events, [['activate', 'Sketch'], ['undo', 'Sketch', 1], ['activate', 'Sketch'], ['redo', 'Sketch', 1]]);
});

test('in-place Save requires the disk-backed target, checks dirty state, and skips clean drawings', async t => {
  const { id, path } = await drawingFile(t);
  const setup = nativeFixture();
  const sketch = setup.add('Sketch.cdr', { path, dirty: true });
  setup.add('Other');
  const operation = await buildDocumentLifecycleOperation('coreldraw_save_document', { document: id });
  assert.equal(operation.saveInPlace, true);
  assert.equal(operation.savePath, path);
  assert.equal(operation.expectedDocument, id);
  const onSave = sketch.Save;
  sketch.Save = () => {};
  assert.throws(() => run(operation, setup.host), /still has unsaved changes/);
  sketch.Save = onSave;
  const saved = run(operation, setup.host);
  assert.equal(saved.saved, true);
  assert.equal(saved.document.id, id);
  assert.equal(saved.dirtyAfter, false);
  const clean = run(operation, setup.host);
  assert.equal(clean.saved, false);
  assert.equal(clean.alreadySaved, true);
  assert.equal(setup.events.filter(([action]) => action === 'save').length, 1);
  await assert.rejects(buildDocumentLifecycleOperation('coreldraw_save_document', { document: 'name:Other' }), /save_as/);
});

test('bridge verifies dirty-to-clean plus a disk write and accepts a verified clean no-op', async t => {
  const { dir, id, path } = await drawingFile(t);
  const setup = nativeFixture();
  setup.add('Sketch.cdr', { path, dirty: true });
  const operation = await buildDocumentLifecycleOperation('coreldraw_save_document', { document: id });
  const bridge = new CorelBridge({ tempRoot: dir });
  bridge.invoke = async () => {
    const result = run(operation, setup.host);
    if (result.saved) await appendFile(path, 'new drawing content');
    return { result };
  };
  const first = await bridge.run(operation.code, operation);
  assert.equal(first.saved, true);
  assert.equal(first.savedBytes, cdrHeader.length + 'new drawing content'.length);
  assert.equal(first.fileFormat, 'riff-cdr');
  const clean = await bridge.run(operation.code, operation);
  assert.equal(clean.alreadySaved, true);
  assert.equal(clean.savedBytes, first.savedBytes);
});

test('bridge rejects unproven save results, invalid headers and aliased targets', async t => {
  const { dir, id, path } = await drawingFile(t);
  const setup = nativeFixture();
  const sketch = setup.add('Sketch.cdr', { path, dirty: true });
  const operation = await buildDocumentLifecycleOperation('coreldraw_save_document', { document: id });
  const bridge = new CorelBridge({ tempRoot: dir });
  let dispatches = 0;
  bridge.invoke = async () => {
    dispatches++;
    return { result: run(operation, setup.host) };
  };
  await assert.rejects(bridge.run(operation.code, operation), /disk change/);
  const alias = join(dir, 'Shared.cdr');
  await link(path, alias);
  await assert.rejects(bridge.run(operation.code, operation), /single filesystem link/);
  await rm(alias);
  await writeFile(path, 'not a Corel document');
  await assert.rejects(bridge.run(operation.code, operation), /recognized CorelDRAW document header/);
  assert.equal(dispatches, 1);
  assert.equal(await readFile(path, 'utf8'), 'not a Corel document');
  assert.equal(sketch.Dirty, false);
});
