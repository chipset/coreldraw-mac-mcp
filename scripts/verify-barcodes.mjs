#!/usr/bin/env node
// Decodes generated QR, Code 128 and EAN-13 symbols with macOS Vision and compares
// each payload with its input. Run with: npm run verify:barcodes
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeQR, encodeCode128, encodeEAN13, barcodeRectangles } from '../src/barcode.mjs';

const cases = [];
const qr = (text, level) => cases.push({ expected: text, label: `QR ${level} ${text.length}B`, symbol: encodeQR(text, level), quietZone: 4 });
for (const level of ['L', 'M', 'Q', 'H']) {
  for (const length of [1, 10, 30, 60, 100, 150, 250, 400]) qr('ab0123456789XYZ-'.repeat(30).slice(0, length), level);
}
qr('https://example.com/order/12345?ref=sticker', 'M');
qr('Grüße — 日本語 ✓', 'Q');
for (const level of ['L', 'M', 'Q', 'H']) qr('0123456789abcdef'.repeat(63).slice(0, 1000), level);
for (const length of [500, 700, 850]) qr('Zz9'.repeat(400).slice(0, length), 'H');
for (const text of ['ABC-123', '0123456789', '12345', 'Order 2026 #99', '99887766554433221100', 'a1b22c333d4444e', 'X']) {
  cases.push({ expected: text, label: `Code128 ${text}`, symbol: encodeCode128(text), quietZone: 10, barHeightModules: 40 });
}
for (const text of ['400638133393', '5012345678900', '0000000000000', '9780306406157']) {
  const symbol = encodeEAN13(text);
  cases.push({ expected: symbol.text, label: `EAN-13 ${text}`, symbol, quietZone: 11, barHeightModules: 60, guardExtensionModules: 5 });
}

const dir = mkdtempSync(join(tmpdir(), 'verify-barcodes-'));
try {
  const input = join(dir, 'symbols.json');
  writeFileSync(input, JSON.stringify(cases.map(({ symbol, ...options }) => ({ type: symbol.type, ...barcodeRectangles(symbol, options) }))));
  const script = fileURLToPath(new URL('./verify-barcodes.swift', import.meta.url));
  const decoded = execFileSync('swift', [script, input], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd().split('\n');
  let failures = 0;
  cases.forEach((item, i) => {
    const ok = decoded[i] === item.expected.replaceAll('\n', '\\n');
    if (!ok) failures++;
    const detail = item.symbol.type === 'qr' ? ` v${item.symbol.version} mask ${item.symbol.mask}` : '';
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${item.label}${detail}${ok ? '' : ` → ${decoded[i]?.slice(0, 60)}`}`);
  });
  console.log(`${cases.length - failures}/${cases.length} decoded correctly`);
  process.exitCode = failures ? 1 : 0;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
