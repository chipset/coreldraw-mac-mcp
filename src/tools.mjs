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
import { fontTools, buildFontOperation, readFontCache } from './fonts.mjs';
import { styleTools, buildStyleOperation } from './styles.mjs';
import { cutContourTools, buildCutContourOperation } from './cut-contour.mjs';
import { bleedTools, buildBleedOperation } from './sticker-bleed.mjs';
import { csvTools, buildCsvOperation } from './csv-personalize.mjs';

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
  makeTool('coreldraw_batch', 'Run up to 50 steps in ONE CorelDRAW call instead of one call each (each call costs several seconds of user-interface work). Each step names another tool and its arguments, exactly as you would call it. Steps run in order; by default the batch stops at the first failing step and reports what completed. Each editing step keeps its own Undo group. Save, export, preview, Graphtec, label manifest, status and recovery tools cannot be batched; call them separately.', {
    steps: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', properties: {
      tool: { type: 'string', minLength: 1, maxLength: 100, description: 'A tool name such as coreldraw_create_rectangle.' },
      arguments: { type: 'object', description: 'That tool\'s arguments.' },
    }, required: ['tool'], additionalProperties: false } },
    stopOnError: { type: 'boolean', description: 'Defaults to true. False continues after native step failures. The batch always stops when further results cannot be recorded safely.' },
  }, ['steps']),
  makeTool('coreldraw_run_javascript', 'Run trusted local JavaScript inside CorelDRAW with host. code is a function body returning JSON. Full native escape hatch: can modify any document or save paths; structured tool target/undo restrictions do not apply. No automatic retries after timeout.', {
    code: { type: 'string', minLength: 1, maxLength: 100000 },
  }, ['code']),
  ...[...editorTools, ...fileTools, ...workflowTools, ...objectOperationTools, ...pageTools, ...inspectionTools,
    ...advancedArtworkTools, ...advancedStyleTools, ...printProductionTools, ...barcodeTools, ...printSettingsTools, ...fontTools, ...styleTools, ...cutContourTools, ...bleedTools, ...csvTools]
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
    case 'coreldraw_batch': return buildBatchOperation(args);
    case 'coreldraw_personalize_from_csv': return buildCsvOperation(name, args, buildOperation);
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
  const fontOperation = await buildFontOperation(name, args);
  // Answered from the font cache without contacting CorelDRAW.
  if (fontOperation?.local) return fontOperation;
  let operation = fontOperation || await buildCutContourOperation(name, args) || buildEditorOperation(name,args) || buildWorkflowOperation(name,args) || buildObjectOperation(name,args)
    || buildPageOperation(name,args) || buildInspectionOperation(name,args) || buildAdvancedArtworkOperation(name,args)
    || buildAdvancedStyleOperation(name,args) || buildPrintProductionOperation(name,args) || buildGangSheetOperation(name)
    || buildBarcodeOperation(name,args) || buildPrintSettingsOperation(name,args)
    || buildStyleOperation(name,args) || buildBleedOperation(name,args);
  if (!operation) operation = await buildFileOperation(name,args);
  if (!operation) throw new Error(`Tool is not implemented: ${name}`);
  if (name === 'coreldraw_production_preflight' && args.checkFonts) {
    const cached = await readFontCache();
    if (cached) operation = { ...operation, args: { ...args, fontInventory: cached.fonts } };
  }
  // A builder may return derived arguments (such as barcode geometry) for the native script.
  return {...operation,code:documentScript(operation.args??args,operation.body,{mutates:operation.mutates,label:operation.label})};
}

// Operation fields that need their own bridge call or local work around it.
const unbatchable = ['graphtec', 'graphtecPreflight', 'status', 'recovery', 'objectLabels', 'savePath', 'exportPath', 'preview', 'local'];

// Serialized into the CorelDRAW script. Reserve space for the native response
// envelope and one final diagnostic if the current step cannot be returned.
function runBatch(actions, stopOnError) {
  var steps = [];
  var remaining = 254 * 1024;
  function fits(text) {
    for (var j = 0; j < text.length; j++) {
      var unit = text.charCodeAt(j);
      if (unit < 128) remaining--;
      else if (unit < 2048) remaining -= 2;
      else if (unit >= 0xd800 && unit <= 0xdbff && j + 1 < text.length &&
               text.charCodeAt(j + 1) >= 0xdc00 && text.charCodeAt(j + 1) <= 0xdfff) {
        remaining -= 4;
        j++;
      } else remaining -= 3;
      if (remaining < 0) return false;
    }
    remaining--; // Comma between entries.
    return true;
  }
  for (var i = 0; i < actions.length; i++) {
    var outcome;
    try {
      var value = actions[i]();
      var failed = value && (value.partial === true || value.status === 'failed' || value.status === 'partial');
      outcome = { ok: !failed, result: value };
      if (failed) outcome.error = String(value.error || 'Step reported incomplete work');
    } catch (error) {
      outcome = { ok: false, error: String(error && error.message || error) };
    }
    try {
      var encoded = JSON.stringify(outcome);
      if (!fits(encoded)) {
        steps.push({ ok: false, truncated: true, executed: true,
          error: 'Step ran but its result exceeded the batch response budget. Inspect the drawing before retrying.' });
        break;
      }
      // Snapshot now so later mutations cannot change a prior step's report.
      steps.push(JSON.parse(encoded));
    } catch (error) {
      steps.push({ ok: false, executed: true,
        error: 'Step ran but its result could not be serialized. Inspect the drawing before retrying.' });
      break;
    }
    if (!outcome.ok && stopOnError) break;
  }
  return { steps: steps };
}

async function buildBatchOperation({ steps, stopOnError = true }) {
  const operations = [];
  for (const [index, step] of steps.entries()) {
    if (step.tool === 'coreldraw_batch') throw new Error(`Step ${index + 1}: a batch cannot contain another batch`);
    let operation;
    try { operation = await buildOperation(step.tool, step.arguments ?? {}); }
    catch (error) { throw new Error(`Step ${index + 1} (${step.tool}): ${error.message}`); }
    const blocked = unbatchable.find(key => operation[key]);
    if (blocked) throw new Error(`Step ${index + 1} (${step.tool}) cannot run in a batch; call it on its own`);
    operations.push(operation);
  }
  // Each step keeps its own function scope, document lookup and Undo group.
  const actions = operations.map(operation => `function(){\n${operation.code}\n}`).join(',\n');
  const code = `return (${runBatch.toString()})([\n${actions}\n], ${stopOnError});`;
  const timeoutSeconds = Math.min(120, Math.max(30, ...operations.map(operation => operation.timeoutSeconds ?? 0)) + 3 * operations.length);
  const finish = async native => {
    const results = [];
    for (const [index, step] of steps.entries()) {
      const outcome = native?.steps?.[index];
      if (!outcome) { results.push({ step: index + 1, tool: step.tool, ok: false, skipped: true }); continue; }
      if (!outcome.ok) {
        results.push({ ...outcome, step: index + 1, tool: step.tool, ok: false });
        continue;
      }
      const finisher = operations[index].finish;
      try {
        const result = finisher ? await finisher(outcome.result) : outcome.result ?? null;
        const failed = result?.partial === true || result?.status === 'failed' || result?.status === 'partial';
        results.push({ step: index + 1, tool: step.tool, ok: !failed, result });
      } catch (error) {
        results.push({ step: index + 1, tool: step.tool, ok: false, executed: true,
          error: 'Result processing failed after execution: ' + error.message });
      }
    }
    const completed = results.filter(result => result.ok).length;
    return { steps: results, completed, total: steps.length, partial: completed !== steps.length };
  };
  return { code, label: 'MCP batch', timeoutSeconds, finish };
}
