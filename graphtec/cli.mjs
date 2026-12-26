#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { CorelBridge } from '../src/bridge.mjs';
import { buildOperation } from '../src/tools.mjs';
import { createJob, createCalibrationJob, renderCalibrationSheetSVG, renderJobSVG } from './job.mjs';
import { prepareJobFile } from './prepare.mjs';
import { saveJob, inspectJob, planJobProgram, writeNewFile, sendJob, clearSendState } from './service.mjs';
import { probeCutter } from './transport.mjs';

const booleanFlags = new Set(['aligned', 'panel-matched', 'verify-device', 'acknowledge-uncertain', 'weed-lines']);
const allowed = new Set(['job', 'output', 'document', 'cut-layer', 'sheet-width', 'sheet-height', 'length', 'thickness', 'gap', 'name',
  'host', 'port', 'step', 'sha256', 'timeout', 'stall-timeout', 'cut-order', 'overcut', 'weed-margin', ...booleanFlags]);
const networkCommands = ['probe', 'clear-send-state', 'send'];

function parse(tokens) {
  const args = {};
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i].startsWith('--')) throw new Error('Unexpected argument: ' + tokens[i]);
    const key = tokens[i].slice(2);
    if (!allowed.has(key) || Object.hasOwn(args, key)) throw new Error('Unknown or repeated flag: --' + key);
    if (booleanFlags.has(key)) { args[key] = true; continue; }
    if (i + 1 >= tokens.length || tokens[i + 1].startsWith('--') || tokens[i + 1] === '') throw new Error('Missing value for --' + key);
    args[key] = tokens[++i];
  }
  return args;
}

function required(args, key) {
  if (typeof args[key] !== 'string' || !args[key]) throw new Error('Missing required --' + key);
  return args[key];
}

function numeric(args, key, fallback) {
  if (args[key] === undefined) return fallback;
  const value = Number(args[key]);
  if (!Number.isFinite(value)) throw new Error('--' + key + ' must be finite');
  return value;
}

// Only flags that were given are passed, so a plain prepare still writes a version 1 job.
function cutOptions(args) {
  const options = {};
  if (args['cut-order'] !== undefined) options.cutOrder = args['cut-order'];
  if (args.overcut !== undefined) options.overcutMm = numeric(args, 'overcut');
  if (args['weed-margin'] !== undefined) options.weedMarginMm = numeric(args, 'weed-margin');
  if (args['weed-lines']) options.weedLines = true;
  return options;
}

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const help = {
  utility: 'Graphtec Sender', version,
  commands: ['corel-documents', 'prepare-corel', 'inspect', 'plan-gpgl', 'export-gpgl', 'export-svg', 'calibration',
    'export-calibration-sheet', 'probe', 'send', 'clear-send-state', 'demo'],
  note: 'Manual four-point panel alignment required. TCP delivery is not cutting completion. No automatic optical ARMS scanning.',
};

export async function runCLI(argv, onWarning) {
  const command = argv[0] || 'help';
  const a = parse(argv.slice(1));
  if (command === 'help') return help;
  if (command === 'corel-documents') {
    const bridge = new CorelBridge({ timeoutSeconds: 60 });
    const operation = await buildOperation('coreldraw_list_documents', {});
    return bridge.run(operation.code, { ...operation, onWarning });
  }
  if (command === 'prepare-corel') {
    const bridge = new CorelBridge({ timeoutSeconds: 90 });
    return prepareJobFile(bridge, {
      outputPath: required(a, 'output'), document: required(a, 'document'), cutLayer: a['cut-layer'] || 'Sticker Kiss Cut',
      sheetWidthMm: numeric(a, 'sheet-width', 457.2), sheetHeightMm: numeric(a, 'sheet-height', 609.6),
      lengthMm: numeric(a, 'length', 10), thicknessMm: numeric(a, 'thickness', 0.5), gapMm: numeric(a, 'gap', 20),
      name: a.name || 'CorelDRAW print and cut', ...cutOptions(a),
    }, { onWarning });
  }
  if (command === 'inspect') return inspectJob(required(a, 'job'));
  if (command === 'calibration') {
    const job = createCalibrationJob({ sheetWidthMm: numeric(a, 'sheet-width', undefined), sheetHeightMm: numeric(a, 'sheet-height', undefined) });
    return saveJob(required(a, 'output'), job);
  }
  if (command === 'demo') {
    const job = createJob({
      boundsMm: { x: 0, y: 0, width: 100, height: 60 },
      paths: [{ sourceId: 'demo:1', closed: true, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 60 }, { x: 0, y: 60 }] }],
      source: { documentId: 'example:offline', pageIndex: 1 },
    }, { name: a.name || 'Offline 100 × 60 mm pen-test preview', sheetWidthMm: 210, sheetHeightMm: 200, ...cutOptions(a) });
    return saveJob(required(a, 'output'), job);
  }
  if (['export-gpgl', 'export-svg', 'plan-gpgl', 'export-calibration-sheet'].includes(command)) {
    const inspected = await inspectJob(required(a, 'job'));
    const { job, sha256 } = inspected;
    if (command === 'export-svg') return { ...await writeNewFile(required(a, 'output'), renderJobSVG(job)), sha256 };
    if (command === 'export-calibration-sheet') return { ...await writeNewFile(required(a, 'output'), renderCalibrationSheetSVG(job)), sha256 };
    const { data, ...metadata } = planJobProgram(inspected, numeric(a, 'step', 0.025));
    if (command === 'plan-gpgl') return { status: 'offline-plan', path: inspected.path, ...metadata };
    return { ...await writeNewFile(required(a, 'output'), data), ...metadata };
  }
  if (!networkCommands.includes(command)) throw new Error('Unknown command: ' + command);
  const target = {
    host: required(a, 'host'), port: numeric(a, 'port', 9100),
    timeoutMs: numeric(a, 'timeout', 5000), stallTimeoutMs: numeric(a, 'stall-timeout', 60000),
  };
  if (command === 'probe') return probeCutter(target);
  if (command === 'clear-send-state') return clearSendState({ ...target, acknowledgeUncertain: a['acknowledge-uncertain'] === true });
  return sendJob({
    ...target, jobPath: required(a, 'job'), stepMm: numeric(a, 'step', 0.025), sha256: required(a, 'sha256'),
    aligned: a.aligned === true, panelMatched: a['panel-matched'] === true, verifyDevice: a['verify-device'] === true,
  });
}

const warnings = [];
try {
  const result = await runCLI(process.argv.slice(2), warning => warnings.push(warning));
  process.stdout.write(JSON.stringify(warnings.length ? { ...result, warnings } : result) + '\n');
} catch (error) {
  const message = String(error.message || error);
  process.stdout.write(JSON.stringify({
    error: message, message, mayHaveSent: error.mayHaveSent === true, recoveryRequired: error.recoveryRequired === true,
    ...(warnings.length ? { warnings } : {}),
    ...(error.preparedPage ? { preparedPage: error.preparedPage, recoveryJobPath: error.recoveryJobPath } : {}),
  }) + '\n');
  process.exitCode = 1;
}
