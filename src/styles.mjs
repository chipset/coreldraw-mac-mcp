import { defineTool } from './tool-schema.mjs';
import { documentProperty } from './document.mjs';

const listName = 'coreldraw_list_styles';
const createName = 'coreldraw_create_style';
const applyName = 'coreldraw_apply_style';
const colorName = 'coreldraw_create_color_style';
const styleName = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^~].*$', description: 'Names starting with ~ are reserved for CorelDRAW internal styles.' };
const id = { type: 'integer', minimum: 1, maximum: 2147483647 };

// Style kinds accepted by StyleSheet.CreateStyleFromShape. The live probe confirmed that
// the names are lowercase and that CorelDRAW rejects capitalized names.
export const styleKinds = ['fill', 'outline', 'character', 'paragraph', 'frame'];

export const styleTools = [
  defineTool(listName, 'List the object styles, style sets and color styles of one document. CorelDRAW internal styles (names starting with ~) are hidden.', {
    document: documentProperty,
  }, [], { readOnly: true }),
  defineTool(createName, 'Create a named object style from one shape on the active page. kind "set" captures every style the shape has (fill, outline, text); the other kinds capture just one. Existing names are refused. Use coreldraw_apply_style to reuse it on other shapes, so a brand change updates them all.', {
    document: documentProperty, id, name: styleName,
    kind: { type: 'string', enum: ['set', ...styleKinds] },
  }, ['document', 'id', 'name', 'kind'], { destructive: false }),
  defineTool(applyName, 'Apply an existing object style or style set by name to shapes on the active page, then check that each shape is linked to it.', {
    document: documentProperty, name: styleName,
    ids: { type: 'array', items: id, minItems: 1, maxItems: 500, uniqueItems: true },
  }, ['document', 'name', 'ids'], { destructive: false }),
  defineTool(colorName, 'Add a named color style (a document color that can be edited in one place) from an RGB hex color. Existing names are refused when CorelDRAW reports color style names; the new style is confirmed by the color style count.', {
    document: documentProperty, name: styleName,
    color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
  }, ['document', 'name', 'color'], { destructive: false }),
];

const styleRuntime = `
function value(read){try{var v=read();return v===undefined?null:v;}catch(e){return null;}}
function sheet(){var s=doc.StyleSheet;if(!s)throw new Error('Styles are unavailable for this document');return s;}
function findStyle(name){try{return sheet().FindStyle(name)||null;}catch(e){return null;}}
function listCollection(collection,limit,map){
  var out=[],n=collection?value(function(){return collection.Count;})||0:0;
  for(var i=1;i<=n&&out.length<limit;i++){var item=collection.Item(i);var mapped=map(item);if(mapped)out.push(mapped);}
  return {items:out,count:n};
}
function describeStyle(s){
  var name=String(value(function(){return s.Name;})||'');
  if(!name||name.charAt(0)==='~')return null;
  var basedOn=value(function(){return s.BasedOn;});
  return {name:name,displayName:String(value(function(){return s.DisplayName;})||name),styleSet:!!value(function(){return s.IsStyleSet;}),
    category:value(function(){return String(s.CategoryName);}),
    basedOn:basedOn?String(value(function(){return basedOn.Name;})||''):null};
}
function listColorStyles(){
  var colors=value(function(){return sheet().AllColorStyles;});
  return listCollection(colors,500,function(c){
    // On the Mac, Name on a color is a method, not text; keep only real strings.
    var n=value(function(){return c.Name;});
    if(typeof n!=='string')n=value(function(){var called=c.Name(false);return typeof called==='string'?called:null;});
    return {name:n||null,color:value(function(){return String(c.HexValue);})||value(function(){return String(c.Color.HexValue);})};
  });
}`;

const listBody = `${styleRuntime}
var ss=sheet();
var styles=listCollection(value(function(){return ss.AllStyles;}),500,describeStyle);
// AllStyleSets includes nested sets; older versions only have StyleSets.
var sets=listCollection(value(function(){return ss.AllStyleSets;})||value(function(){return ss.StyleSets;}),500,describeStyle);
var colors=listColorStyles();
return {document:describeDocument(doc),styles:styles.items,styleSets:sets.items,colorStyles:colors.items,colorStyleCount:colors.count};`;

const createBody = `${styleRuntime}
if(findStyle(args.name))throw new Error('A style named '+args.name+' already exists');
var shape=getShape(args.id),ss=sheet();
var created=args.kind==='set'?ss.CreateStyleSetFromShape(shape,args.name,false):ss.CreateStyleFromShape(shape,args.kind,args.name,false);
var found=findStyle(args.name);
if(!created||!found)throw new Error('CorelDRAW did not create the style '+args.name);
return {document:describeDocument(doc),style:describeStyle(found)||{name:args.name},kind:args.kind,sourceShapeId:args.id};`;

const applyBody = `${styleRuntime}
if(!findStyle(args.name))throw new Error('No style named '+args.name);
var applied=[],unlinked=[];
for(var i=0;i<args.ids.length;i++){
  var shape=getShape(args.ids[i]);
  shape.ApplyStyle(args.name);
  // The shape's own style is unnamed and based on the applied style.
  var own=value(function(){return shape.Style;}),base=own?value(function(){return own.BasedOn;}):null;
  var linked=base?String(value(function(){return base.Name;})||''):'';
  if(linked!==args.name)unlinked.push({shapeId:args.ids[i],linkedTo:linked||null});
  applied.push(describeShape(shape));
}
if(unlinked.length)throw new Error('Style '+args.name+' did not link to shapes '+JSON.stringify(unlinked));
return {document:describeDocument(doc),style:args.name,shapes:applied};`;

const colorBody = `${styleRuntime}
var before=listColorStyles();
for(var i=0;i<before.items.length;i++)if(before.items[i].name===args.name)throw new Error('A color style named '+args.name+' already exists');
sheet().CreateColorStyle(args.name,color(args.color),false);
var after=listColorStyles();
if(after.count!==before.count+1)throw new Error('CorelDRAW did not add the color style '+args.name);
var added=null;
for(var j=0;j<after.items.length;j++)if(after.items[j].name===args.name)added=after.items[j];
return {document:describeDocument(doc),colorStyle:added||{name:args.name,nameReadable:false},color:args.color.toUpperCase(),colorStyleCount:after.count};`;

export function buildStyleOperation(name, args) {
  switch (name) {
    case listName: return { mutates: false, label: 'List styles', body: listBody, timeoutSeconds: 90 };
    case createName: return { mutates: true, label: 'MCP create style', body: createBody, timeoutSeconds: 90 };
    case applyName: return { mutates: true, label: 'MCP apply style', body: applyBody, timeoutSeconds: 90 };
    case colorName: return { mutates: true, label: 'MCP color style', body: colorBody, timeoutSeconds: 90 };
    default: return null;
  }
}
