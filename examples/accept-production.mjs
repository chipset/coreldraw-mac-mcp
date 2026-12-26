#!/usr/bin/env node
// Opt-in live acceptance against CorelDRAW. Every drawing mutation is scoped
// to a fresh synthetic fixture. Failed native calls are never replayed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';

const usage = `Usage: node examples/accept-production.mjs [--output-dir DIR]
       [--spot-palette ID --spot-name NAME]

Starts a fresh local MCP connection. Open CorelDRAW with an accessible Scripts
inspector first. The run creates synthetic drawings and a unique evidence
directory under DIR (default: artifacts/). No print or cutter is contacted.
The spot PDF check runs only when both palette arguments are supplied.
The fixtures remain open for inspection. An unconfirmed operation stops the run.`;

function connect() {
  const server = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [server], {
    env: { ...process.env, CORELDRAW_TIMEOUT_SECONDS: '45' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let sequence = 0;
  let disconnected;

  function fail(error) {
    if (disconnected) return;
    disconnected = error;
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  }

  lines.on('line', line => {
    let data;
    try { data = JSON.parse(line); }
    catch { fail(new Error('MCP returned malformed JSON')); return; }
    const waiter = pending.get(data.id);
    if (!waiter) return;
    pending.delete(data.id);
    clearTimeout(waiter.timer);
    if (data.error) waiter.reject(new Error(data.error.message));
    else waiter.resolve(data.result);
  });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('exit', (code, signal) => fail(new Error('MCP server exited: ' + (code ?? signal))));

  function request(method, params = {}) {
    if (disconnected) return Promise.reject(disconnected);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        fail(new Error('MCP response timed out; inspect the native drawing before retrying'));
      }, 75000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  return {
    request,
    initialized() {
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    close() { child.stdin.end(); lines.close(); },
  };
}

function near(actual, expected, description, tolerance = 0.01) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${description}: expected ${expected} ± ${tolerance}, got ${actual}`);
}

function decodePdfName(token) {
  const bytes = token.replace(/#([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

// This deliberately reads only the flat, single-page PDF the fixture creates.
// Unsupported object/stream layouts fail verification instead of relying on a
// matching swatch name in metadata or claiming general PDF/X conformance.
export async function verifySpotStroke(path, spotName) {
  const info = await lstat(path);
  assert.ok(info.isFile() && info.size <= 8 * 1024 * 1024, 'Expected a small regular fixture PDF');
  const pdf = (await readFile(path)).toString('latin1');
  assert.match(pdf, /^%PDF-/);
  const objects = new Map(Array.from(pdf.matchAll(/(?:^|[\r\n])(\d+)\s+0\s+obj\b([\s\S]*?)\bendobj\b/g),
    match => [match[1], match[2]]));
  const pages = Array.from(objects.values()).filter(body => /\/Type\s*\/Page\b/.test(body));
  assert.equal(pages.length, 1, 'Expected one directly inspectable fixture page');
  const page = pages[0];
  const contentsRef = page.match(/\/Contents\s+(\d+)\s+0\s+R\b/)?.[1];
  const resourcesRef = page.match(/\/Resources\s+(\d+)\s+0\s+R\b/)?.[1];
  const resources = resourcesRef ? objects.get(resourcesRef) : page;
  const colors = resources?.match(/\/ColorSpace\s*<<([\s\S]*?)>>/)?.[1];
  assert.ok(colors && contentsRef, 'Expected direct ColorSpace resources and an indirect page content stream');
  const alias = Array.from(colors.matchAll(/\/([^\s/<>\[\]()]+)\s+(\d+)\s+0\s+R\b/g)).find(([, , id]) => {
    const match = objects.get(id)?.match(/^\s*\[\s*\/Separation\s*\/([^\s/<>\[\]()]+)/);
    return match && decodePdfName(match[1]) === spotName;
  })?.[1];
  assert.ok(alias, `No named Separation for ${spotName} in the page color resources`);

  const object = objects.get(contentsRef);
  const opening = object?.match(/\bstream\r?\n/);
  const length = object?.slice(0, opening?.index).match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R)/)?.[1];
  assert.ok(opening && length, 'Expected a page content stream with direct length');
  const streamStart = opening.index + opening[0].length;
  const streamEnd = streamStart + Number(length);
  assert.match(object.slice(streamEnd), /^\r?\n?endstream\b/);
  const header = object.slice(0, opening.index);
  const bytes = Buffer.from(object.slice(streamStart, streamEnd), 'latin1');
  let content;
  if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(header)) {
    content = inflateSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }).toString('latin1');
  } else {
    assert.doesNotMatch(header, /\/Filter\b/, 'Unsupported PDF content-stream filter');
    content = bytes.toString('latin1');
  }
  const escapedAlias = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const beforeStroke = new RegExp('/' + escapedAlias + String.raw`\s+CS\s+((?:\d+(?:\.\d*)?|\.\d+))\s+SCN\b`);
  const paint = content.match(beforeStroke);
  assert.ok(paint, 'Expected the named spot color to be selected for a stroke');
  near(Number(paint[1]), 0.8, 'PDF spot stroke tint', 0.0001);
  const remaining = content.slice(paint.index + paint[0].length);
  assert.match(remaining.split(/\b(?:CS|SCN|RG|K|G|Q)\b/, 1)[0], /(?:^|\s)[sS](?:\s|$)/,
    'Expected an actual stroke painted before the selected spot ink changed');
  return { name: spotName, alias, tint: Number(paint[1]), stroke: true };
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, 'output-dir': { type: 'string' },
    'spot-palette': { type: 'string' }, 'spot-name': { type: 'string' },
  } });
  if (values.help) { console.log(usage); return; }
  const palette = values['spot-palette'], spotName = values['spot-name'];
  if (Boolean(palette) !== Boolean(spotName)) throw new Error('Supply both --spot-palette and --spot-name');
  const parent = values['output-dir'] ? resolve(values['output-dir']) : fileURLToPath(new URL('../artifacts/', import.meta.url));
  await mkdir(parent, { recursive: true });
  const output = await mkdtemp(join(await realpath(parent), 'production-'));
  const eventLog = join(output, 'calls.jsonl');
  const evidence = { output, status: 'running', checks: [] };
  const client = connect();
  let currentCheck;

  function summary() {
    return writeFile(join(output, 'summary.json'), JSON.stringify(evidence, null, 2) + '\n');
  }

  async function call(suffix, args = {}) {
    const name = 'coreldraw_' + suffix;
    await appendFile(eventLog, JSON.stringify({ name, args, stage: 'requested' }) + '\n');
    const response = await client.request('tools/call', { name, arguments: args });
    const raw = response?.content?.find(item => item.type === 'text')?.text;
    let result;
    try { result = JSON.parse(raw); } catch { result = raw; }
    await appendFile(eventLog, JSON.stringify({ name, stage: 'response', error: response?.isError === true, result }) + '\n');
    if (response?.isError || !result || typeof result !== 'object') {
      throw new Error(`${name}: ${typeof result === 'string' ? result : JSON.stringify(result)}`);
    }
    return result;
  }

  async function check(name, work) {
    currentCheck = { name, status: 'running' };
    evidence.checks.push(currentCheck);
    await summary();
    currentCheck.result = await work();
    currentCheck.status = 'pass';
    console.log('PASS ' + name);
    await summary();
  }

  async function create(role) {
    const name = `MCP production ${role} ${output.split('/').at(-1)}`;
    const { document } = await call('create_document', { name, width: 120, height: 80 });
    assert.equal(document?.id, 'name:' + name, 'The new drawing must match the generated fixture name');
    assert.equal(document.unit, 3);
    assert.equal(document.activePage.shapeCount, 0);
    return document.id;
  }

  async function captureCut(document) {
    const listed = await call('list_objects', { document, recursive: true });
    assert.equal(listed.truncated, false);
    const candidates = listed.objects.filter(shape =>
      shape.type === 3 && shape.outline?.color?.replace(/^#/, '').toUpperCase() === 'FF00FF');
    assert.equal(candidates.length, 1, 'Expected exactly one magenta cut curve');
    const [cut] = candidates;
    assert.equal(cut.fill?.type, 0, 'The cut curve must remain unfilled');
    const geometry = await call('inspect_curve', { document, id: cut.shapeId });
    assert.equal(geometry.subpathsTruncated, false);
    assert.equal(geometry.subpathTotal, 1);
    assert.deepEqual(geometry.subpaths.map(item => item.closed), [true]);
    return { id: cut.shapeId, width: cut.width, height: cut.height, closedSubpaths: 1 };
  }

  try {
    console.log('Production acceptance evidence ' + output);
    const init = await client.request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'production-acceptance', version: '1' },
    });
    client.initialized();
    evidence.version = init.serverInfo?.version;
    await check('native readiness', async () => {
      const status = await call('status');
      assert.equal(status.running, true, 'Open CorelDRAW with a drawing first');
      assert.equal(status.accessibilityTrusted, true, 'The MCP host needs Accessibility permission');
      assert.equal(status.eventPostingAllowed, true, 'The MCP host must be able to post input events');
      assert.equal(status.screenLocked, false, 'Leave the desktop unlocked');
      assert.equal(status.recoveryRequired, false, 'Resolve bridge recovery before testing');
      const inspector = status.scriptInspector;
      if (inspector?.state === 'modalDialog') throw new Error('Dismiss the CorelDRAW modal dialog before testing');
      if (inspector?.state === 'coveredByApplication') {
        const blocker = inspector.blockingApplication?.name || 'another application';
        throw new Error(`The Scripts inspector is covered by ${blocker}. Bring CorelDRAW forward before testing.`);
      }
      if (inspector?.state === 'coveredByCorelWindow') throw new Error('Move the CorelDRAW window covering the Scripts inspector before testing');
      return status;
    });

    const document = await create('labels');
    await check('PowerClip membership and restored bounds', async () => {
      const frame = await call('create_rectangle', { document, x: 8, y: 8, width: 40, height: 32 });
      const content = await call('create_ellipse', { document, x: 15, y: 15, width: 12, height: 8 });
      const added = await call('add_to_powerclip', { document, frameId: frame.shapeId, ids: [content.shapeId] });
      assert.deepEqual(added.movedIds, [content.shapeId]);
      const inside = await call('inspect_powerclip', { document, frameId: frame.shapeId });
      assert.equal(inside.total, 1);
      assert.equal(inside.contents[0].shapeId, content.shapeId);
      for (const key of ['x', 'y', 'width', 'height']) near(inside.contents[0].bounds[key], content[key], 'PowerClip child ' + key);
      const removed = await call('extract_powerclip', { document, frameId: frame.shapeId });
      assert.deepEqual(removed.extractedIds, [content.shapeId]);
      const empty = await call('inspect_powerclip', { document, frameId: frame.shapeId });
      assert.equal(empty.total, 0);
      return { frameId: frame.shapeId, childId: content.shapeId, countAfterExtraction: empty.total };
    });

    await check('CDR save, reopen and label resolution', async () => {
      const copy = 'Disposable fixture label';
      const label = await call('create_text', { document, text: copy, x: 55, y: 25 });
      const path = join(output, 'label-reopen.cdr');
      const saved = await call('save_as', { document, path });
      const savedId = 'path:' + path;
      assert.equal(saved.document.id, savedId);
      const manifestPath = join(output, 'object-labels.json');
      await call('save_object_labels', { document: savedId, manifestPath, pageIndex: 1, labels: [
        { name: 'fixture-label', shapeId: label.shapeId },
      ] });
      assert.equal((await call('close_document', { document: savedId })).closed, true);
      const opened = await call('open_document', { path });
      assert.equal(opened.opened, true);
      assert.equal(opened.document.id, savedId);
      const resolved = await call('resolve_object_labels', { document: savedId, manifestPath });
      assert.equal(resolved.pageIndex, 1);
      assert.deepEqual(resolved.namedShapes.map(shape => shape.name), ['fixture-label']);
      const [named] = resolved.namedShapes;
      assert.equal((await call('get_text', { document: savedId, id: named.shapeId })).text, copy);
      return { path, manifestPath, originalId: label.shapeId, currentId: named.shapeId };
    });

    await check('SVG closed cut round-trip at physical size', async () => {
      const source = await create('SVG source');
      const cut = await call('create_path', { document: source, subpaths: [{ start: { x: 10, y: 10 }, closed: true, segments: [
        { type: 'line', x: 92.55, y: 10 }, { type: 'line', x: 92.55, y: 48.10 }, { type: 'line', x: 10, y: 48.10 },
      ] }] });
      await call('set_cut_line', { document: source, shapeIds: [cut.shapeId], color: '#FF00FF', width: 0.1 });
      const before = await captureCut(source);
      near(before.width, 82.55, 'source cut width');
      near(before.height, 38.10, 'source cut height');
      const path = join(output, 'cut-round-trip.svg');
      await call('export_file', { document: source, path, format: 'svg' });
      const destination = await create('SVG reimport');
      await call('import_file', { document: destination, path });
      const after = await captureCut(destination);
      near(after.width, before.width, 'reimported cut width');
      near(after.height, before.height, 'reimported cut height');
      return { path, units: 'mm', before, after };
    });

    if (palette && spotName) {
      await check('PDF named spot-color outline', async () => {
        const document = await create('PDF spot');
        const shape = await call('create_rectangle', { document, x: 10, y: 10, width: 50, height: 35 });
        await call('set_cut_line', { document, shapeIds: [shape.shapeId], color: '#FF00FF', width: 0.1 });
        const inks = await call('list_spot_palettes', { document });
        assert.ok(inks.palettes.some(item => item.paletteIdentifier === palette), `Requested spot palette is not active: ${palette}`);
        const applied = await call('apply_spot_color', {
          document, ids: [shape.shapeId], target: 'outline', paletteIdentifier: palette, spotName, tint: 80,
        });
        assert.equal(applied.spotVerified, true);
        const colors = await call('inspect_print_colors', { document, ids: [shape.shapeId] });
        const [item] = colors.objects;
        assert.equal(item.fill?.status, 'none');
        assert.equal(item.outline?.name, spotName);
        assert.equal(item.outline?.tint, 80);
        const path = join(output, 'spot-outline.pdf');
        await call('export_file', { document, path, format: 'pdf', pdf: { scope: 'page', spotColors: 'preserve' } });
        return { path, ...(await verifySpotStroke(path, spotName)) };
      });
    } else {
      evidence.checks.push({ name: 'PDF named spot-color outline', status: 'skipped', reason: 'No spot palette and swatch supplied' });
      console.log('SKIP PDF named spot-color outline (no palette and swatch supplied)');
    }
    evidence.status = evidence.checks.some(item => item.status === 'skipped') ? 'pass-with-skips' : 'pass';
    console.log('Acceptance finished: ' + evidence.status);
  } catch (error) {
    evidence.status = 'failed';
    evidence.error = error.message;
    if (currentCheck?.status === 'running') {
      currentCheck.status = 'failed';
      currentCheck.error = error.message;
    }
    console.error('STOPPED: ' + error.message);
    process.exitCode = 1;
  } finally {
    client.close();
    await summary();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
