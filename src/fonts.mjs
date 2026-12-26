import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineTool } from './tool-schema.mjs';
import { documentProperty } from './document.mjs';

const listName = 'coreldraw_list_fonts';
const usedName = 'coreldraw_document_fonts';
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });

export const fontTools = [
  defineTool(listName, 'List the fonts CorelDRAW can use, optionally filtered by a case-insensitive name substring. Vertical "@" variants are hidden unless asked for. Paged with offset and limit. Reading the list from CorelDRAW takes about a minute, so it is cached for 24 hours; a cached answer does not contact CorelDRAW. Pass refresh after installing fonts.', {
    query: { type: 'string', minLength: 1, maxLength: 200 },
    includeVertical: { type: 'boolean' },
    refresh: { type: 'boolean', description: 'Read the list from CorelDRAW again instead of using the cache.' },
    offset: integer(0, 100000), limit: integer(1, 1000),
  }, [], { readOnly: true }),
  defineTool(usedName, 'Inspect character fonts on selected pages, including groups and PowerClips. The scan covers up to 100 pages and 20000 characters per text object. A truncated scan or unreadable PowerClip returns unknown unless a missing font establishes a failure.', {
    document: documentProperty,
    pages: { type: 'array', items: integer(1, 100000), minItems: 1, maxItems: 100, uniqueItems: true, description: 'Defaults to the active page.' },
    allPages: { type: 'boolean' },
    refresh: { type: 'boolean', description: 'Read the installed font list from CorelDRAW again instead of using the cache.' },
  }, [], { readOnly: true }),
];

// The installed font list, cached on disk between server runs.
const cacheHours = 24;
const cacheFile = () => join(process.env.CORELDRAW_CACHE_DIR || join(homedir(), 'Library/Caches/coreldraw-mcp'), 'font-list.json');

export async function readFontCache(now = Date.now()) {
  try {
    const cached = JSON.parse(await readFile(cacheFile(), 'utf8'));
    const age = now - Date.parse(cached.savedAt);
    if (!Array.isArray(cached.fonts) || !cached.fonts.length || !cached.fonts.every(font => typeof font === 'string')) return null;
    if (!(age >= 0 && age < cacheHours * 3600 * 1000)) return null;
    return cached;
  } catch { return null; }
}

export async function writeFontCache(fonts, now = Date.now()) {
  const file = cacheFile(), temporary = `${file}.${process.pid}.tmp`;
  const cached = { savedAt: new Date(now).toISOString(), fonts };
  try {
    await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(cached), { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) { process.stderr.write(`Font cache write failed: ${error.message}\n`); }
  return cached;
}

export function filterFonts(all, { query, includeVertical, offset = 0, limit = 200 } = {}) {
  const q = query?.toLowerCase();
  const matched = all.filter(font => (includeVertical || font[0] !== '@') && (!q || font.toLowerCase().includes(q)))
    .sort((a, b) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; });
  return { installedCount: all.length, matchedCount: matched.length, offset, fonts: matched.slice(offset, offset + limit), truncated: offset + limit < matched.length };
}

const fontInventory = `
function installedFonts(){
  var list=host.FontList,n=list.Count,names=[];
  for(var i=1;i<=n;i++){var f=list.Item(i);if(typeof f!=='string'||!f)throw new Error('Font list returned an unreadable entry');names.push(f);}
  return names;
}`;

const listBody = `${fontInventory}
return {fonts:installedFonts()};`;

const usedBody = `${fontInventory}
var inventory=args.readInventory?installedFonts():null;
var pageNumbers=[];
if(args.allPages){for(var p=1;p<=Math.min(doc.Pages.Count,100);p++)pageNumbers.push(p);}
else if(args.pages){pageNumbers=args.pages;}
else pageNumbers=[doc.ActivePage.Index];
var fonts=Object.create(null),incomplete=[],visited=0,textObjects=0;
function note(font,page,shape){
  var key=String(font);
  if(!fonts[key])fonts[key]={font:key,pages:{},shapeIds:[]};
  fonts[key].pages[page]=true;
  if(fonts[key].shapeIds.length<50&&fonts[key].shapeIds.indexOf(shape.StaticID)<0)fonts[key].shapeIds.push(shape.StaticID);
}
function readText(shape,page){
  textObjects++;
  var story=shape.Text.Story,chars=null,n=0;
  try{chars=story.Characters;n=chars.Count;}catch(e){chars=null;}
  if(!chars){note(story.Font,page,shape);incomplete.push({shapeId:shape.StaticID,reason:'Character fonts unavailable; only the main font was read'});return;}
  if(n>20000){incomplete.push({shapeId:shape.StaticID,reason:'Text longer than 20000 characters; only the first 20000 were read'});n=20000;}
  var last=null;
  for(var c=1;c<=n;c++){var f=String(chars.Item(c).Font||'');if(f&&f!==last){note(f,page,shape);last=f;}}
  if(n===0)note(story.Font,page,shape);
}
function walk(shapes,page,depth){
  if(depth>30)throw new Error('Shape nesting exceeds safety bound');
  var count=shapes.Count;
  if(typeof count!=='number'||!isFinite(count)||count<0||Math.floor(count)!==count)throw new Error('Shape count unavailable');
  for(var i=1;i<=count;i++){
    if(++visited>20000)throw new Error('Font scan exceeds 20000 objects');
    var s=shapes.Item(i);
    if(s.Type===6)readText(s,page);
    else if(s.Type===7&&s.Shapes)walk(s.Shapes,page,depth+1);
    try {
      var clip=s.PowerClip;
      if(clip===undefined)throw new Error('PowerClip property unavailable');
      if(clip)walk(clip.Shapes,page,depth+1);
    } catch(e) {
      incomplete.push({shapeId:s.StaticID,page:page,reason:'PowerClip contents could not be fully inspected'});
    }
  }
}
for(var j=0;j<pageNumbers.length;j++){
  if(pageNumbers[j]>doc.Pages.Count)throw new Error('Page '+pageNumbers[j]+' does not exist');
  walk(doc.Pages.Item(pageNumbers[j]).Shapes,pageNumbers[j],0);
}
var list=[];
for(var key in fonts){var entry=fonts[key],pages=[];for(var pg in entry.pages)pages.push(Number(pg));entry.pages=pages;list.push(entry);}
list.sort(function(a,b){return a.font<b.font?-1:a.font>b.font?1:0;});
return {document:describeDocument(doc),pages:pageNumbers,textObjects:textObjects,fonts:list,inventory:inventory,
  incomplete:incomplete.slice(0,100),allPagesTruncated:!!args.allPages&&doc.Pages.Count>100};`;

function fontStatus(result, missing) {
  if (missing.length) return 'fail';
  return result.incomplete.length || result.allPagesTruncated ? 'unknown' : 'pass';
}

// Marks each used font as listed by CorelDRAW or not, from a fresh or cached inventory.
export function markListedFonts({ inventory, ...result }, installed, cachedAt) {
  const listed = new Set(installed.map(font => font.toLowerCase()));
  const fonts = result.fonts.map(font => ({ ...font, installed: listed.has(font.font.toLowerCase()) }));
  const missing = fonts.filter(font => !font.installed).map(font => font.font);
  return { ...result, fonts, missing, status: fontStatus(result, missing),
    fontListSource: cachedAt ? `cache from ${cachedAt}` : 'CorelDRAW' };
}

export async function buildFontOperation(name, args) {
  if (name !== listName && name !== usedName) return null;
  const { refresh, ...options } = args;
  if (name === usedName && options.allPages && options.pages) throw new Error('Use pages or allPages, not both');
  const cached = refresh ? null : await readFontCache();
  if (name === listName) {
    const { document, ...filter } = options;
    if (cached) return { local: () => ({ ...filterFonts(cached.fonts, filter), source: `cache from ${cached.savedAt}` }) };
    // Reading every installed font took about 50 s live, past the 30 s default.
    return { mutates: false, label: 'List fonts', args: options, body: listBody, timeoutSeconds: 120,
      finish: async result => { await writeFontCache(result.fonts); return { ...filterFonts(result.fonts, filter), source: 'CorelDRAW' }; } };
  }
  return { mutates: false, label: 'Document fonts', args: { ...options, readInventory: !cached }, body: usedBody, timeoutSeconds: cached ? 60 : 120,
    finish: async result => {
      if (!cached) await writeFontCache(result.inventory);
      return confirmMissingFonts(markListedFonts(result, cached ? cached.fonts : result.inventory, cached?.savedAt));
    } };
}

// CorelDRAW's script font list leaves out some installed fonts. Courier, for example,
// is a hidden macOS system font that CorelDRAW can use but does not list. Ask macOS
// whether each unlisted name opens a font of that name before calling it missing.
// AppKit returns nil for unknown names instead of a fallback font.
const lookupScript = `ObjC.import('AppKit');
function run(names) {
  var manager = $.NSFontManager.sharedFontManager, found = {};
  for (var i = 0; i < names.length; i++) {
    var font = $.NSFont.fontWithNameSize(names[i], 12);
    if (font.isNil()) font = manager.fontWithFamilyTraitsWeightSize(names[i], 0, 5, 12);
    found[names[i]] = font.isNil() ? null : ObjC.unwrap(font.familyName);
  }
  return JSON.stringify(found);
}`;

export function macFontLookup(names) {
  return new Promise(resolve => {
    execFile('osascript', ['-l', 'JavaScript', '-e', lookupScript, ...names], { timeout: 15000, encoding: 'utf8' }, (error, stdout) => {
      if (error) { resolve(null); return; }
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}

export async function confirmMissingFonts(result, lookup = macFontLookup) {
  const unlisted = result.fonts.filter(font => !font.installed).map(font => font.font);
  if (!unlisted.length) return result;
  const found = await lookup(unlisted);
  if (!found) return { ...result, status: 'unknown', macFontCheck: 'unavailable; fonts missing from the CorelDRAW list could not be checked with macOS' };
  const fonts = result.fonts.map(font => font.installed ? { ...font, installedBy: 'corel' }
    : found[font.font] ? { ...font, installed: true, installedBy: 'macos' } : font);
  const missing = fonts.filter(font => !font.installed).map(font => font.font);
  return { ...result, fonts, missing, status: fontStatus(result, missing) };
}
