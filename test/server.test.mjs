import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCalibrationJob } from '../graphtec/job.mjs';

async function client(t, helperBody = 'console.log(JSON.stringify({ok:true,running:true,accessibilityTrusted:false}));', env = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'corel-mcp-test-'));
  const helper = join(dir, 'helper.mjs');
  await writeFile(helper, '#!/usr/bin/env node\n'+helperBody, { mode: 0o700 });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: { ...process.env, CORELDRAW_HELPER: helper, CORELDRAW_ACTIVITY_LOG: join(dir, 'activity.jsonl'), ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => { child.kill(); await rm(dir, { recursive: true, force: true }); });
  const waiting = new Map();
  const messages = [];
  let data = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    data += chunk;
    while (data.includes('\n')) {
      const pos = data.indexOf('\n');
      const msg = JSON.parse(data.slice(0, pos));
      data = data.slice(pos + 1);
      messages.push(msg);
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  let id = 0;
  const send = (method, params = {}) => {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No MCP response: ' + stderr)), 3000);
      waiting.set(requestId, message => { clearTimeout(timer); resolve(message); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    });
  };
  return { child, send, messages, waiting, dir };
}

test('MCP initializes, lists all tools, serves real helper status and ping', async t => {
  const c = await client(t);
  const init = await c.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false }, prompts: { listChanged: false } });
  c.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const catalog = await c.send('tools/list');
  assert.ok(catalog.result.tools.length > 8);
  assert.equal(new Set(catalog.result.tools.map(tool => tool.name)).size, catalog.result.tools.length);
  assert.ok(catalog.result.tools.some(tool => tool.name === 'coreldraw_list_documents'));
  const status = await c.send('tools/call', { name: 'coreldraw_status', arguments: {} });
  assert.equal(status.result.isError, false);
  assert.equal(JSON.parse(status.result.content[0].text).accessibilityTrusted, false);
  assert.deepEqual((await c.send('ping')).result, {});
  assert.equal(c.messages.length, 4);
});

test('MCP serves migration reference and the actual tool schemas without native execution',async t=>{
  const c=await client(t, 'throw new Error("Native helper must not run for resources");');
  await c.send('initialize');
  const resources=await c.send('resources/list');
  assert.ok(resources.result.resources.some(r=>r.uri==='coreldraw://reference'));
  const reference=await c.send('resources/read',{uri:'coreldraw://reference'});
  assert.match(reference.result.contents[0].text,/StaticID/);
  assert.match(reference.result.contents[0].text,/document/);
  const catalog=await c.send('resources/read',{uri:'coreldraw://tools'});
  const listed=await c.send('tools/list');
  assert.deepEqual(JSON.parse(catalog.result.contents[0].text),listed.result.tools);
  assert.equal((await c.send('resources/read',{uri:'coreldraw://missing'})).error.code,-32602);
});

test('MCP status forwards inspector readiness without activating a script', async t => {
  const c = await client(t, `
    if (process.argv[2] !== 'status') throw new Error('Unexpected native command');
    console.log(JSON.stringify({ok:true,running:true,scriptInspector:{state:'coveredByApplication',
      blockingApplication:{pid:123,name:'Safari',bundleID:'com.apple.Safari'}}}));`);
  await c.send('initialize');
  const response = await c.send('tools/call', { name: 'coreldraw_status' });
  assert.equal(response.result.isError, false);
  assert.deepEqual(JSON.parse(response.result.content[0].text).scriptInspector, {
    state: 'coveredByApplication', blockingApplication: { pid: 123, name: 'Safari', bundleID: 'com.apple.Safari' },
  });
});

test('MCP bridge recovery delegates to the helper without dispatching a CorelDRAW script', async t => {
  const c = await client(t, `
    if (process.argv[2] !== 'recover') throw new Error('Unexpected native command');
    console.log(JSON.stringify({ok:true,recoveryRequired:false}));`);
  await c.send('initialize');
  const response = await c.send('tools/call', { name: 'coreldraw_recover_bridge' });
  assert.equal(response.result.isError, false);
  assert.deepEqual(JSON.parse(response.result.content[0].text), { recoveryRequired: false });
});

test('MCP bridge recovery preserves the native refusal while CorelDRAW is running', async t => {
  const c = await client(t, `
    if (process.argv[2] !== 'recover') throw new Error('Unexpected native command');
    console.log(JSON.stringify({ok:false,error:'Quit CorelDRAW before recovery.'}));
    process.exitCode = 1;`);
  await c.send('initialize');
  const response = await c.send('tools/call', { name: 'coreldraw_recover_bridge' });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /Quit CorelDRAW/);
});

test('MCP Graphtec preflight returns bounded plot evidence without dispatching a native helper', async t => {
  const c = await client(t, 'throw new Error("Graphtec preflight must not dispatch a native helper");');
  await c.send('initialize');
  const path = join(c.dir, 'calibration.graphtec.json');
  await writeFile(path, JSON.stringify(createCalibrationJob()));
  const response = await c.send('tools/call', {
    name: 'coreldraw_preflight_graphtec_job', arguments: { path, stepMm: 0.025 },
  });
  assert.equal(response.result.isError, false);
  const report = JSON.parse(response.result.content[0].text);
  assert.equal(report.pathCount, 2);
  assert.equal(report.hardwareVerified, false);
  assert.equal(report.completionVerified, false);
  assert.equal(Object.hasOwn(report, 'data'), false);
  assert.match(report.programSha256, /^[a-f0-9]{64}$/);
  assert.equal(report.plottedBoundsMm.feedMax - report.plottedBoundsMm.feedMin, 10);
});

test('MCP rejects pre-initialization calls and invalid tools without losing session', async t => {
  const c = await client(t);
  assert.equal((await c.send('tools/list')).error.code, -32002);
  assert.equal((await c.send('initialize', { protocolVersion: 'unknown' })).result.protocolVersion, '2025-11-25');
  assert.equal((await c.send('missing/method')).error.code, -32601);
  const bad = await c.send('tools/call', { name: 'coreldraw_create_rectangle', arguments: { x: 0, y: 0, width: -1, height: 1 } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /width/);
  assert.equal((await c.send('tools/call', { name: 'coreldraw_status', arguments: null })).result.isError, true);
  assert.ok((await c.send('tools/list')).result.tools.length > 8);
});

test('MCP parse errors are JSON-RPC errors and notifications produce no response', async t => {
  const c = await client(t);
  const response = new Promise(resolve => c.waiting.set(null, resolve));
  c.child.stdin.write('malformed\n');
  assert.equal((await response).error.code, -32700);
  c.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await c.send('ping')).result, {});
  assert.equal(c.messages.length, 2);
});

test('MCP preserves partial-edit evidence and marks failed batches as errors', async t => {
  const partial={status:'partial',partial:true,failedIndex:1,completed:[{shapeId:7}],error:'Native failure',notAttempted:2};
  const c=await client(t,'console.log('+JSON.stringify(JSON.stringify({ok:true,result:partial}))+');');
  await c.send('initialize');
  const response=await c.send('tools/call',{name:'coreldraw_scene_batch',arguments:{document:'name:Test',scenes:[{template:'sign'}]}});
  assert.equal(response.result.isError,true);
  assert.deepEqual(JSON.parse(response.result.content[0].text),partial);
});

test('MCP preview returns verified PNG bytes as an image content block', async t => {
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6mGsAAAAASUVORK5CYII=';
  const c=await client(t,`import {readFileSync,writeFileSync} from 'node:fs';
    const script=readFileSync(process.argv[4],'utf8');
    const path=JSON.parse(script.match(/var __corelOutputPath = (.*);/)[1]);
    writeFileSync(path,Buffer.from('${png}','base64'));
    console.log(JSON.stringify({ok:true,result:{exportedPath:path}}));`);
  await c.send('initialize');
  const response=await c.send('tools/call',{name:'coreldraw_preview',arguments:{document:'name:Test',path:join(c.dir,'preview.png'),width:1,height:1}});
  assert.equal(response.result.isError,false);
  assert.equal(response.result.content[1].type,'image');
  assert.equal(response.result.content[1].mimeType,'image/png');
  assert.equal(response.result.content[1].data,png);
  assert.equal(JSON.parse(response.result.content[0].text).pixelWidth,1);
});

// Helper double that answers every run with a fixed script result.
const runHelper = result => `
  import { readFileSync } from 'node:fs';
  const [command, , , prefix] = process.argv.slice(2);
  if (command !== 'run') { console.log(JSON.stringify({ ok: true })); process.exit(0); }
  setTimeout(() => console.log(JSON.stringify({ ok: true, result: ${JSON.stringify(result)} })), 120);
`;

async function initialized(c) {
  await c.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
}

test('confirmed edits and cleanup warnings remain distinct in the MCP result and activity', async t => {
  const warning = { cleanupError: 'Could not reset idle script', recoveryRequired: true, executionConfirmed: true };
  const c = await client(t, 'console.log(' + JSON.stringify(JSON.stringify({ok:true, result:37, ...warning})) + ');');
  await initialized(c);
  const response = await c.send('tools/call', { name:'coreldraw_run_javascript', arguments:{code:'return 37;'} });
  assert.equal(response.result.isError, false);
  assert.equal(JSON.parse(response.result.content[0].text), 37);
  assert.deepEqual(JSON.parse(response.result.content[1].text), { warnings: [warning] });
  const {entries} = JSON.parse((await c.send('resources/read', {uri:'coreldraw://activity'})).result.contents[0].text);
  assert.equal(entries[0].outcome, 'ok');
  assert.deepEqual(entries[0].warnings, [warning]);
});

test('a failed script retains its primary error alongside a cleanup warning', async t => {
  const warning = { cleanupError: 'Reset failed', recoveryRequired: true, executionConfirmed: true };
  const response = { ok: false, error: 'Unknown object', ...warning };
  const c = await client(t, 'console.log(' + JSON.stringify(JSON.stringify(response)) + '); process.exitCode = 1;');
  await initialized(c);
  const { result } = await c.send('tools/call', { name:'coreldraw_run_javascript', arguments:{code:'throw Error("Unknown object");'} });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'Unknown object');
  assert.deepEqual(JSON.parse(result.content[1].text), { warnings: [warning] });
});

test('batch activity redacts JavaScript on disk and through the activity resource', async t => {
  const c = await client(t, runHelper({steps:[{ok:true, result:1}]}));
  await initialized(c);
  const step = {tool:'coreldraw_run_javascript', arguments:{code:'/* private test script */ return 1;'}};
  const { result } = await c.send('tools/call', { name:'coreldraw_batch', arguments:{steps:[step]} });
  assert.equal(result.isError, false);
  const log = (await c.send('resources/read', {uri:'coreldraw://activity'})).result.contents[0].text;
  assert.equal((await readFile(join(c.dir, 'activity.jsonl'), 'utf8')).includes('private test script'), false);
  assert.equal(log.includes('private test script'), false);
  assert.equal(JSON.parse(log).entries[0].arguments.steps[0].arguments.codeLength, step.arguments.code.length);
});

test('pre-upgrade batch logs cannot reveal JavaScript through the activity resource', async t => {
  const c = await client(t);
  await initialized(c);
  const scripts = [
    { steps: [{ tool: 'coreldraw_run_javascript', arguments: { code: 'return "private test script";' } }] },
    { truncated: true, preview: 'private test script' },
  ];
  const entries = scripts.map(args => JSON.stringify({ tool: 'coreldraw_batch', arguments: args }));
  await writeFile(join(c.dir, 'activity.jsonl'), entries.join('\n') + '\n');
  const log = (await c.send('resources/read', {uri:'coreldraw://activity'})).result.contents[0].text;
  assert.equal(JSON.parse(log).entries.length, 2);
  assert.equal(log.includes('private test script'), false);
});

test('mutating calls are logged with outcome and read back as a resource; reads are not logged', async t => {
  const c = await client(t, runHelper({ shapeId: 7 }));
  await initialized(c);
  const created = await c.send('tools/call', { name: 'coreldraw_create_rectangle', arguments: { x: 1, y: 2, width: 3, height: 4 } });
  assert.equal(created.result.isError, false);
  await c.send('tools/call', { name: 'coreldraw_list_documents', arguments: {} });
  await c.send('tools/call', { name: 'coreldraw_run_javascript', arguments: { code: 'return 1;' } });
  const rejected = await c.send('tools/call', { name: 'coreldraw_create_rectangle', arguments: { x: 1 } });
  assert.equal(rejected.result.isError, true);
  const read = await c.send('resources/read', { uri: 'coreldraw://activity' });
  const { enabled, entries } = JSON.parse(read.result.contents[0].text);
  assert.equal(enabled, true);
  assert.deepEqual(entries.map(entry => entry.tool), ['coreldraw_create_rectangle', 'coreldraw_run_javascript']);
  assert.equal(entries[0].outcome, 'ok');
  assert.equal(entries[0].undoGroup, 'MCP rectangle');
  assert.deepEqual(entries[0].result, { shapeId: 7 });
  assert.equal(entries[1].arguments.codeLength, 9);
  assert.equal(entries[1].arguments.code, undefined);
});

test('failed dispatches are logged as uncertain errors', async t => {
  const c = await client(t, `console.log(JSON.stringify({ ok: false, error: 'Timed out; the script may have already executed.' })); process.exitCode = 1;`);
  await initialized(c);
  const result = await c.send('tools/call', { name: 'coreldraw_create_text', arguments: { x: 0, y: 0, text: 'hi' } });
  assert.equal(result.result.isError, true);
  const { entries } = JSON.parse((await c.send('resources/read', { uri: 'coreldraw://activity' })).result.contents[0].text);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].outcome, 'error');
  assert.equal(entries[0].uncertain, true);
});

test('the activity log can be turned off', async t => {
  const c = await client(t, runHelper(null), { CORELDRAW_ACTIVITY_LOG: 'off' });
  await initialized(c);
  await c.send('tools/call', { name: 'coreldraw_create_rectangle', arguments: { x: 1, y: 2, width: 3, height: 4 } });
  const read = JSON.parse((await c.send('resources/read', { uri: 'coreldraw://activity' })).result.contents[0].text);
  assert.deepEqual(read, { enabled: false, entries: [] });
});

test('progress notifications follow the client token and stop with the call', async t => {
  const c = await client(t, runHelper(1), { CORELDRAW_PROGRESS_INTERVAL_MS: '40' });
  await initialized(c);
  const result = await c.send('tools/call', { name: 'coreldraw_list_documents', arguments: {}, _meta: { progressToken: 'p1' } });
  assert.equal(result.result.isError, false);
  const notes = c.messages.filter(message => message.method === 'notifications/progress');
  assert.ok(notes.length >= 2, JSON.stringify(notes));
  assert.ok(notes.every(note => note.params.progressToken === 'p1'));
  assert.deepEqual(notes.map(note => note.params.progress), notes.map((_, i) => i + 1));
  assert.equal(notes[0].params.message, 'Running in CorelDRAW');
  assert.ok(notes.slice(1).some(note => /Running in CorelDRAW \(\d+ s\)/.test(note.params.message)));
  const count = notes.length;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(c.messages.filter(message => message.method === 'notifications/progress').length, count);
  await c.send('tools/call', { name: 'coreldraw_list_documents', arguments: {} });
  assert.equal(c.messages.filter(message => message.method === 'notifications/progress').length, count);
});

test('prompts are listed and rendered with their arguments', async t => {
  const c = await client(t);
  await initialized(c);
  const list = await c.send('prompts/list');
  assert.deepEqual(list.result.prompts.map(prompt => prompt.name), ['prepare_print_and_cut', 'preflight_for_print', 'build_gang_sheet', 'personalize_from_list']);
  const prompt = await c.send('prompts/get', { name: 'prepare_print_and_cut', arguments: { document: 'name:Stickers', output_path: '/tmp/job.graphtec.json', cut_layer: 'Cut' } });
  const text = prompt.result.messages[0].content.text;
  assert.match(text, /name:Stickers/);
  assert.match(text, /cutLayer "Cut"/);
  assert.equal((await c.send('prompts/get', { name: 'prepare_print_and_cut', arguments: { document: 'x' } })).error.code, -32602);
  assert.equal((await c.send('prompts/get', { name: 'nope' })).error.code, -32602);
});
