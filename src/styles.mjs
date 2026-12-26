import { defineTool } from './tool-schema.mjs';
import { documentProperty } from './document.mjs';

const listName = 'coreldraw_list_styles';
const createName = 'coreldraw_create_style';
const applyName = 'coreldraw_apply_style';
const colorName = 'coreldraw_create_color_style';
const applyColorName = 'coreldraw_apply_color_style';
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
  defineTool(applyColorName, 'Fill or outline shapes with an existing color style by name or by its one-based position in coreldraw_list_styles. Each target is checked for the requested color. The linked field is null when CorelDRAW cannot establish a style link.', {
    document: documentProperty,
    name: { type: 'string', minLength: 1, maxLength: 200 },
    index: { type: 'integer', minimum: 1, maximum: 500, description: 'Position in the colorStyles list, starting at 1.' },
    target: { type: 'string', enum: ['fill', 'outline'] },
    ids: { type: 'array', items: id, minItems: 1, maxItems: 500, uniqueItems: true },
  }, ['document', 'target', 'ids'], { destructive: false }),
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
// On the Mac, Name on a color is a method, not text; keep only real strings.
function colorName(c){
  var styleName=value(function(){return c.ColorStyleName;});
  if(typeof styleName==='string'&&styleName)return styleName;
  var n=value(function(){return c.Name;});
  if(typeof n!=='string')n=value(function(){var called=c.Name(false);return typeof called==='string'?called:null;});
  return n||null;
}
function colorHex(c){
  var hex=value(function(){return c.HexValue;})||value(function(){return c.Color.HexValue;});
  return typeof hex==='string'&&/^#?[0-9a-f]{6}$/i.test(hex)?hex.replace(/^#?/,'#').toUpperCase():null;
}
function listColorStyles(){
  var colors=value(function(){return sheet().AllColorStyles;});
  var position=0;
  return listCollection(colors,500,function(c){
    position++;
    return {index:position,name:colorName(c),color:colorHex(c)};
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

const applyColorBody = `${styleRuntime}
var colors=value(function(){return sheet().AllColorStyles;}),n=colors?value(function(){return colors.Count;})||0:0,style=null,index=null;
if(args.index!==undefined){
  if(args.index>n)throw new Error('There are only '+n+' color styles');
  style=colors.Item(args.index);index=args.index;
}else{
  for(var i=1;i<=n;i++){var c=colors.Item(i);if(colorName(c)===args.name){if(style)throw new Error('More than one color style is named '+args.name);style=c;index=i;}}
  if(!style)throw new Error('No color style named '+args.name+' was found. If coreldraw_list_styles shows names as null, pick the style by index.');
}
var want=colorHex(style),styleName=colorName(style);
if(!want)throw new Error('The color style color could not be read');
var shapes=[];
for(var j=0;j<args.ids.length;j++)shapes.push(getShape(args.ids[j]));
var applied=[],mismatched=[];
for(var k=0;k<shapes.length;k++){
  var shape=shapes[k];
  if(args.target==='fill')shape.Fill.ApplyUniformFill(style);
  else{
    if(shape.Outline.Type===0)throw new Error('Shape '+shape.StaticID+' has no outline to color');
    shape.Outline.Color=style;
  }
  var now=args.target==='fill'?value(function(){return shape.Fill.UniformColor;}):value(function(){return shape.Outline.Color;});
  if(colorHex(now)!==want)mismatched.push(shape.StaticID);
  // Different styles can share a palette and RGB value. CorelDRAW supplies an
  // empty ColorStyleName for an unlinked color and may omit it on older hosts.
  var actualStyle=value(function(){return now.ColorStyleName;});
  var linked=typeof actualStyle==='string'&&styleName?actualStyle===styleName:null;
  applied.push({shapeId:shape.StaticID,color:colorHex(now),linked:linked});
}
if(mismatched.length)throw new Error('Shapes '+JSON.stringify(mismatched)+' do not show the color style color '+want);
return {document:describeDocument(doc),colorStyle:{index:index,name:colorName(style),color:want},target:args.target,shapes:applied};`;

export function buildStyleOperation(name, args) {
  switch (name) {
    case listName: return { mutates: false, label: 'List styles', body: listBody, timeoutSeconds: 90 };
    case createName: return { mutates: true, label: 'MCP create style', body: createBody, timeoutSeconds: 90 };
    case applyName: return { mutates: true, label: 'MCP apply style', body: applyBody, timeoutSeconds: 90 };
    case colorName: return { mutates: true, label: 'MCP color style', body: colorBody, timeoutSeconds: 90 };
    case applyColorName:
      if ((args.name === undefined) === (args.index === undefined)) throw new Error('Give exactly one of name or index');
      return { mutates: true, label: 'MCP apply color style', body: applyColorBody, timeoutSeconds: 90 };
    default: return null;
  }
}
