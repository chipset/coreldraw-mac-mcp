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
// PrnPlaceType values. 0 prints at 100% (As in document); 1 scales the page to the paper.
export const placements = { 'as-in-document': 0, 'fit-to-page': 1, center: 2 };

export const printSettingsTools = [
  defineTool(getName, 'Read the print settings of one document: printer, available printers, copies, page range, paper, placement (As in document = 100%, or Fit to page), tiling and printer marks. Also checks whether the page fits on the paper. Never prints. If CorelDRAW does not report the placement, the result says to check the scale in the Print dialog.', {
    document: documentProperty,
    page: { type: 'integer', minimum: 1, maximum: 100000, description: 'Page to check against the paper size. Defaults to the active page.' },
  }, [], { readOnly: true }),
  defineTool(setName, 'Change the print settings of one document, read them back and fail if any value did not stick. Never prints; print from CorelDRAW yourself. The print-and-cut preset prints only the given page, one copy, at 100% (As in document) where CorelDRAW allows setting it, with tiling, crop marks, registration marks, mirror and invert off, so the cutter registration marks stay where the job expects them. It warns when the page is larger than the paper. If the placement cannot be set, check "As in document" in the Print dialog before printing.', {
    document: documentProperty,
    preset: { type: 'string', enum: ['print-and-cut'], description: 'Needs page.' },
    page: { type: 'integer', minimum: 1, maximum: 100000, description: 'Page to print with the print-and-cut preset.' },
    printer: { type: 'string', minLength: 1, maxLength: 500, description: 'Exact printer name, as listed by coreldraw_get_print_settings.' },
    copies: { type: 'integer', minimum: 1, maximum: 999 },
    collate: flag,
    printRange: { type: 'string', enum: Object.keys(printRanges) },
    pageRange: { ...pageRange, description: 'Pages such as 1,3-5. Needed when printRange is pages.' },
    tiledPages: flag, cropMarks: flag, registrationMarks: flag,
    placement: { type: 'string', enum: Object.keys(placements), description: 'as-in-document prints at 100%; fit-to-page scales the page to the paper.' },
  }, ['document'], { destructive: false }),
];

// Shared by both tools: turns native settings into plain values.
const readSettings = `
var ranges=args.ranges,placements=args.placements;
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
    placement:placementName(layout)
  };
}
function placementName(layout){
  var v=layout?value(function(){return layout.Placement;}):null;
  if(typeof v!=='number')return null;
  for(var k in placements)if(placements[k]===v)return k;
  return 'other ('+v+')';
}
function scaleReport(settings){
  if(settings.placement===null)return {readable:false,note:'CorelDRAW did not report the print placement. Check "As in document" (100%) in the Print dialog.'};
  return {readable:true,placement:settings.placement,printsAt100Percent:settings.placement==='as-in-document',
    note:settings.placement==='as-in-document'?'Prints at 100%.':settings.placement==='fit-to-page'?'Fit to page scales the page; print-and-cut marks will not match the cut job.':'Placement is not As in document; check the scale in the Print dialog.'};
}
// Compares the page with the paper in millimeters, in either orientation.
function pageFit(settings,number){
  var pg=number?doc.Pages.Item(number):doc.ActivePage;
  if(!pg)throw new Error('Page '+number+' does not exist');
  var mm=function(v){return Math.round(host.ConvertUnits(v,doc.Unit,3)*100)/100;};
  var w=mm(pg.SizeWidth),h=mm(pg.SizeHeight),pw=settings.paper.widthMm,ph=settings.paper.heightMm;
  if(typeof pw!=='number'||typeof ph!=='number'||!(pw>0&&ph>0))return {page:pg.Index,pageMm:[w,h],paperMm:null,fits:null,note:'Paper size is unavailable'};
  var tol=0.5,upright=w<=pw+tol&&h<=ph+tol,turned=w<=ph+tol&&h<=pw+tol,fits=upright||turned;
  return {page:pg.Index,pageMm:[w,h],paperMm:[pw,ph],fits:fits,needsRotation:!upright&&turned,
    warning:fits?null:'The page is larger than the paper. Fit to page would shrink it and the cut marks would no longer match; As in document would crop it. Use larger paper or a smaller page.'};
}`;

const getBody = `${readSettings}
var current=readSettings();
return {document:describeDocument(doc),printSettings:current,scale:scaleReport(current),pageFit:pageFit(current,args.page)};`;

const setBody = `${readSettings}
var ps=doc.PrintSettings,want=args.settings,before=readSettings();
if(want.pageRange!==undefined){
  var pageCount=doc.Pages.Count;
  if(typeof pageCount!=='number'||!isFinite(pageCount)||pageCount<1)throw new Error('Document page count unavailable');
  var intervals=want.pageRange.split(',');
  for(var i=0;i<intervals.length;i++){
    var endpoints=intervals[i].split('-'),first=Number(endpoints[0]),last=Number(endpoints[endpoints.length-1]);
    if(first<1||last<first||last>pageCount)throw new Error('Page range '+intervals[i]+' is reversed or outside the document');
  }
}
// Validate the page lookup before changing printer, placement or marks.
if(args.page!==undefined)pageFit(before,args.page);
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
// The preset asks for 100% only where CorelDRAW exposes placement at all.
var placementSkipped=false;
if(want.placement!==undefined){
  if(args.placementOptional&&before.placement===null){delete want.placement;placementSkipped=true;}
  else ps.Layout.Placement=placements[want.placement];
}
var after=readSettings(),mismatched=[];
for(var key in want)if(after[key]!==want[key])mismatched.push(key+' is '+JSON.stringify(after[key])+', expected '+JSON.stringify(want[key]));
if(mismatched.length)throw new Error('Print settings did not stick: '+mismatched.join('; '));
var fit=pageFit(after,args.page);
return {document:describeDocument(doc),before:before,printSettings:after,scale:scaleReport(after),pageFit:fit,
  warnings:[fit.warning,placementSkipped?'CorelDRAW does not let scripts set the placement here; choose As in document (100%) in the Print dialog.':null].filter(function(w){return w;}),printed:false};`;

export function buildPrintSettingsOperation(name, args) {
  if (name === getName) return { mutates: false, label: 'Read print settings', args: { ...args, ranges: printRanges, placements }, body: getBody, timeoutSeconds: 90 };
  if (name !== setName) return null;
  const { document, preset, page, ...requested } = args;
  if (preset === undefined && page !== undefined) throw new Error('page is used only with the print-and-cut preset');
  const settings = preset === 'print-and-cut'
    ? { printRange: 'pages', pageRange: String(page ?? fail('The print-and-cut preset needs page')), copies: 1,
        tiledPages: false, cropMarks: false, registrationMarks: false, mirror: false, invert: false, placement: 'as-in-document' }
    : {};
  for (const [key, value] of Object.entries(requested)) {
    if (preset && key in settings && settings[key] !== value) throw new Error(`${key} conflicts with the print-and-cut preset`);
    settings[key] = value;
  }
  if (!Object.keys(settings).length) throw new Error('Give a preset or at least one setting to change');
  if ((settings.printRange === 'pages') !== (settings.pageRange !== undefined)) throw new Error('pageRange is needed exactly when printRange is pages');
  const placementOptional = preset === 'print-and-cut' && requested.placement === undefined;
  return { mutates: true, label: 'MCP print settings', args: { document, settings, ranges: printRanges, placements, placementOptional, page }, body: setBody, timeoutSeconds: 90 };
}

function fail(message) { throw new Error(message); }
