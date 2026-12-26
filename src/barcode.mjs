// Barcode encoders producing module geometry for native CorelDRAW curves.
// QR follows ISO/IEC 18004 in byte mode; Code 128 and EAN-13 follow their
// standard symbol tables. scripts/verify-barcodes.mjs decodes the output with
// the macOS Vision framework.

// ---------- QR code ----------

const ECC_LEVELS = { L: 0, M: 1, Q: 2, H: 3 };
const FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };
// Indexed by error correction level, then version (index 0 unused).
const ECC_CODEWORDS_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
const ERROR_CORRECTION_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

const bit = (value, index) => ((value >>> index) & 1) !== 0;

function rawDataModules(version) {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const alignments = Math.floor(version / 7) + 2;
    result -= (25 * alignments - 10) * alignments - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function dataCodewords(version, level) {
  const e = ECC_LEVELS[level];
  return Math.floor(rawDataModules(version) / 8) - ECC_CODEWORDS_PER_BLOCK[e][version] * ERROR_CORRECTION_BLOCKS[e][version];
}

// GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
function gfMultiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function reedSolomonDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function reedSolomonRemainder(data, divisor) {
  const result = divisor.map(() => 0);
  for (const value of data) {
    const factor = value ^ result.shift();
    result.push(0);
    divisor.forEach((coefficient, i) => { result[i] ^= gfMultiply(coefficient, factor); });
  }
  return result;
}

function alignmentPositions(version) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let position = version * 4 + 10; result.length < count; position -= step) result.splice(1, 0, position);
  return result;
}

function codewordsFor(bytes, version, level) {
  const capacity = dataCodewords(version, level) * 8;
  const bits = [];
  const append = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push(bit(value, i) ? 1 : 0); };
  append(0b0100, 4);
  append(bytes.length, version <= 9 ? 8 : 16);
  for (const value of bytes) append(value, 8);
  append(0, Math.min(4, capacity - bits.length));
  append(0, (8 - bits.length % 8) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) append(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((value, b) => value << 1 | b, 0));

  const e = ECC_LEVELS[level];
  const blocks = ERROR_CORRECTION_BLOCKS[e][version];
  const eccLength = ECC_CODEWORDS_PER_BLOCK[e][version];
  const raw = Math.floor(rawDataModules(version) / 8);
  const shortBlocks = blocks - raw % blocks;
  const shortLength = Math.floor(raw / blocks);
  const divisor = reedSolomonDivisor(eccLength);
  const split = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const block = data.slice(k, k + shortLength - eccLength + (i < shortBlocks ? 0 : 1));
    k += block.length;
    const ecc = reedSolomonRemainder(block, divisor);
    if (i < shortBlocks) block.push(0);
    split.push(block.concat(ecc));
  }
  const result = [];
  for (let i = 0; i < split[0].length; i++) {
    split.forEach((block, j) => {
      // Skip the padding cell that short blocks carry.
      if (i !== shortLength - eccLength || j >= shortBlocks) result.push(block[i]);
    });
  }
  return result;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => x * y % 2 + x * y % 3 === 0,
  (x, y) => (x * y % 2 + x * y % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0,
];

function buildMatrix(version, level, codewords, mask) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => { modules[y][x] = dark; reserved[y][x] = true; };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy, distance = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, distance !== 2 && distance !== 4);
    }
  }
  const positions = alignmentPositions(version);
  positions.forEach((cy, i) => positions.forEach((cx, j) => {
    const last = positions.length - 1;
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));

  const format = FORMAT_BITS[level] << 3 | mask;
  let remainder = format;
  for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  const formatBits = (format << 10 | remainder) ^ 0x5412;
  for (let i = 0; i <= 5; i++) set(8, i, bit(formatBits, i));
  set(8, 7, bit(formatBits, 6));
  set(8, 8, bit(formatBits, 7));
  set(7, 8, bit(formatBits, 8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(formatBits, i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(formatBits, i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(formatBits, i));
  set(8, size - 8, true);

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const versionBits = version << 12 | rem;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + i % 3, b = Math.floor(i / 3);
      set(a, b, bit(versionBits, i));
      set(b, a, bit(versionBits, i));
    }
  }

  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (!reserved[y][x] && index < codewords.length * 8) {
          modules[y][x] = bit(codewords[index >>> 3], 7 - (index & 7));
          index++;
        }
      }
    }
  }
  const masked = MASKS[mask];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!reserved[y][x] && masked(x, y)) modules[y][x] = !modules[y][x];
  return modules;
}

// Penalty rules from the standard, used only to pick the most readable mask.
function penalty(modules) {
  const size = modules.length;
  let score = 0, dark = 0;
  const lines = [];
  for (let i = 0; i < size; i++) {
    lines.push(modules[i]);
    lines.push(modules.map(row => row[i]));
  }
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) { run++; continue; }
      if (run >= 5) score += run - 2;
      run = 1;
    }
    const text = line.map(value => value ? '1' : '0').join('');
    for (const pattern of ['10111010000', '00001011101']) {
      for (let at = text.indexOf(pattern); at !== -1; at = text.indexOf(pattern, at + 1)) score += 40;
    }
  }
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
    const v = modules[y][x];
    if (v === modules[y][x + 1] && v === modules[y + 1][x] && v === modules[y + 1][x + 1]) score += 3;
  }
  for (const row of modules) for (const value of row) if (value) dark++;
  const total = size * size;
  score += Math.max(0, Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return score;
}

export const QR_MAX_BYTES = 1000;

export function encodeQR(text, level = 'M') {
  if (typeof text !== 'string' || !text.length) throw new Error('QR data must be a nonempty string');
  if (!Object.hasOwn(ECC_LEVELS, level)) throw new Error('QR error correction must be L, M, Q or H');
  const bytes = [...Buffer.from(text, 'utf8')];
  if (bytes.length > QR_MAX_BYTES) throw new Error(`QR data exceeds ${QR_MAX_BYTES} bytes`);
  let version = 1;
  while (version <= 40 && 4 + (version <= 9 ? 8 : 16) + bytes.length * 8 > dataCodewords(version, level) * 8) version++;
  if (version > 40) throw new Error('QR data does not fit at this error correction level');
  const codewords = codewordsFor(bytes, version, level);
  let best;
  for (let mask = 0; mask < 8; mask++) {
    const modules = buildMatrix(version, level, codewords, mask);
    const score = penalty(modules);
    if (!best || score < best.score) best = { modules, mask, score };
  }
  return { type: 'qr', version, errorCorrection: level, mask: best.mask, size: best.modules.length, modules: best.modules };
}

// ---------- Code 128 ----------

// Bar/space widths for symbol values 0–106 (103–105 are the start codes, 106 is stop).
const CODE128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 '
  + '123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 '
  + '131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 '
  + '213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 '
  + '112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 '
  + '421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112').split(' ');
const START_B = 104, START_C = 105, CODE_B = 100, CODE_C = 99, STOP = 106;

// Code set B for text; code set C packs runs of four or more digits two per symbol.
function code128Values(text) {
  if (!/^[\x20-\x7e]+$/.test(text)) throw new Error('Code 128 data must be printable ASCII');
  if (text.length > 80) throw new Error('Code 128 data exceeds 80 characters');
  const digitRun = at => /^\d*/.exec(text.slice(at))[0].length;
  const values = [];
  let set = digitRun(0) >= 4 && (digitRun(0) % 2 === 0 || digitRun(0) === text.length) ? 'C' : 'B';
  values.push(set === 'C' ? START_C : START_B);
  for (let i = 0; i < text.length;) {
    const run = digitRun(i);
    if (set === 'B' && run >= 4) { values.push(CODE_C); set = 'C'; }
    if (set === 'C') {
      if (run >= 2) { values.push(Number(text.slice(i, i + 2))); i += 2; continue; }
      values.push(CODE_B); set = 'B';
    }
    // Set B: text, short digit runs, and a digit left over from an odd set C run.
    values.push(text.charCodeAt(i) - 32);
    i++;
  }
  const checksum = values.reduce((sum, value, i) => sum + value * Math.max(i, 1), 0) % 103;
  return [...values, checksum, STOP];
}

function widthsToBars(widths) {
  const bars = [];
  let x = 0;
  widths.forEach((width, i) => {
    if (i % 2 === 0) bars.push({ x, width });
    x += width;
  });
  return { bars, modules: x };
}

export function encodeCode128(text) {
  if (typeof text !== 'string' || !text.length) throw new Error('Code 128 data must be a nonempty string');
  const widths = code128Values(text).flatMap(value => [...CODE128[value]].map(Number));
  // Two-module termination bar after the stop pattern is part of the stop symbol here.
  return { type: 'code128', text, ...widthsToBars(widths) };
}

// ---------- EAN-13 ----------

const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
const EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
const invert = pattern => [...pattern].map(b => b === '1' ? '0' : '1').join('');

export function ean13CheckDigit(twelve) {
  const sum = [...twelve].reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 3 : 1), 0);
  return (10 - sum % 10) % 10;
}

export function encodeEAN13(text) {
  if (typeof text !== 'string' || !/^\d{12,13}$/.test(text)) throw new Error('EAN-13 data must be 12 digits, or 13 with a check digit');
  const check = ean13CheckDigit(text.slice(0, 12));
  if (text.length === 13 && Number(text[12]) !== check) throw new Error(`EAN-13 check digit should be ${check}`);
  const digits = text.slice(0, 12) + check;
  const parity = EAN_PARITY[Number(digits[0])];
  let pattern = '101';
  for (let i = 1; i <= 6; i++) pattern += (parity[i - 1] === 'L' ? EAN_L : EAN_G)[Number(digits[i])];
  pattern += '01010';
  for (let i = 7; i <= 12; i++) pattern += invert(EAN_L[Number(digits[i])]);
  pattern += '101';
  const bars = [];
  // Guard bars sit at modules 0–2, 45–49 and 92–94 and extend below the others.
  const guard = x => x < 3 || (x >= 45 && x < 50) || x >= 92;
  for (let x = 0; x < pattern.length;) {
    if (pattern[x] !== '1') { x++; continue; }
    let width = 1;
    while (pattern[x + width] === '1') width++;
    bars.push({ x, width, guard: guard(x) });
    x += width;
  }
  return { type: 'ean13', text: digits, bars, modules: pattern.length };
}

// ---------- Geometry ----------

// Rectangles in module units with the origin at the symbol's lower-left corner,
// quiet zone included. Dark QR modules merge into row runs, and a run directly
// above an identical run extends it, which keeps the native curve small.
export function barcodeRectangles(symbol, { quietZone, barHeightModules = 0, guardExtensionModules = 0 } = {}) {
  if (symbol.type === 'qr') {
    const rects = [];
    let open = new Map();
    // Walk bottom row first so a rectangle grows upward.
    for (let row = symbol.size - 1; row >= 0; row--) {
      const line = symbol.modules[row], next = new Map();
      for (let x = 0; x < line.length;) {
        if (!line[x]) { x++; continue; }
        let width = 1;
        while (line[x + width]) width++;
        const key = `${x}:${width}`;
        const rect = open.get(key);
        if (rect) rect.height++;
        else rects.push({ x: x + quietZone, y: symbol.size - 1 - row + quietZone, width, height: 1 });
        next.set(key, rect ?? rects.at(-1));
        x += width;
      }
      open = next;
    }
    const total = symbol.size + 2 * quietZone;
    return { rects, widthModules: total, heightModules: total };
  }
  const rects = symbol.bars.map(bar => {
    const extend = bar.guard ? guardExtensionModules : 0;
    return { x: bar.x + quietZone, y: guardExtensionModules - extend, width: bar.width, height: barHeightModules + extend };
  });
  return { rects, widthModules: symbol.modules + 2 * quietZone, heightModules: barHeightModules + guardExtensionModules };
}
