import { lstat, readFile } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { defineTool } from './tool-schema.mjs';
import { documentProperty } from './document.mjs';

// Personalization straight from a spreadsheet export: each CSV row becomes one copy.

const name = 'coreldraw_personalize_from_csv';
const id = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const coordinate = { type: 'number', minimum: -1000000, maximum: 1000000 };
const maxBytes = 5 * 1024 * 1024;
const perBatch = 100;

export const csvTools = [
  defineTool(name, 'Personalize a design from a CSV file: each data row becomes one copy of the source group, with text fields replaced from the matching columns. The first row must be column headers. By default a column fills the text field of the same name; use columns to map field names to other headers. Commas, semicolons and tabs are detected; quoted values may hold commas and line breaks. At most 100 rows per call: use startRow to continue, as nextStartRow in the result shows. Otherwise works like coreldraw_personalize_batch.', {
    document: documentProperty,
    path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute path of a .csv, .tsv or .txt file, UTF-8.' },
    sourceId: id,
    fields: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object', properties: {
      name: { type: 'string', minLength: 1, maxLength: 1000 }, shapeId: id }, required: ['name', 'shapeId'], additionalProperties: false },
      description: 'Text fields (name/shapeId pairs from scene textFields) when CorelDRAW does not keep object names.' },
    columns: { type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: 1000 },
      description: 'Field name to CSV header, for example {"Name": "First name"}.' },
    nameColumn: { type: 'string', minLength: 1, maxLength: 1000, description: 'Column used to name each copy.' },
    startRow: { type: 'integer', minimum: 1, maximum: 1000000, description: 'First data row to use, counting from 1 after the headers.' },
    offsetX: coordinate, offsetY: coordinate,
  }, ['document', 'path', 'sourceId', 'offsetX', 'offsetY'], { destructive: false }),
];

// RFC 4180 parsing with quoted fields, doubled quotes and any line ending.
export function parseCsv(text, delimiter = detectDelimiter(text)) {
  const rows = [];
  let row = [], field = '', quoted = false, i = 0, line = 1, rowLine = 1;
  text = text.replace(/^\uFEFF/, '');
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else { if (c === '\n') line++; field += c; }
      continue;
    }
    if (c === '"' && field === '') quoted = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push({ cells: row, line: rowLine }); row = []; field = ''; line++; rowLine = line;
    } else field += c;
  }
  if (quoted) throw new Error(`CSV has an unclosed quote starting on line ${rowLine}`);
  if (field !== '' || row.length) { row.push(field); rows.push({ cells: row, line: rowLine }); }
  return { delimiter, rows: rows.filter(r => r.cells.some(cell => cell.trim() !== '')) };
}

// Picks the delimiter that splits the header line (outside quotes) the most.
export function detectDelimiter(text) {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const c of text.replace(/^\uFEFF/, '')) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) break;
    else if (!quoted && c in counts) counts[c]++;
  }
  const [best, count] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return count ? best : ',';
}

export function csvRecords(text, { fields, columns, nameColumn, startRow = 1 } = {}) {
  const { delimiter, rows } = parseCsv(text);
  if (rows.length < 2) throw new Error('The CSV needs a header row and at least one data row');
  const headers = rows[0].cells.map(h => h.trim());
  const seen = new Set();
  for (const header of headers) {
    if (header && seen.has(header)) throw new Error(`The CSV has two columns named ${header}`);
    seen.add(header);
  }
  const column = header => {
    const index = headers.indexOf(header);
    if (index < 0) throw new Error(`The CSV has no column named ${header}. Columns: ${headers.join(', ')}`);
    return index;
  };
  // Field name to column index.
  let mapping;
  if (columns) mapping = Object.entries(columns).map(([field, header]) => [field, column(header)]);
  else if (fields) mapping = fields.map(f => f.name).filter(f => headers.includes(f)).map(f => [f, column(f)]);
  else mapping = headers.filter(h => h && h !== nameColumn).map(h => [h, column(h)]);
  if (!mapping.length) throw new Error(`No CSV column matches a text field. Columns: ${headers.join(', ')}. Use columns to map them.`);
  if (fields) {
    const known = new Set(fields.map(f => f.name));
    const unknown = mapping.map(([field]) => field).filter(field => !known.has(field));
    if (unknown.length) throw new Error(`Not in fields: ${unknown.join(', ')}`);
  }
  const nameIndex = nameColumn === undefined ? -1 : column(nameColumn);
  const data = rows.slice(1);
  if (startRow > data.length) throw new Error(`startRow ${startRow} is past the last data row (${data.length})`);
  const chosen = data.slice(startRow - 1, startRow - 1 + perBatch);
  const records = chosen.map(({ cells, line }) => {
    if (cells.length > headers.length && cells.slice(headers.length).some(cell => cell.trim() !== '')) {
      throw new Error(`CSV line ${line} has ${cells.length} values but there are ${headers.length} columns`);
    }
    const record = { replacements: mapping.map(([field, index]) => ({ name: field, text: cells[index] ?? '' })) };
    if (nameIndex >= 0 && cells[nameIndex]?.trim()) record.name = cells[nameIndex].trim().slice(0, 200);
    return record;
  });
  const next = startRow - 1 + chosen.length < data.length ? startRow + chosen.length : null;
  return { records, delimiter, headers, dataRows: data.length, rows: [startRow, startRow + chosen.length - 1], nextStartRow: next,
    mapping: Object.fromEntries(mapping.map(([field, index]) => [field, headers[index]])) };
}

export async function buildCsvOperation(toolName, args, build) {
  if (toolName !== name) return null;
  const { path, columns, nameColumn, startRow, ...rest } = args;
  if (!isAbsolute(path)) throw new Error('CSV path must be absolute');
  if (!['.csv', '.tsv', '.txt'].includes(extname(path).toLowerCase())) throw new Error('CSV path must end in .csv, .tsv or .txt');
  const info = await lstat(path);
  if (!info.isFile()) throw new Error('CSV path must be a regular file; symbolic links are not accepted');
  if (info.size > maxBytes) throw new Error('CSV file is larger than 5 MB');
  const text = await readFile(path, 'utf8');
  const csv = csvRecords(text, { fields: rest.fields, columns, nameColumn, startRow });
  const operation = await build('coreldraw_personalize_batch', { ...rest, records: csv.records });
  const { records, ...summary } = csv;
  return { ...operation, finish: async result => ({ ...(operation.finish ? await operation.finish(result) : result),
    csv: { path, ...summary, delimiter: { ',': 'comma', ';': 'semicolon', '\t': 'tab' }[summary.delimiter] } }) };
}
