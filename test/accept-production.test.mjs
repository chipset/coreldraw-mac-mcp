import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { verifySpotStroke } from '../examples/accept-production.mjs';

const execute = promisify(execFile);

async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'corel-production-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function fixturePdf(operators) {
  const content = deflateSync(operators);
  return Buffer.concat([
    Buffer.from('%PDF-1.6\n1 0 obj\n<</Type /Page /Contents 2 0 R /Resources <</ColorSpace <</Ink7 3 0 R>>>>>>\nendobj\n' +
      `2 0 obj\n<</Filter [/FlateDecode] /Length ${content.length}>>\nstream\n`),
    content,
    Buffer.from('\nendstream\nendobj\n3 0 obj\n[/Separation /Special#20Ink /DeviceCMYK 4 0 R]\nendobj\n%%EOF\n'),
  ]);
}

test('PDF spot acceptance verifies a painted outline using the named resource and specified tint', async t => {
  const path = join(await temp(t), 'fixture.pdf');
  await writeFile(path, fixturePdf('/Ink7 CS .800 SCN\n10 10 5 5 re\nS\n'));
  assert.deepEqual(await verifySpotStroke(path, 'Special Ink'), { name: 'Special Ink', alias: 'Ink7', tint: 0.8, stroke: true });
  await assert.rejects(verifySpotStroke(path, 'Absent'), /No named Separation/);
  for (const operators of ['/Ink7 cs 0.8 scn f', '/Ink7 CS 1 SCN S', '/Ink7 CS 0.8 SCN 0 0 0 RG S']) {
    await writeFile(path, fixturePdf(operators));
    await assert.rejects(verifySpotStroke(path, 'Special Ink'));
  }
});

async function blockedReadiness(t, status, reason) {
  const dir = await temp(t);
  const calls = join(dir, 'helper-calls');
  const helper = join(dir, 'helper.mjs');
  await writeFile(helper, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, process.argv[2] + ${JSON.stringify('\n')});
console.log(${JSON.stringify(JSON.stringify({ ok: true, running: true, accessibilityTrusted: true, eventPostingAllowed: true,
  screenLocked: false, recoveryRequired: false, ...status }))});
`, { mode: 0o700 });
  const command = fileURLToPath(new URL('../examples/accept-production.mjs', import.meta.url));
  await assert.rejects(execute(process.execPath, [command, '--output-dir', dir], {
    env: { ...process.env, CORELDRAW_HELPER: helper },
  }), error => error.code === 1 && reason.test(error.stderr));
  assert.equal(await readFile(calls, 'utf8'), 'status\n');
  const runs = (await readdir(dir)).filter(name => name.startsWith('production-'));
  assert.equal(runs.length, 1);
  const summary = JSON.parse(await readFile(join(dir, runs[0], 'summary.json'), 'utf8'));
  assert.equal(summary.status, 'failed');
  assert.deepEqual(summary.checks.map(check => [check.name, check.status]), [['native readiness', 'failed']]);
  const events = (await readFile(join(dir, runs[0], 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(event => event.name), ['coreldraw_status', 'coreldraw_status']);
}

test('native acceptance records readiness failure before dispatching any drawing operation', async t => {
  await blockedReadiness(t, { running: false }, /Open CorelDRAW/);
});

test('native acceptance reports the covering application before dispatching any drawing operation', async t => {
  await blockedReadiness(t, { scriptInspector: { state: 'coveredByApplication', blockingApplication: { name: 'Safari' } } },
    /Scripts inspector is covered by Safari/);
});
