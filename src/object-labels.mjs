import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { documentProperty, documentScript } from './document.mjs';

const maxLabels = 200;
const maxManifestBytes = 512 * 1024;
const version = 2;
const format = 'coreldraw-object-labels';
const millimetersPerUnit = { 1: 25.4, 3: 1, 4: 10, 14: 25.4 / 72 };
const id = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const name = { type: 'string', minLength: 1, maxLength: 255 };
const common = {
  document: { ...documentProperty, description: 'Exact path: selector for a saved, clean CDR.' },
  manifestPath: { type: 'string', minLength: 1, maxLength: 4096 },
};

const tool = (suffix, description, properties, required, readOnly = false) => ({
  name: 'coreldraw_' + suffix,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: false },
});

export const objectLabelTools = [
  tool('save_object_labels', 'Create a new local JSON manifest for labels on one page of a saved, clean CDR. Supply namedShapes or textFields from scene creation as labels. An optional groupId preserves the source group for personalization. Reopening the unchanged CDR can resolve fresh StaticIDs. Ambiguity, file changes and unavailable evidence fail safely.', {
    ...common,
    pageIndex: { type: 'integer', minimum: 1, maximum: 2147483647 },
    groupId: id,
    labels: { type: 'array', minItems: 1, maxItems: maxLabels, items: {
      type: 'object', properties: { name, shapeId: id }, required: ['name', 'shapeId'], additionalProperties: false,
    } },
  }, ['document', 'manifestPath', 'labels']),
  tool('resolve_object_labels', 'Resolve labels against the exact unchanged, clean saved CDR and recorded page. Returns current namedShapes, textFields and the source groupId if recorded. Activate the returned page before passing IDs to an active-page tool. Does not change the drawing or files.', common, ['document', 'manifestPath'], true),
];

export function buildObjectLabelOperation(name, args) {
  if (name === 'coreldraw_save_object_labels') return { objectLabels: { ...args, mode: 'save' } };
  if (name === 'coreldraw_resolve_object_labels') return { objectLabels: { ...args, mode: 'resolve' } };
  return null;
}

const snapshotBody = `
function read(o,key){try{return o?o[key]:null;}catch(e){return null;}}
function numberField(value){
  if(typeof value!=='number'||!isFinite(value))throw new Error('Native object geometry or document unit unavailable');
  return value;
}
function stringField(value,max){
  if(typeof value!=='string'||value.length>max)throw new Error('Native text metadata unavailable or size bound exceeded');
  return value;
}
function count(collection){
  var n=read(collection,'Count');
  if(typeof n!=='number'||!isFinite(n)||n<0||Math.floor(n)!==n)throw new Error('Native shape collection unavailable');
  return n;
}
function checkDocument(){
  var dirty=read(doc,'Dirty');
  if(dirty!==false&&dirty!==0)throw new Error('Save the CDR first; clean document state was not verified');
  if(String(read(doc,'FullFileName')||'')!==args.document.slice(5))throw new Error('Native document does not match the exact saved CDR path');
}
checkDocument();
if(args.pageIndex!==undefined){
  if(args.pageIndex>count(doc.Pages))throw new Error('Manifest page does not exist');
  page=doc.Pages.Item(args.pageIndex);
}
var pageIndex=numberField(read(page,'Index')), records=[], bytes=0;
if(pageIndex<1||Math.floor(pageIndex)!==pageIndex||(args.pageIndex!==undefined&&args.pageIndex!==pageIndex))throw new Error('Page index cannot be verified');
function collect(collection,parent,depth){
  var n=count(collection);
  if(n>0&&depth>30)throw new Error('Object label group depth exceeds 30');
  for(var i=1;i<=n;i++){
    if(records.length>=1000)throw new Error('Object label scan exceeds 1000 objects');
    var shape=collection.Item(i), id=numberField(read(shape,'StaticID')), type=numberField(read(shape,'Type'));
    var shapeLayer=read(read(shape,'Layer'),'Name'), name=read(shape,'Name'), rotation=read(shape,'RotationAngle');
    var descriptor=[type,numberField(read(shape,'LeftX')),numberField(read(shape,'BottomY')),numberField(read(shape,'SizeWidth')),numberField(read(shape,'SizeHeight')),
      stringField(shapeLayer,1000),typeof name==='string'?stringField(name,1000):null,typeof rotation==='number'?numberField(rotation):null];
    if(type===6)descriptor.push(stringField(read(read(read(shape,'Text'),'Story'),'Text'),10000));
    var index=records.length, record=[id,parent,i,descriptor];
    bytes+=JSON.stringify(record).length*3+1;
    if(bytes>196608)throw new Error('Object label scan exceeds native response budget');
    records.push(record);
    if(type===7)collect(read(shape,'Shapes'),index,depth+1);
  }
}
collect(read(page,'Shapes'),-1,0);
checkDocument();
return {page:{index:pageIndex,name:stringField(read(page,'Name'),1000),unit:numberField(read(doc,'Unit'))},records:records};
`;

function localPath(value, extension) {
  if (typeof value !== 'string' || !isAbsolute(value) || resolve(value) !== value ||
      value.includes('\0') || extname(value).toLowerCase() !== extension) {
    throw new Error('Expected a normalized absolute ' + extension + ' path');
  }
  return value;
}

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isId = value => Number.isSafeInteger(value) && value > 0;
const stamp = ({ dev, ino, size, mtimeNs, ctimeNs }) => [dev, ino, size, mtimeNs, ctimeNs].join(':');
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function readFingerprint(path, signal) {
  const file = await open(path, readFlags);
  try {
    const initial = await file.stat({ bigint: true });
    if (!initial.isFile() || initial.size < 12n || initial.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Saved CDR must be a nonempty regular file');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, end: Number(initial.size) - 1, signal })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    const identity = stamp(initial);
    if (BigInt(bytes) !== initial.size || stamp(await file.stat({ bigint: true })) !== identity ||
        stamp(await lstat(path, { bigint: true })) !== identity) {
      throw new Error('Saved CDR changed during label verification');
    }
    return { sha256: hash.digest('hex'), identity };
  } finally {
    await file.close();
  }
}

async function readManifest(path) {
  const file = await open(path, readFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 2 || info.size > maxManifestBytes) throw new Error('Invalid object-label manifest size or type');
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw new Error('Object-label manifest changed while reading');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

async function publishManifest(path, manifest, signal) {
  const bytes = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(bytes) > maxManifestBytes) throw new Error('Object-label manifest exceeds size bound');
  const directory = await mkdtemp(join(dirname(path), '.corel-labels-'));
  try {
    const staging = join(directory, 'manifest.json');
    await writeFile(staging, bytes, { flag: 'wx', mode: 0o600, flush: true, signal });
    signal?.throwIfAborted();
    try {
      await link(staging, path);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Object-label manifest already exists; choose a new path');
      throw error;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function validateLabels(labels) {
  if (!Array.isArray(labels) || labels.length < 1 || labels.length > maxLabels) throw new Error('Invalid object labels');
  const names = new Set();
  for (const label of labels) {
    const name = label?.name;
    if (typeof name !== 'string' || name !== name.trim() || !name || name.length > 255 || names.has(name)) {
      throw new Error('Object label names must be nonempty, trimmed, bounded and unique');
    }
    names.add(name);
  }
}

function inspectSnapshot(snapshot, manifestVersion) {
  if (!isId(snapshot?.page?.index) || typeof snapshot.page.name !== 'string' || !Number.isFinite(snapshot.page.unit) ||
      !Array.isArray(snapshot.records) || snapshot.records.length > 1000) throw new Error('Invalid native object-label snapshot');
  const usesPhysicalGeometry = manifestVersion === version;
  const scale = millimetersPerUnit[snapshot.page.unit];
  if (usesPhysicalGeometry && !scale) throw new Error('Unsupported document unit for object labels');
  const page = usesPhysicalGeometry ? { index: snapshot.page.index, name: snapshot.page.name } : snapshot.page;
  const byId = new Map();
  const byPath = new Map();
  const roots = [];
  const nodes = snapshot.records.map(([id, parentIndex, ordinal, descriptor], index) => {
    if (!isId(id) || byId.has(id) || !Number.isInteger(parentIndex) || parentIndex < -1 || parentIndex >= index ||
        !isId(ordinal) || !Array.isArray(descriptor) || descriptor.length < 8 || !Number.isInteger(descriptor[0])) throw new Error('Invalid native object-label record');
    const normalized = descriptor.slice();
    if (usesPhysicalGeometry) {
      // Use 0.00001 mm increments so display-unit conversions do not change a fingerprint.
      for (let axis = 1; axis <= 4; axis++) {
        const ticks = Math.round(descriptor[axis] * scale * 100_000);
        if (!Number.isFinite(descriptor[axis]) || !Number.isSafeInteger(ticks)) throw new Error('Invalid physical object-label bounds');
        normalized[axis] = ticks;
      }
    }
    const node = { id, parentIndex, ordinal, descriptor: normalized, children: [] };
    byId.set(id, node);
    return node;
  });
  for (const node of nodes) {
    const parent = nodes[node.parentIndex];
    if (parent && parent.descriptor[0] !== 7) throw new Error('Invalid native group hierarchy');
    const siblings = parent?.children ?? roots;
    if (node.ordinal !== siblings.length + 1) throw new Error('Unverified native object order');
    node.path = [...(parent?.path ?? []), node.ordinal];
    siblings.push(node);
    byPath.set(node.path.join('.'), node);
  }
  for (const node of nodes.toReversed()) node.fingerprint = fingerprint([node.descriptor, node.children.map(child => child.fingerprint)]);
  return { page, nodes, roots, byId, byPath };
}

function assertUnique(node, index) {
  for (let current = node; current;) {
    const parent = index.nodes[current.parentIndex];
    const siblings = parent?.children ?? index.roots;
    if (siblings.some(sibling => sibling !== current && sibling.fingerprint === current.fingerprint)) {
      throw new Error('Object or containing group has an ambiguous structural match');
    }
    current = parent;
  }
}

function findAddress(index, address) {
  if (!address || !Array.isArray(address.path) || !address.path.length ||
      address.path.length > 31 || !address.path.every(isId) || !isDigest(address.fingerprint)) {
    throw new Error('Invalid manifest object address');
  }
  const node = index.byPath.get(address.path.join('.'));
  if (!node || node.fingerprint !== address.fingerprint) throw new Error('Object-label address no longer matches the native artwork');
  assertUnique(node, index);
  return node;
}

const addressFor = ({ path, fingerprint }) => ({ path, fingerprint });
const isDescendant = (node, group) => node.path.length > group.path.length &&
  group.path.every((step, index) => node.path[index] === step);

export async function runObjectLabelOperation(bridge, args, { signal } = {}) {
  if (args.mode !== 'save' && args.mode !== 'resolve') throw new Error('Invalid object-label operation');
  if (typeof args.document !== 'string' || !args.document.startsWith('path:')) {
    throw new Error('Object labels require an exact saved CDR path: selector');
  }
  const documentPath = localPath(args.document.slice(5), '.cdr');
  const manifestPath = localPath(args.manifestPath, '.json');
  const saving = args.mode === 'save';
  const manifest = saving ? null : await readManifest(manifestPath);
  const labels = saving ? args.labels : manifest?.labels;
  validateLabels(labels);
  if (saving) {
    if (new Set(labels.map(label => label.shapeId)).size !== labels.length || !labels.every(label => isId(label.shapeId))) {
      throw new Error('Each label requires a different valid native shape ID');
    }
    try {
      await lstat(manifestPath);
      throw new Error('Object-label manifest already exists; choose a new path');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  } else if (manifest.format !== format || ![1, version].includes(manifest.version) || manifest.document !== args.document ||
      !isDigest(manifest.sha256) || !isId(manifest.page?.index)) {
    throw new Error('Object-label manifest does not belong to the exact requested CDR');
  }

  const witness = await readFingerprint(documentPath, signal);
  if (manifest && manifest.sha256 !== witness.sha256) throw new Error('The saved CDR changed since labeling; create a fresh manifest');
  const pageIndex = saving ? args.pageIndex : manifest.page.index;
  const script = documentScript({ document: args.document, pageIndex }, snapshotBody);
  const snapshot = await bridge.run(script, { signal });
  const index = inspectSnapshot(snapshot, manifest?.version ?? version);
  if (manifest && fingerprint(index.page) !== fingerprint(manifest.page)) throw new Error('Object-label page metadata changed');
  if (pageIndex !== undefined && snapshot.page.index !== pageIndex) throw new Error('Native object-label page did not match the requested page');
  if (stamp(await lstat(documentPath, { bigint: true })) !== witness.identity) throw new Error('Saved CDR changed during label verification');

  const select = id => {
    const node = index.byId.get(id);
    if (!node) throw new Error('Object label shape ' + id + ' was not found on the requested page');
    assertUnique(node, index);
    return node;
  };
  const group = saving
    ? (args.groupId === undefined ? null : select(args.groupId))
    : (manifest.group === null ? null : findAddress(index, manifest.group));
  if (group && group.descriptor[0] !== 7) throw new Error('Object labels require a native group for groupId');
  const entries = labels.map(label => {
    const node = saving ? select(label.shapeId) : findAddress(index, label.address);
    if (group && !isDescendant(node, group)) throw new Error('Labeled shape is outside the source group');
    return { name: label.name, node };
  });
  if (new Set(entries.map(entry => entry.node.id)).size !== entries.length) throw new Error('Labels resolved to duplicate native objects');
  if (saving) await publishManifest(manifestPath, {
    format, version, document: args.document, sha256: witness.sha256, page: index.page,
    group: group ? addressFor(group) : null,
    labels: entries.map(({ name, node }) => ({ name, address: addressFor(node) })),
  }, signal);
  const namedShapes = entries.map(({ name, node }) => ({ name, shapeId: node.id }));
  const textFields = namedShapes.filter((_, i) => entries[i].node.descriptor[0] === 6);
  return { document: args.document, pageIndex: snapshot.page.index, manifestPath, groupId: group?.id ?? null, namedShapes, textFields };
}
