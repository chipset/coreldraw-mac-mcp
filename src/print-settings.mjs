import { defineTool } from './tool-schema.mjs';
import { documentProperty } from './document.mjs';

// This module reads and changes a document's print settings. It never prints:
// no native body here calls PrintOut, and a test enforces that.

const getName = 'coreldraw_get_print_settings';
const setName = 'coreldraw_set_print_settings';
const pageRange = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*$' };
const flag = { type: 'boolean' };

// PrnPrintRange values from the CorelDRAW type library.
export const printRanges = { document: 0, current: 1, selection: 2, pages: 3 };

export const printSettingsTools = [
  defineTool(getName, 'Read the print settings of one document: printer, available printers, copies, page range, paper, tiling and printer marks. Never prints. Scripts cannot read the print scale or fit-to-page choice on the Mac, so the result says to check that in the Print dialog.', {
    document: documentProperty,
  }, [], { readOnly: true }),
  defineTool(setName, 'Change the print settings of one document, read them back and fail if any value did not stick. Never prints; print from CorelDRAW yourself. The print-and-cut preset prints only the given page, one copy, with tiling, crop marks, registration marks, mirror and invert off, so the cutter registration marks stay where the job expects them. Scripts cannot set the print scale on the Mac: choose "As in document" (100%) in the Print dialog before printing a print-and-cut page.', {
    document: documentProperty,
    preset: { type: 'string', enum: ['print-and-cut'], description: 'Needs page.' },
    page: { type: 'integer', minimum: 1, maximum: 100000, description: 'Page to print with the print-and-cut preset.' },
    printer: { type: 'string', minLength: 1, maxLength: 500, description: 'Exact printer name, as listed by coreldraw_get_print_settings.' },
    copies: { type: 'integer', minimum: 1, maximum: 999 },
    collate: flag,
    printRange: { type: 'string', enum: Object.keys(printRanges) },
    pageRange: { ...pageRange, description: 'Pages such as 1,3-5. Needed when printRange is pages.' },
    tiledPages: flag, cropMarks: flag, registrationMarks: flag,
  }, ['document'], { destructive: false }),
];

// Shared by both tools: turns native settings into plain values.
const readSettings = `
var ranges=args.ranges;
function value(read){try{var v=read();return v===undefined?null:v;}catch(e){return null;}}
function readSettings(){
  var ps=doc.PrintSettings;
  if(!ps)throw new Error('Print settings are unavailable for this document');
  var printers=[],list=value(function(){return host.Printers;});
  var listed=list?Math.min(value(function(){return list.Count;})||0,50):0;
  for(var i=1;i<=listed;i++){var p=list.Item(i);printers.push({name:String(p.Name),description:String(value(function(){return p.Description;})||''),ready:value(function(){return p.Ready;}),colorEnabled:value(function(){return p.ColorEnabled;})});}
  var printer=value(function(){return ps.Printer;});
  var range=value(function(){return ps.PrintRange;}),rangeName=null;
  for(var k in ranges)if(ranges[k]===range)rangeName=k;
  var layout=value(function(){return ps.Layout;}),prepress=value(function(){return ps.Prepress;}),options=value(function(){return ps.Options;});
  return {
    printer:printer?String(value(function(){return printer.Name;})||''):null,
    printers:printers,printerCount:list?value(function(){return list.Count;}):null,
    copies:value(function(){return ps.Copies;}),collate:value(function(){return ps.Collate;}),
    printRange:rangeName,printRangeValue:range,pageRange:value(function(){return String(ps.PageRange);}),
    paper:{size:value(function(){return ps.PaperSize;}),orientation:value(function(){return ps.PaperOrientation;}),widthMm:value(function(){return ps.PaperWidth;}),heightMm:value(function(){return ps.PaperHeight;})},
    printToFile:value(function(){return ps.PrintToFile;}),
    tiledPages:layout?value(function(){return layout.PrintTiledPages;}):null,
    cropMarks:prepress?value(function(){return prepress.CropMarks;}):null,
    registrationMarks:prepress?value(function(){return prepress.RegistrationMarks;}):null,
    mirror:prepress?value(function(){return prepress.Mirror;}):null,
    invert:prepress?value(function(){return prepress.Invert;}):null,
    colorMode:options?value(function(){return options.ColorMode;}):null,
    scale:{readable:false,note:'Print scale and fit-to-page are not exposed to scripts on the Mac. Check "As in document" (100%) in the Print dialog.'}
  };
}`;

const getBody = `${readSettings}
return {document:describeDocument(doc),printSettings:readSettings()};`;

const setBody = `${readSettings}
var ps=doc.PrintSettings,want=args.settings,before=readSettings();
if(want.printer!==undefined){
  var list=host.Printers,match=null;
  for(var i=1;i<=list.Count;i++){var p=list.Item(i);if(String(p.Name)===want.printer)match=p;}
  if(!match)throw new Error('Printer not found: '+want.printer);
  ps.Printer=match;
}
if(want.copies!==undefined)ps.Copies=want.copies;
if(want.collate!==undefined)ps.Collate=want.collate;
if(want.pageRange!==undefined)ps.PageRange=want.pageRange;
if(want.printRange!==undefined)ps.PrintRange=ranges[want.printRange];
if(want.tiledPages!==undefined)ps.Layout.PrintTiledPages=want.tiledPages;
var pre=ps.Prepress;
if(want.cropMarks!==undefined)pre.CropMarks=want.cropMarks;
if(want.registrationMarks!==undefined)pre.RegistrationMarks=want.registrationMarks;
if(want.mirror!==undefined)pre.Mirror=want.mirror;
if(want.invert!==undefined)pre.Invert=want.invert;
var after=readSettings(),mismatched=[];
for(var key in want)if(after[key]!==want[key])mismatched.push(key+' is '+JSON.stringify(after[key])+', expected '+JSON.stringify(want[key]));
if(mismatched.length)throw new Error('Print settings did not stick: '+mismatched.join('; '));
return {document:describeDocument(doc),before:before,printSettings:after,printed:false};`;

export function buildPrintSettingsOperation(name, args) {
  if (name === getName) return { mutates: false, label: 'Read print settings', args: { ...args, ranges: printRanges }, body: getBody, timeoutSeconds: 90 };
  if (name !== setName) return null;
  const { document, preset, page, ...requested } = args;
  if (preset === undefined && page !== undefined) throw new Error('page is used only with the print-and-cut preset');
  const settings = preset === 'print-and-cut'
    ? { printRange: 'pages', pageRange: String(page ?? fail('The print-and-cut preset needs page')), copies: 1,
        tiledPages: false, cropMarks: false, registrationMarks: false, mirror: false, invert: false }
    : {};
  for (const [key, value] of Object.entries(requested)) {
    if (preset && key in settings && settings[key] !== value) throw new Error(`${key} conflicts with the print-and-cut preset`);
    settings[key] = value;
  }
  if (!Object.keys(settings).length) throw new Error('Give a preset or at least one setting to change');
  if ((settings.printRange === 'pages') !== (settings.pageRange !== undefined)) throw new Error('pageRange is needed exactly when printRange is pages');
  return { mutates: true, label: 'MCP print settings', args: { document, settings, ranges: printRanges }, body: setBody, timeoutSeconds: 90 };
}

function fail(message) { throw new Error(message); }
