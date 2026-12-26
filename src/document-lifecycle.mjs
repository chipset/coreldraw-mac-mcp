import { access, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { documentProperty, documentRuntime, json } from './document.mjs';

const explicitDocument = { ...documentProperty, pattern: '^(?:path:/.+|name:.+)$',
  description: 'Exact document ID returned by list_documents.' };
const existingDocument = { ...explicitDocument, pattern: '^path:/.*\\.[Cc][Dd][Rr]$',
  description: 'Exact path: document ID of an existing CDR returned by list_documents.' };
const target = { document: explicitDocument };
const filePath = { type: 'string', minLength: 1, maxLength: 4096 };
const tool = (suffix, description, properties) => ({
  name: `coreldraw_${suffix}`, description,
  inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
});

export const documentLifecycleTools = [
  tool('open_document', 'Open a regular local CDR at an absolute path. Activates the existing window if that exact file is already open.', { path: filePath }),
  tool('activate_document', 'Activate an open drawing by its exact document ID and verify the active document afterward.', target),
  tool('close_document', 'Close the exact open drawing only if CorelDRAW reports no unsaved changes. No changes are discarded.', target),
  tool('save_document', 'Save the exact open drawing in place to its existing CDR. Verifies the document identity, clean state and file. Use save_as for a new destination.', { document: existingDocument }),
  tool('undo', 'Request one native Undo step on the exact drawing. Returns document metadata before and after the call. Does not certify which edit was reversed.', target),
  tool('redo', 'Request one native Redo step on the exact drawing. Returns document metadata before and after the call. Does not certify which edit was repeated.', target),
];

const lifecycleRuntime = `
function lifecycleIdentity(document){
  var full=String(document.FullFileName||'');
  return full?'path:'+full:'name:'+String(document.Name||'');
}
function activateLifecycleTarget(document){
  var expected=lifecycleIdentity(document);
  document.Activate();
  if(!host.ActiveDocument||lifecycleIdentity(host.ActiveDocument)!==expected)throw new Error('Document activation mismatch; no document operation was dispatched');
}
function readDirty(document){
  var dirty=document.Dirty;
  if(dirty!==true&&dirty!==false&&dirty!==0&&dirty!==1)throw new Error('CorelDRAW did not expose the document modified state');
  return dirty===true||dirty===1;
}
`;

function lifecycleScript(args, body, { resolveTarget = true } = {}) {
  return documentRuntime + lifecycleRuntime + `
var args=${json(args)};
${resolveTarget ? `var doc=resolveDocument(args.document,true);
if(lifecycleIdentity(doc)!==args.document)throw new Error('Use the exact document ID returned by list_documents');` : ''}
${body}`;
}

async function requireRegularCdr(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || !/\.cdr$/i.test(path)) {
    throw new Error('Document requires an absolute local .cdr path');
  }
  const info = await lstat(path);
  if (!info.isFile() || info.size === 0) throw new Error('Document must be a nonempty regular CDR file; symbolic links are not accepted');
  await access(path, constants.R_OK);
}

const openDocument = `
var doc=null;
var before=host.Documents.Count;
if(before>100)throw new Error('Document count exceeds 100');
for(var i=1;i<=before;i++){
  var candidate=collectionItem(host.Documents,i), candidatePath=String(candidate.FullFileName||'');
  if(candidatePath===args.path||candidatePath===args.canonicalPath){
    if(doc)throw new Error('Multiple open documents match the requested path');
    doc=candidate;
  }
}
if(doc){
  activateLifecycleTarget(doc);
  return {document:describeDocument(doc),opened:false,alreadyOpen:true};
}
doc=host.OpenDocument(args.canonicalPath);
var actual=doc?String(doc.FullFileName||''):'';
if((actual!==args.path&&actual!==args.canonicalPath)||host.Documents.Count!==before+1)throw new Error('Open not verified: native document identity or count differs; inspect the open drawings before retrying');
activateLifecycleTarget(doc);
return {document:describeDocument(doc),opened:true,alreadyOpen:false};`;

const closeDocument = `
var before=host.Documents.Count;
if(before>100)throw new Error('Document count exceeds 100');
if(readDirty(doc))throw new Error('Drawing has unsaved changes; save it or close it in CorelDRAW');
doc.Close();
if(host.Documents.Count!==before-1)throw new Error('Close not verified: open document count differs; inspect the open drawings before retrying');
for(var i=1;i<=host.Documents.Count;i++){
  if(lifecycleIdentity(collectionItem(host.Documents,i))===args.document)throw new Error('Close not verified: the target drawing is still open');
}
return {documentId:args.document,closed:true,documentCount:host.Documents.Count};`;

const saveDocument = `
activateLifecycleTarget(doc);
var previousFullFileName=String(doc.FullFileName||''), sourceDocument=describeDocument(doc);
var shapeCountBefore=doc.ActivePage.Shapes.Count;
var dirtyBefore=readDirty(doc);
if(dirtyBefore)doc.Save();
var dirtyAfter=readDirty(doc);
if(dirtyAfter)throw new Error('Save not verified: the document still has unsaved changes');
if(lifecycleIdentity(doc)!==args.document)throw new Error('Save not verified: the document changed its file association');
return {path:previousFullFileName,fullFileName:String(doc.FullFileName||''),previousFullFileName:previousFullFileName,
  sourceDocument:sourceDocument,document:describeDocument(doc),shapeCountBefore:shapeCountBefore,shapeCountAfter:doc.ActivePage.Shapes.Count,
  dirtyBefore:dirtyBefore,dirtyAfter:dirtyAfter,saved:dirtyBefore,alreadySaved:!dirtyBefore};`;

export async function buildDocumentLifecycleOperation(name, args = {}) {
  if (!documentLifecycleTools.some(definition => definition.name === name)) return null;
  if (name === 'coreldraw_open_document') {
    await requireRegularCdr(args.path);
    const canonicalPath = await realpath(args.path);
    return { code: lifecycleScript({ path: args.path, canonicalPath }, openDocument, { resolveTarget: false }) };
  }
  if (typeof args.document !== 'string' || !/^(?:path:\/.+|name:.+)$/.test(args.document)) {
    throw new Error('An exact document ID from list_documents is required');
  }
  if (name === 'coreldraw_close_document') return { code: lifecycleScript(args, closeDocument) };
  if (name === 'coreldraw_activate_document') {
    return { code: lifecycleScript(args, 'activateLifecycleTarget(doc);return {document:describeDocument(doc),activated:true};') };
  }
  if (name === 'coreldraw_save_document') {
    if (!args.document.startsWith('path:')) throw new Error('Save in place requires an existing CDR; use save_as for a new document');
    const savePath = args.document.slice(5);
    await requireRegularCdr(savePath);
    return { code: lifecycleScript(args, saveDocument), savePath, saveInPlace: true, expectedDocument: args.document };
  }
  const method = name === 'coreldraw_undo' ? 'Undo' : 'Redo';
  return { code: lifecycleScript(args, `
activateLifecycleTarget(doc);
var before=describeDocument(doc);
doc.${method}(1);
if(lifecycleIdentity(doc)!==args.document)throw new Error('Document identity changed after history operation; inspect the drawing');
return {action:${json(method.toLowerCase())},dispatched:true,before:before,document:describeDocument(doc)};`) };
}
