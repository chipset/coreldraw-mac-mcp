import { defineTool } from './tool-schema.mjs';
import vm from 'node:vm';
import { documentProperty, documentTools, documentRuntime, documentScript, json } from './document.mjs';
import { editorTools, buildEditorOperation } from './editor.mjs';
import { workflowTools, buildWorkflowOperation } from './workflows.mjs';
import { fileTools, buildFileOperation } from './files.mjs';
import { objectOperationTools, buildObjectOperation } from './object-operations.mjs';
import { pageTools, buildPageOperation } from './pages.mjs';
import { inspectionTools, buildInspectionOperation } from './inspection.mjs';
import { documentLifecycleTools, buildDocumentLifecycleOperation } from './document-lifecycle.mjs';
import { advancedArtworkTools, buildAdvancedArtworkOperation } from './advanced-artwork.mjs';
import { advancedStyleTools, buildAdvancedStyleOperation } from './advanced-style.mjs';
import { printProductionTools, buildPrintProductionOperation } from './print-production.mjs';
import { objectLabelTools, buildObjectLabelOperation } from './object-labels.mjs';
import { gangSheetTools, buildGangSheetOperation } from './gang-sheet.mjs';
import { barcodeTools, buildBarcodeOperation } from './barcode-tool.mjs';
import { printSettingsTools, buildPrintSettingsOperation } from './print-settings.mjs';
import { fontTools, buildFontOperation } from './fonts.mjs';
import { styleTools, buildStyleOperation } from './styles.mjs';

const coordinate = { type: 'number', minimum: -1000000, maximum: 1000000 };
const dimension = { type: 'number', exclusiveMinimum: 0, maximum: 1000000 };
const position = { x: coordinate, y: coordinate };
const bounds = { ...position, width: dimension, height: dimension };
const makeTool = (name, description, properties = {}, required = [], readOnly = false) => defineTool(name, description, properties, required, { readOnly });

export const tools = [
  makeTool('coreldraw_status', 'Inspect CorelDRAW, Accessibility permission, and the Scripts inspector at the moment of the check. When visible through Accessibility, reports a covering application or a modal dialog. Does not launch or activate CorelDRAW or change its UI.', {}, [], true),
  makeTool('coreldraw_recover_bridge', 'Clear a pending script recovery record after inspecting any affected drawing and quitting CorelDRAW. The native helper refuses while CorelDRAW is running. This does not replay the previous script or start CorelDRAW.'),
  makeTool('coreldraw_prepare_graphtec_job', 'Copy the source page printable artwork and a named closed-curve cut layer to a NEW page with printable Graphtec Type 2 marks and nonprinting cut paths; write a new JSON job for Graphtec Sender. Optional cut order, overcut and weed box/lines are stored in the job (they are cut by the cutter, not drawn in CorelDRAW). Does not contact or move the cutter. Manual four-point panel alignment and matching GP-GL settings are required before sending.', {
    document:documentProperty,outputPath:{type:'string',minLength:1,maxLength:4096},cutLayer:{type:'string',minLength:1,maxLength:255},
    sheetWidthMm:dimension,sheetHeightMm:dimension,lengthMm:{type:'number',minimum:5,maximum:20},thicknessMm:{type:'number',minimum:.3,maximum:1},gapMm:{type:'number',minimum:0,maximum:1000},name:{type:'string',minLength:1,maxLength:200},
    cutOrder:{type:'string',enum:['source','nearest'],description:'source keeps the document order; nearest reduces pen-up travel starting from P1. Weeding is always cut last.'},
    overcutMm:{type:'number',minimum:0,maximum:2,description:'Extra distance cut past the start of each closed path so it fully closes.'},
    weedMarginMm:{type:'number',minimum:0.5,maximum:100,description:'Add a weed box this far outside the artwork. Must stay 6 mm clear of the marks: at most gap minus mark length minus half the mark thickness minus 6 (3.75 mm with defaults).'},
    weedLines:{type:'boolean',description:'Also cut straight weed lines through full-width gaps between designs. Requires weedMarginMm.'},
  },['document','outputPath']),
  makeTool('coreldraw_preflight_graphtec_job', 'Validate a saved Graphtec job and its quantized GP-GL plot bounds at the selected panel step. Reads only the local job file. Reports geometry and rounding evidence, without contacting the cutter.', {
    path: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^/' },
    stepMm: { type: 'number', enum: [0.1, 0.05, 0.025, 0.01] },
  }, ['path'], true),
  ...documentTools,
  ...documentLifecycleTools,
  ...objectLabelTools,
  ...gangSheetTools,
  makeTool('coreldraw_inspect_document', 'Read bounded document metadata, page size, units and object counts. An omitted selector reads the active document.', { document: documentProperty }, [], true),
  makeTool('coreldraw_create_document', 'Create a new named CorelDRAW document with a single page measured in millimeters (Corel unit enum 3). Returns its selector.', {
    name: { type: 'string', minLength: 1, maxLength: 200 }, width: dimension, height: dimension,
  }, ['name', 'width', 'height']),
  makeTool('coreldraw_create_rectangle', 'Create a rectangle on the target document active layer. x/y are lower-left coordinates in document units.', { document: documentProperty, ...bounds }, ['x', 'y', 'width', 'height']),
  makeTool('coreldraw_create_ellipse', 'Create an ellipse on the target document active layer. x/y are lower-left bounds in document units.', { document: documentProperty, ...bounds }, ['x', 'y', 'width', 'height']),
  makeTool('coreldraw_create_text', 'Create artistic text on the target document active layer at x/y in document units.', {
    document: documentProperty, ...position, text: { type: 'string', minLength: 1, maxLength: 10000 },
  }, ['x', 'y', 'text']),
  makeTool('coreldraw_run_javascript', 'Run trusted local JavaScript inside CorelDRAW with host. code is a function body returning JSON. Full native escape hatch: can modify any document or save paths; structured tool target/undo restrictions do not apply. No automatic retries after timeout.', {
    code: { type: 'string', minLength: 1, maxLength: 100000 },
  }, ['code']),
  ...[...editorTools, ...fileTools, ...workflowTools, ...objectOperationTools, ...pageTools, ...inspectionTools,
    ...advancedArtworkTools, ...advancedStyleTools, ...printProductionTools, ...barcodeTools, ...printSettingsTools, ...fontTools, ...styleTools]
    .map(tool => ({...tool,inputSchema:{...tool.inputSchema,properties:{document:documentProperty,...tool.inputSchema.properties}}})),
];

export function validateSchema(rule, value, key = 'arguments') {
  if (rule.anyOf) {
    let matched = false;
    for (const variant of rule.anyOf) { try { validateSchema(variant, value, key); matched = true; break; } catch {} }
    if (!matched) throw new Error(`${key} does not match an allowed schema`);
  }
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (type === 'number' && !Number.isFinite(value)) throw new Error(`${key} must be a finite number`);
  if (rule.type) {
    const allowed = Array.isArray(rule.type) ? rule.type : [rule.type];
    const matches = allowed.some(expected => expected === type || expected === 'integer' && Number.isInteger(value) || expected === 'number' && type === 'number');
    if (!matches) throw new Error(`${key} must be ${allowed.map(expected => /^[aeiou]/.test(expected) ? 'an ' + expected : 'a ' + expected).join(' or ')}`);
  }
  if (rule.enum && !rule.enum.includes(value)) throw new Error(`${key} must be one of ${rule.enum.join(', ')}`);
  if (rule.const !== undefined && value !== rule.const) throw new Error(`${key} has an unsupported value`);
  if (rule.minimum !== undefined && value < rule.minimum || rule.maximum !== undefined && value > rule.maximum || rule.exclusiveMinimum !== undefined && value <= rule.exclusiveMinimum || rule.exclusiveMaximum !== undefined && value >= rule.exclusiveMaximum) throw new Error(`${key} is outside the supported range`);
  if (type === 'string') {
    if (rule.minLength !== undefined && value.length < rule.minLength || rule.maxLength !== undefined && value.length > rule.maxLength) throw new Error(`${key} has an invalid length`);
    if (rule.pattern && !(new RegExp(rule.pattern)).test(value)) throw new Error(`${key} has an invalid format`);
  }
  if (type === 'number' && rule.multipleOf && Math.abs(value / rule.multipleOf - Math.round(value / rule.multipleOf)) > 1e-8) throw new Error(`${key} must be a multiple of ${rule.multipleOf}`);
  if (type === 'array') {
    if (rule.minItems !== undefined && value.length < rule.minItems || rule.maxItems !== undefined && value.length > rule.maxItems) throw new Error(`${key} has an invalid item count`);
    if (rule.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) throw new Error(`${key} contains duplicate items`);
    value.forEach((item, i) => validateSchema(rule.items || {}, item, `${key}[${i}]`));
  }
  if (type === 'object') {
    for (const required of rule.required || []) if (!Object.hasOwn(value, required)) throw new Error(`Missing argument: ${key}.${required}`);
    for (const [property, item] of Object.entries(value)) {
      if (rule.properties && Object.hasOwn(rule.properties, property)) validateSchema(rule.properties[property], item, `${key}.${property}`);
      else if (rule.additionalProperties === false) throw new Error(`Unknown argument: ${key}.${property}`);
      else if (rule.additionalProperties && typeof rule.additionalProperties === 'object') validateSchema(rule.additionalProperties, item, `${key}.${property}`);
    }
  }
}

export async function buildOperation(name, args = {}) {
  const tool = tools.find(item => item.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  validateSchema(tool.inputSchema, args);
  switch (name) {
    case 'coreldraw_prepare_graphtec_job': return {graphtec:args};
    case 'coreldraw_preflight_graphtec_job': return {graphtecPreflight:args};
    case 'coreldraw_status': return { status: true };
    case 'coreldraw_recover_bridge': return { recovery: true };
    case 'coreldraw_list_documents': return {code: documentRuntime + `var out=[];if(host.Documents.Count>100)throw new Error('Document count exceeds 100');for(var i=1;i<=host.Documents.Count;i++)out.push(describeDocument(host.Documents.Item(i)));return {documentCount:host.Documents.Count,documents:out};`};
    case 'coreldraw_inspect_document': return { code: !args.document ? documentRuntime + `if(host.Documents.Count<1)return {documentCount:0,activeDocument:null};return {documentCount:host.Documents.Count,activeDocument:describeDocument(host.ActiveDocument)};` : documentScript(args, 'return {documentCount:host.Documents.Count,document:describeDocument(doc)};') };
    case 'coreldraw_create_document': return { code: documentRuntime + `
      var options=host.CreateStructCreateOptions();options.Name=${json(args.name)};
      var doc=host.CreateDocumentEx(options);doc.Unit=3;doc.ActivePage.SetSize(${args.width},${args.height});
      return {document:describeDocument(doc),name:doc.Name,unit:doc.Unit,width:doc.ActivePage.SizeWidth,height:doc.ActivePage.SizeHeight};` };
    case 'coreldraw_create_rectangle': return {label:'MCP rectangle',code:documentScript(args,`var shape=layer.CreateRectangle2(args.x,args.y,args.width,args.height);return describeShape(shape);`,{mutates:true,label:'MCP rectangle'})};
    case 'coreldraw_create_ellipse': return {label:'MCP ellipse',code:documentScript(args,`var shape=layer.CreateEllipse(args.x,args.y+args.height,args.x+args.width,args.y);return describeShape(shape);`,{mutates:true,label:'MCP ellipse'})};
    case 'coreldraw_create_text': return {label:'MCP text',code:documentScript(args,`var shape=layer.CreateArtisticText(args.x,args.y,args.text);return describeShape(shape);`,{mutates:true,label:'MCP text'})};
    case 'coreldraw_run_javascript': {
      try { new vm.Script(`(function(){\n${args.code}\n})`); }
      catch (error) { throw new Error(`Invalid JavaScript: ${error.message}`); }
      return { code: args.code };
    }
  }
  const lifecycleOperation = await buildDocumentLifecycleOperation(name, args);
  if (lifecycleOperation) return lifecycleOperation;
  const labelOperation = buildObjectLabelOperation(name, args);
  if (labelOperation) return labelOperation;
  let operation = buildEditorOperation(name,args) || buildWorkflowOperation(name,args) || buildObjectOperation(name,args)
    || buildPageOperation(name,args) || buildInspectionOperation(name,args) || buildAdvancedArtworkOperation(name,args)
    || buildAdvancedStyleOperation(name,args) || buildPrintProductionOperation(name,args) || buildGangSheetOperation(name)
    || buildBarcodeOperation(name,args) || buildPrintSettingsOperation(name,args) || buildFontOperation(name,args)
    || buildStyleOperation(name,args);
  if (!operation) operation = await buildFileOperation(name,args);
  if (!operation) throw new Error(`Tool is not implemented: ${name}`);
  // A builder may return derived arguments (such as barcode geometry) for the native script.
  return {...operation,code:documentScript(operation.args??args,operation.body,{mutates:operation.mutates,label:operation.label})};
}
