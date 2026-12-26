import { defineTool } from './tool-schema.mjs';
import { documentProperty } from './document.mjs';

// Bleed for stickers and print-and-cut: printed color that runs past the cut line,
// so a small registration error does not leave a white edge.

const name = 'coreldraw_add_bleed';
const id = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

export const bleedTools = [
  defineTool(name, 'Add bleed behind sticker artwork on the active page. Vector artwork uses an outside offset with the largest solid fill or the supplied color. A bitmap uses an enlarged copy. Give cutId to measure bounding-box margins in millimeters. Positive margins leave contour coverage unknown. One Undo group.', {
    document: documentProperty,
    ids: { type: 'array', items: id, minItems: 1, maxItems: 200, uniqueItems: true, description: 'The artwork: top-level objects or groups.' },
    bleedMm: { type: 'number', minimum: 0.2, maximum: 20, description: 'How far the bleed reaches past the artwork. Defaults to 2 mm.' },
    color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: 'Bleed color for vector artwork. Defaults to the largest solid fill.' },
    cutId: { ...id, description: 'Cut line whose bounding box should be compared with the bleed bounds.' },
  }, ['document', 'ids'], { destructive: false }),
];

const body = `
function value(read){try{var v=read();return v===undefined?null:v;}catch(e){return null;}}
var mm=host.ConvertUnits(1,3,doc.Unit);
if(!(mm>0))throw new Error('CorelDRAW could not convert millimeters to document units');
var bleed=args.bleedMm*mm,tolerance=mm/20;
function box(s){
  var x=s.LeftX,y=s.BottomY,w=s.SizeWidth,h=s.SizeHeight;
  if(![x,y,w,h].every(function(v){return typeof v==='number'&&isFinite(v);})||w<0||h<0)throw new Error('Shape bounds unavailable');
  return [x,y,x+w,y+h];
}
function union(boxes){var u=boxes[0].slice();for(var i=1;i<boxes.length;i++){u[0]=Math.min(u[0],boxes[i][0]);u[1]=Math.min(u[1],boxes[i][1]);u[2]=Math.max(u[2],boxes[i][2]);u[3]=Math.max(u[3],boxes[i][3]);}return u;}
function toMm(v){return Math.round(v/mm*100)/100;}
var roots=[];
for(var i=0;i<args.ids.length;i++)roots.push(getShape(args.ids[i]));
var art=union(roots.map(box));
var cutBounds=args.cutId===undefined?null:box(getShape(args.cutId));
// ZOrder 1 is the front; the bleed goes behind the rearmost artwork object.
var back=roots[0];
for(var j=1;j<roots.length;j++){var z=value(function(){return roots[j].ZOrder;}),bz=value(function(){return back.ZOrder;});if(typeof z==='number'&&typeof bz==='number'&&z>bz)back=roots[j];}
var result,method,fillColor=null;
if(roots.length===1&&roots[0].Type===5){
  var copy=roots[0].Duplicate(0,0);
  copy.SetSize(art[2]-art[0]+2*bleed,art[3]-art[1]+2*bleed);
  var b=box(copy);
  copy.Move((art[0]-bleed)-b[0],(art[1]-bleed)-b[1]);
  result=copy;method='enlarged bitmap copy';
}else{
  var leaves=[];
  function collect(s,depth){
    if(depth>30)throw new Error('Shape nesting exceeds safety bound');
    if(s.Type===5)throw new Error('Artwork mixes a bitmap with vectors; add bleed to the bitmap on its own');
    if(s.Type===7&&s.Shapes){for(var k=1;k<=s.Shapes.Count;k++)collect(s.Shapes.Item(k),depth+1);return;}
    leaves.push(s);
  }
  for(var r=0;r<roots.length;r++)collect(roots[r],0);
  var paint;
  if(args.color){paint=color(args.color);fillColor=args.color.toUpperCase();}
  else{
    var best=null,bestArea=-1;
    for(var l=0;l<leaves.length;l++){
      var leaf=leaves[l];
      if(value(function(){return leaf.Fill.Type;})!==1)continue;
      var area=leaf.SizeWidth*leaf.SizeHeight;
      if(area>bestArea){best=leaf;bestArea=area;}
    }
    if(!best)throw new Error('The artwork has no solid fill to use for the bleed; give color');
    paint=best.Fill.UniformColor.GetCopy();
    fillColor=String(value(function(){return paint.HexValue;})||'').toUpperCase()||null;
  }
  var range=host.CreateShapeRange();
  for(var q=0;q<roots.length;q++)range.Add(roots[q]);
  var outline=range.CreateBoundary(art[0]-mm,art[1]-mm,true,false);
  if(!outline)throw new Error('CorelDRAW could not create the artwork outline');
  var ob=box(outline);
  if(Math.abs(ob[0]-art[0])>tolerance||Math.abs(ob[1]-art[1])>tolerance)outline.Move(art[0]-ob[0],art[1]-ob[1]);
  outline.Fill.ApplyUniformFill(paint);
  outline.Outline.SetNoOutline();
  var outlineId=outline.StaticID;
  var effect=outline.CreateContour(1,bleed,1,0,paint,paint,paint,0,0,0,2,0);
  if(!effect)throw new Error('CorelDRAW did not create the bleed offset');
  var separated=effect.Separate(),parts=[];
  for(var p=1;p<=separated.Count;p++){var part=separated.Item(p);if(part.StaticID!==outlineId)parts.push(part);}
  if(!parts.length)throw new Error('CorelDRAW returned no bleed shape');
  // The offset shape covers the artwork outline, so the outline itself is not needed.
  outline.Delete();
  if(parts.length===1)result=parts[0];
  else{var group=host.CreateShapeRange();for(var g=0;g<parts.length;g++)group.Add(parts[g]);result=group.Group();}
  try{result.Outline.SetNoOutline();}catch(e){}
  method='outline offset';
}
result.OrderBackOf(back);
try{result.Name='MCP bleed';}catch(e){}
var got=box(result);
var reach=[art[0]-got[0],art[1]-got[1],got[2]-art[2],got[3]-art[3]];
for(var s=0;s<4;s++)if(reach[s]<bleed-tolerance)throw new Error('The bleed reaches only '+toMm(Math.min.apply(null,reach))+' mm past the artwork, not '+args.bleedMm+' mm');
var cut=null,warnings=[];
if(cutBounds){
  var c=cutBounds;
  var margins=[c[0]-got[0],c[1]-got[1],got[2]-c[2],got[3]-c[3]].map(toMm),least=Math.min.apply(null,margins);
  cut={shapeId:args.cutId,marginsMm:{left:margins[0],bottom:margins[1],right:margins[2],top:margins[3]},leastMm:least,boundsCovered:least>0,covered:least>0?null:false};
  if(least<=0)warnings.push('The bleed does not reach past the cut line on every side. Increase bleedMm.');
  else if(least<0.5)warnings.push('The bleed reaches only '+least+' mm past the cut line. 1 mm or more is safer.');
  warnings.push('Margins use bounding boxes. Check the entire cut contour for gaps, including curved edges and transparent areas.');
}
return {document:describeDocument(doc),bleed:describeShape(result),method:method,bleedMm:args.bleedMm,color:fillColor,
  reachMm:{left:toMm(reach[0]),bottom:toMm(reach[1]),right:toMm(reach[2]),top:toMm(reach[3])},cut:cut,warnings:warnings};`;

export function buildBleedOperation(toolName, args) {
  if (toolName !== name) return null;
  if (args.cutId !== undefined && args.ids.includes(args.cutId)) throw new Error('cutId must be the cut line, not part of the artwork');
  return { mutates: true, label: 'MCP bleed', timeoutSeconds: 90, body, args: { ...args, bleedMm: args.bleedMm ?? 2 } };
}
