import { defineTool } from './tool-schema.mjs';
import { macFontLookup } from './fonts.mjs';
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const positive = { type: 'number', exclusiveMinimum: 0, maximum: 1000000 };
const id = integer(1, Number.MAX_SAFE_INTEGER);
const limits = { limit: integer(1, 500), maxShapes: integer(1, 5000) };
const query = { type: 'string', minLength: 1, maxLength: 500 };
const tool = (suffix, description, properties, required = []) => defineTool(`coreldraw_${suffix}`, description, properties, required, { readOnly: true });

export const inspectionTools = [
  tool('find_objects', 'Find active-page objects by literal name/text substrings and numeric native shape type. Filters combine with AND; case insensitive and recursive through groups by default. Returns bounded scalar metadata and explicit incomplete/truncated flags. Text search reads at most 10000 characters per story; longer stories make the scan incomplete. Object reports share a 128 KiB UTF-8 JSON budget.', {
    name: query, text: query, type: integer(0, 100000), caseSensitive: { type: 'boolean' }, recursive: { type: 'boolean' }, ...limits
  }),
  tool('inspect_curve', 'Read native nodes and subpath closure for one curve StaticID on the active page, including nested groups. Positions use document units. Unsupported collections fail clearly; unsupported scalar measurements are null with incomplete=true. Node offset defaults to 0, limit to 100, subpath bound to 100. Node and subpath arrays share a 128 KiB UTF-8 JSON budget.', {
    id, offset: integer(0, 1000000), limit: integer(1, 1000), maxSubpaths: integer(1, 500)
  }, ['id']),
  tool('production_preflight', 'Read-only production checks for object dimensions, open curve subpaths and bitmap DPI. Select pages or allPages for multi-page inspection. Opt in to PowerClip contents, current font availability and exact duplicate line/Bezier subpaths. Unknown native evidence never passes. Bitmap axis bounds alone are only estimates. Explicit ids restrict active-page roots. Detail reports share a 128 KiB UTF-8 budget.', {
    ids: { type: 'array', items: id, minItems: 1, maxItems: 1000, uniqueItems: true },
    pages: { type: 'array', items: integer(1, 1000000), minItems: 1, maxItems: 100, uniqueItems: true },
    allPages: { type: 'boolean' }, maxPages: integer(1, 100),
    includePowerClips: { type: 'boolean' }, checkFonts: { type: 'boolean' }, checkDuplicateGeometry: { type: 'boolean' },
    expectedWidth: positive, expectedHeight: positive, tolerance: { type: 'number', minimum: 0, maximum: 1000000 },
    minDpi: { type: 'number', exclusiveMinimum: 0, maximum: 100000 }, ...limits, maxSubpaths: integer(1, 1000)
  })
];

// Only scalar snapshots leave the host. Property getters may throw on unsupported
// Mac APIs, while native callable proxies can report typeof method === undefined.
// Share 128 KiB between report arrays, leaving space below the native 256 KiB
// response ceiling for summaries and the response envelope.
const helpers = `
function read(o,k){try{return o?o[k]:null;}catch(e){return null;}}
function finite(v){return typeof v==='number'&&isFinite(v);}
function number(v){return finite(v)?v:null;}
function scalar(v){return typeof v==='string'?v.slice(0,500):typeof v==='boolean'?v:number(v);}
function count(c){var n=read(c,'Count');return finite(n)&&n>=0&&Math.floor(n)===n?n:null;}
function item(c,i){try{return c.Item(i);}catch(e){return null;}}
var reportBytes=2;
function utf8Bytes(text){
  var bytes=0;
  for(var i=0;i<text.length;i++){
    var code=text.charCodeAt(i);
    if(code<128)bytes++;else if(code<2048)bytes+=2;
    else if(code>=55296&&code<=56319&&i+1<text.length&&text.charCodeAt(i+1)>=56320&&text.charCodeAt(i+1)<=57343){bytes+=4;i++;}
    else bytes+=3;
  }
  return bytes;
}
function appendReport(array,value){
  var bytes=utf8Bytes(JSON.stringify(value))+(array.length?1:0);
  if(reportBytes+bytes>131072)return false;
  reportBytes+=bytes;array.push(value);return true;
}
function metadata(s,parentId){
  var name=null;try{name=getShapeName(s);}catch(e){}
  return {shapeId:number(read(s,'StaticID')),type:number(read(s,'Type')),name:typeof name==='string'?name.slice(0,500):null,parentId:parentId,
    x:number(read(s,'LeftX')),y:number(read(s,'BottomY')),width:number(read(s,'SizeWidth')),height:number(read(s,'SizeHeight'))};
}
var scanned=0,incomplete=false,truncated=false,reasons=[],seen={};
function mark(reason){incomplete=true;if(reasons.indexOf(reason)<0&&reasons.length<20)reasons.push(reason);}
function walk(shapes,parentId,depth,visit,clipContext){
  var n=count(shapes);if(n===null){mark('Native shape collection unavailable');return true;}
  if(depth>30&&n){mark('Group depth exceeds 30');truncated=true;return true;}
  for(var i=1;i<=n;i++){
    if(scanned>=(args.maxShapes===undefined?1000:args.maxShapes)){mark('Shape traversal bound reached');truncated=true;return false;}
    var s=item(shapes,i);scanned++;
    if(!s){mark('Native shape unavailable');continue;}
    var sid=number(read(s,'StaticID')),type=number(read(s,'Type'));
    if(sid===null||sid<=0||Math.floor(sid)!==sid)mark('StaticID unavailable');
    else{if(seen[sid]){mark('Repeated StaticID; group traversal incomplete');continue;}seen[sid]=true;}
    if(type===null)mark('Native shape type unavailable');
    if(visit(s,parentId,clipContext)===false)return false;
    if(args.recursive!==false&&type===7){if(!walk(read(s,'Shapes'),sid,depth+1,visit,clipContext))return false;}
    if(args.includePowerClips){
      var clip;
      try{clip=s.PowerClip;}catch(e){clip=undefined;}
      // SDK23 may throw for a non-container too. Without readback, the
      // requested expanded scope cannot be proven complete.
      if(clip===undefined)mark('Native PowerClip property unavailable');
      else if(clip){if(!walk(read(clip,'Shapes'),sid,depth+1,visit,(clipContext||'')+'/'+sid))return false;}
    }
  }
  return true;
}
`;

const bodies = {
  find_objects: `
var objects=[],limit=args.limit===undefined?100:args.limit;
function normalized(s){return args.caseSensitive?s:s.toLowerCase();}
function matches(value,query){return typeof value==='string'&&normalized(value).indexOf(normalized(query))>=0;}
walk(page.Shapes,null,0,function(s,parentId){
  if(objects.length>=limit){truncated=true;mark('Result limit reached before scan completion');return false;}
  var m=metadata(s,parentId),text=null;
  if(m.name===null||m.width===null||m.height===null||m.x===null||m.y===null)mark('Object scalar metadata unavailable');
  if(m.type===6){var story=read(read(s,'Text'),'Story'),nativeText=read(story,'Text');
    if(typeof nativeText==='string'){text=nativeText.slice(0,10000);if(nativeText.length>10000&&args.text!==undefined)mark('Text query exceeds 10000-character story bound');}
    else if(args.text!==undefined)mark('Native story text unavailable');
  }
  if(args.name!==undefined&&!matches(m.name,args.name)||args.type!==undefined&&m.type!==args.type||args.text!==undefined&&!matches(text,args.text))return;
  if(text!==null){m.text=text.slice(0,500);m.textTruncated=typeof nativeText==='string'&&nativeText.length>500;}
  if(!appendReport(objects,m)){truncated=true;mark('Report UTF-8 byte budget reached');return false;}
});
return {objects:objects,scanned:scanned,truncated:truncated,incomplete:incomplete,reasons:reasons,scope:args.recursive===false?'active-page root objects':'active-page objects and nested groups'};`,
  inspect_curve: `
var s=getShape(args.id);
if(read(s,'Type')!==3)throw new Error('Shape '+args.id+' is not a native curve');
var c=read(s,'Curve'),nodes=read(c,'Nodes'),paths=read(c,'SubPaths'),total=count(nodes),pathTotal=count(paths);
if(!c||total===null||pathTotal===null)throw new Error('Native curve node/subpath API unavailable or unsupported');
reportBytes=4;
var offset=args.offset===undefined?0:args.offset,limit=args.limit===undefined?100:args.limit,pathLimit=args.maxSubpaths===undefined?100:args.maxSubpaths,out=[],subs=[];
for(var i=offset+1;i<=Math.min(total,offset+limit);i++){
  var node=item(nodes,i);if(!node)throw new Error('Native curve node API unavailable at index '+i);
  var x=number(read(node,'PositionX')),y=number(read(node,'PositionY')),type=scalar(read(node,'Type')),ending=read(node,'IsEnding');
  if(x===null||y===null||type===null||typeof ending!=='boolean')mark('Native node scalar metadata unavailable');
  if(!appendReport(out,{index:i,x:x,y:y,type:type,ending:typeof ending==='boolean'?ending:null}))break;
}
for(var j=1;j<=Math.min(pathTotal,pathLimit);j++){
  var path=item(paths,j);if(!path)throw new Error('Native curve subpath API unavailable at index '+j);
  var closed=read(path,'Closed');if(typeof closed!=='boolean')mark('Native subpath closure unavailable');
  if(!appendReport(subs,{index:j,closed:typeof closed==='boolean'?closed:null}))break;
}
var nodesTruncated=offset>0||offset+out.length<total,subpathsTruncated=subs.length<pathTotal;
return {shapeId:args.id,unit:scalar(read(doc,'Unit')),total:total,offset:offset,nodes:out,subpathTotal:pathTotal,subpaths:subs,nodesTruncated:nodesTruncated,subpathsTruncated:subpathsTruncated,truncated:nodesTruncated||subpathsTruncated,reportsTruncated:nodesTruncated||subpathsTruncated,incomplete:incomplete,reasons:reasons};`,
  production_preflight: `
function check(status,reason,extra){var result={status:status,reason:reason};if(extra)for(var k in extra)result[k]=extra[k];return result;}
function na(reason){return check('pass',reason,{applicable:false});}
var unit=read(doc,'Unit'),mmPerUnit=finite(unit)?{1:25.4,3:1,4:10,14:25.4/72}[unit]:null;
var tolerance=args.tolerance===undefined?0.01:args.tolerance,minDpi=args.minDpi===undefined?300:args.minDpi,pathLimit=args.maxSubpaths===undefined?1000:args.maxSubpaths,geometryBudget=10000;
var reports=[],details=[],limit=args.limit===undefined?100:args.limit,total=0,keys=['dimensions','openCurves','bitmapDpi'],summary={},counts={pass:0,fail:0,unknown:0};
if(args.checkFonts)keys.push('fonts');
if(args.checkDuplicateGeometry)keys.push('duplicateGeometry');
for(var k=0;k<keys.length;k++)summary[keys[k]]=check('pass','Checked scanned scope',{pass:0,fail:0,unknown:0,applicable:false});
function record(key,entry){
  var aggregate=summary[key];counts[entry.status]++;aggregate[entry.status]++;
  if(entry.applicable!==false)aggregate.applicable=true;
  if(entry.status==='fail')aggregate.status='fail';else if(entry.status==='unknown'&&aggregate.status!=='fail')aggregate.status='unknown';
}
function nodeXY(node){
  var x=number(read(node,'PositionX')),y=number(read(node,'PositionY'));
  return x===null||y===null?null:[x,y];
}
function bitmapQuad(bitmap,width,height,left,bottom){
  var paths=read(read(bitmap,'BoundingBoxPath'),'SubPaths'),p=item(paths,1),nodes=read(p,'Nodes'),segments=read(p,'Segments');
  if(count(paths)!==1||read(p,'Closed')!==true||count(nodes)!==4||count(segments)!==4)return null;
  var corners=[];
  for(var i=1;i<=4;i++){
    var pt=nodeXY(item(nodes,i));if(!pt||read(item(segments,i),'Type')!==0)return null;corners.push(pt);
  }
  var origin=corners[0],u=[corners[1][0]-origin[0],corners[1][1]-origin[1]],v=[corners[3][0]-origin[0],corners[3][1]-origin[1]];
  var epsilon=Math.max(0.000001,Math.max(width,height)*0.000001);
  if(Math.abs(origin[0]+u[0]+v[0]-corners[2][0])>epsilon||Math.abs(origin[1]+u[1]+v[1]-corners[2][1])>epsilon)return null;
  var xs=corners.map(function(p){return p[0];}),ys=corners.map(function(p){return p[1];});
  var minX=Math.min.apply(null,xs),minY=Math.min.apply(null,ys);
  if(Math.abs(minX-left)>epsilon||Math.abs(minY-bottom)>epsilon||Math.abs(Math.max.apply(null,xs)-minX-width)>epsilon||Math.abs(Math.max.apply(null,ys)-minY-height)>epsilon)return null;
  var lengths=Math.sqrt(u[0]*u[0]+u[1]*u[1])*Math.sqrt(v[0]*v[0]+v[1]*v[1]);
  var area=Math.abs(u[0]*v[1]-u[1]*v[0]);
  return finite(lengths)&&finite(area)&&area>lengths*0.00000001?[u,v]:null;
}
function minimumDpi(quad,pixelsU,pixelsV){
  // Largest singular value of the in-per-pixel transform gives the worst
  // directional sampling, even with shear. Node starting order is unspecified.
  var u=quad[0],v=quad[1],a=u[0]/pixelsU,b=u[1]/pixelsU,c=v[0]/pixelsV,d=v[1]/pixelsV;
  var uu=a*a+b*b,vv=c*c+d*d,dot=a*c+b*d;
  var scale=Math.sqrt((uu+vv+Math.sqrt((uu-vv)*(uu-vv)+4*dot*dot))/2);
  return scale>0&&finite(scale)?25.4/(mmPerUnit*scale):null;
}
function bitmapCheck(s,m,parentId){
  var bitmap=read(s,'Bitmap'),px=number(read(bitmap,'SizeWidth')),py=number(read(bitmap,'SizeHeight')),angle=number(read(s,'RotationAngle')),w=m.width,h=m.height;
  if(!mmPerUnit||w===null||h===null||w<=0||h<=0||px===null||py===null||px<=0||py<=0)return check('unknown','Positive pixel/drawn dimensions and supported physical units required');
  var quad=parentId===null&&!args.ids&&m.x!==null&&m.y!==null?bitmapQuad(bitmap,w,h,m.x,m.y):null;
  if(quad){
    var a=minimumDpi(quad,px,py),b=minimumDpi(quad,py,px);
    if(finite(a)&&finite(b)){
      var lower=Math.min(a,b),upper=Math.max(a,b);
      // CorelDRAW can round page coordinates before reporting them. Allow a
      // small comparison band for a definitive failure, never for a pass.
      var dpiRoundingTolerance=Math.min(0.001,minDpi*0.00001);
      var shortfall=minDpi-upper;
      var status=lower>=minDpi?'pass':shortfall>dpiRoundingTolerance?'fail':'unknown';
      var reason='Directional DPI bounds from the native page-positioned bitmap quadrilateral. Pixel axes cannot be assumed from node ordering.';
      if(status==='unknown'&&shortfall>0)reason+=' The upper bound is within the DPI cutoff rounding tolerance.';
      return check(status,reason,
        {minimumDpiLowerBound:lower,minimumDpiUpperBound:upper,minDpi:minDpi,dpiRoundingTolerance:dpiRoundingTolerance,pixelWidth:px,pixelHeight:py});
    }
  }
  if(angle===null||Math.abs(angle%180)>0.000001)return check('unknown','Native transformed bitmap quadrilateral unavailable');
  var dx=px/(w*mmPerUnit/25.4),dy=py/(h*mmPerUnit/25.4);
  return !finite(dx)||!finite(dy)?check('unknown','Axis-bound DPI estimate is not finite'):check('unknown','Axis bounds do not prove absence of shear or ancestor transforms',{estimatedDpiX:dx,estimatedDpiY:dy,minDpi:minDpi,pixelWidth:px,pixelHeight:py});
}
var fontNames;
function fontCheck(shape){
  if(fontNames===undefined&&args.fontInventory){
    // A cached inventory from the server avoids reading the slow native font list.
    fontNames=Object.create(null);
    for(var c=0;c<args.fontInventory.length;c++)fontNames[args.fontInventory[c].toLowerCase()]=true;
  }
  if(fontNames===undefined){
    fontNames=null;
    var fonts=read(host,'FontList'),n=count(fonts);
    if(n!==null&&n>0&&n<=20000){
      var available=Object.create(null);
      for(var i=1;i<=n;i++){var f=item(fonts,i);if(typeof f!=='string'||!f)break;available[f.toLowerCase()]=true;}
      if(i>n)fontNames=available;
    }
  }
  var font=read(read(read(shape,'Text'),'Story'),'Font');
  var present=typeof font==='string'&&font&&fontNames!==null?!!fontNames[font.toLowerCase()]:null;
  return check(present===false?'fail':'unknown',present===false?'Current story font is absent from the installed font inventory':'Original substitution and mixed-font provenance are unavailable',
    {font:typeof font==='string'&&font?font.slice(0,500):null,currentFontInstalled:present,substitutions:'unknown'});
}
var signatureBudget=10000,curveRecords=[],signatureCounts=Object.create(null),coverage=Object.create(null),pageNumber=null;
function minRotation(tokens){
  var n=tokens.length,i=0,j=1,k=0;
  while(i<n&&j<n&&k<n){
    var a=tokens[(i+k)%n],b=tokens[(j+k)%n];
    if(a===b){k++;continue;}
    if(a>b){i+=k+1;if(i===j)i++;}else{j+=k+1;if(i===j)j++;}k=0;
  }
  var start=Math.min(i,j);return tokens.slice(start).concat(tokens.slice(0,start)).join(';');
}
function signature(subpath){
  var segments=read(subpath,'Segments'),n=count(segments),closed=read(subpath,'Closed');
  if(n===null||n<1||n>signatureBudget||typeof closed!=='boolean')return null;
  signatureBudget-=n;
  var forward=[],reverse=[],prior=null,first=null;
  for(var i=1;i<=n;i++){
    var segment=item(segments,i),kind=read(segment,'Type'),start=nodeXY(read(segment,'StartNode')),end=nodeXY(read(segment,'EndNode'));
    if(!start||!end||kind!==0&&kind!==1)return null;
    if(prior&&(prior[0]!==start[0]||prior[1]!==start[1]))return null;
    if(!first)first=start;
    prior=end;
    var controls=[];
    if(kind===1){
      controls=['StartingControlPointX','StartingControlPointY','EndingControlPointX','EndingControlPointY'].map(function(key){return number(read(segment,key));});
      if(controls.indexOf(null)!==-1)return null;
    }
    forward.push(JSON.stringify(start.concat(controls,end)));
    reverse.push(JSON.stringify(end.concat(controls.slice(2),controls.slice(0,2),start)));
  }
  if(closed&&(first[0]!==prior[0]||first[1]!==prior[1]))return null;
  reverse.reverse();
  var a=closed?minRotation(forward):forward.join(';'),b=closed?minRotation(reverse):reverse.join(';');
  return (closed?'closed:':'open:')+(a<b?a:b);
}
function rememberCurve(paths,checks,clipContext){
  var n=count(paths),keys=[],complete=n!==null&&n>0&&n<=pathLimit,context=String(pageNumber)+(clipContext||'');
  if(n!==null)for(var i=1;i<=Math.min(n,pathLimit);i++){
    var geometry=signature(item(paths,i));
    if(geometry===null){complete=false;continue;}
    var key=context+':'+geometry;keys.push(key);signatureCounts[key]=(signatureCounts[key]||0)+1;
  }
  if(!complete)coverage[context]=false;
  curveRecords.push({checks:checks,keys:keys,context:context,complete:complete});
}
function inspect(s,parentId,clipContext){
  var m=metadata(s,parentId),type=m.type,w=m.width,h=m.height,checks={};
  if(pageNumber!==null)m.pageIndex=pageNumber;
  if(clipContext)m.powerClipContent=true;
  // Only these primitive/group enums are supported by this bounded preflight.
  var supportedType=type===1||type===2||type===3||type===4||type===5||type===6||type===7;
  if(args.expectedWidth===undefined&&args.expectedHeight===undefined)checks.dimensions=na('No object dimension target requested');
  else if(args.expectedWidth!==undefined&&(w===null||w<0)||args.expectedHeight!==undefined&&(h===null||h<0))checks.dimensions=check('unknown','Requested object dimension unavailable');
  else checks.dimensions=check((args.expectedWidth===undefined||Math.abs(w-args.expectedWidth)<=tolerance)&&(args.expectedHeight===undefined||Math.abs(h-args.expectedHeight)<=tolerance)?'pass':'fail','Compared object dimensions in document units',{width:w,height:h,tolerance:tolerance});
  var paths=type===3?read(read(s,'Curve'),'SubPaths'):null;
  if(type===3){
    var n=count(paths),open=0,unknown=false;
    if(n===null||n<1)checks.openCurves=check('unknown','Native curve subpaths unavailable');
    else{
      var bound=Math.min(n,pathLimit,geometryBudget);if(bound<n)unknown=true;geometryBudget-=bound;
      for(var j=1;j<=bound;j++){var closed=read(item(paths,j),'Closed');if(closed===false)open++;else if(closed!==true)unknown=true;}
      checks.openCurves=check(open?'fail':unknown?'unknown':'pass',unknown?'Closure metadata unavailable or geometry bound reached':'Checked native subpath closure',{openSubpaths:open,subpathsChecked:bound,subpathTotal:n});
    }
  }else checks.openCurves=!supportedType?check('unknown','Native shape type unavailable or unsupported'):na('Shape is not a native curve');
  checks.bitmapDpi=type===5?bitmapCheck(s,m,parentId):!supportedType?check('unknown','Native shape type unavailable or unsupported'):na('Shape is not a bitmap');
  if(args.checkFonts)checks.fonts=type===6?fontCheck(s):!supportedType?check('unknown','Native shape type unavailable or unsupported'):na('Shape is not editable text');
  if(args.checkDuplicateGeometry){
    if(type===3)rememberCurve(paths,checks,clipContext);
    else checks.duplicateGeometry=!supportedType?check('unknown','Native shape type unavailable or unsupported'):na('Shape is not a native curve');
  }
  for(var k=0;k<keys.length;k++){
    var key=keys[k];if(checks[key])record(key,checks[key]);
  }
  total++;if(details.length<limit){m.checks=checks;details.push(m);}
}
var pageMode=args.allPages===true||args.pages!==undefined,scannedPages=[];
if(args.allPages===true&&args.pages!==undefined||pageMode&&args.ids)throw new Error('Choose allPages, explicit pages, or active-page shape IDs');
if(pageMode){
  var pages=read(doc,'Pages'),pageCount=count(pages),maxPages=args.maxPages===undefined?100:args.maxPages;
  if(pageCount===null||pageCount<1)throw new Error('Document pages unavailable');
  var targets=args.pages||[];
  if(!targets.length){
    for(var i=1;i<=Math.min(pageCount,maxPages);i++)targets.push(i);
    if(targets.length<pageCount){mark('Page traversal bound reached');truncated=true;}
  }else{
    for(var i=0;i<targets.length;i++)if(targets[i]>pageCount)throw new Error('Page index not found: '+targets[i]);
    if(targets.length>maxPages)throw new Error('Requested pages exceed maxPages');
  }
  for(var i=0;i<targets.length;i++){
    pageNumber=targets[i];
    var selectedPage=item(pages,pageNumber);
    if(!selectedPage){mark('Native page unavailable');continue;}
    seen={};scannedPages.push(pageNumber);
    if(!walk(read(selectedPage,'Shapes'),null,0,inspect))break;
  }
}else if(args.ids){
  var roots=[];for(var i=0;i<args.ids.length;i++)roots.push(getShape(args.ids[i]));
  walk({Count:roots.length,Item:function(i){return roots[i-1];}},null,0,inspect);
}else walk(read(page,'Shapes'),null,0,inspect);
for(var i=0;i<curveRecords.length;i++){
  var curveRecord=curveRecords[i],matches=0;
  for(var j=0;j<curveRecord.keys.length;j++)matches+=signatureCounts[curveRecord.keys[j]]-1;
  var uncertain=incomplete||!curveRecord.complete||coverage[curveRecord.context]===false;
  var duplicate=check(matches?'fail':uncertain?'unknown':'pass',matches?'Exact native subpath geometry is duplicated':uncertain?'Native curve geometry or comparison scope is incomplete':'Compared exact line and Bezier segments within the same page and clip context',
    {duplicateMatchCount:matches,subpathsCompared:curveRecord.keys.length,complete:!uncertain});
  curveRecord.checks.duplicateGeometry=duplicate;
  record('duplicateGeometry',duplicate);
}
for(var i=0;i<details.length;i++)if(!appendReport(reports,details[i]))break;
if(total===0&&(args.expectedWidth!==undefined||args.expectedHeight!==undefined)){summary.dimensions.status='unknown';summary.dimensions.reason='No objects were available for requested dimensions';}
if(incomplete)for(var k=0;k<keys.length;k++){var aggregate=summary[keys[k]];if(aggregate.status!=='fail')aggregate.status='unknown';aggregate.reason='Object traversal incomplete';}
var passed=!incomplete;for(var k=0;k<keys.length;k++)if(summary[keys[k]].status!=='pass')passed=false;
var notChecked=[];
if(!args.checkFonts)notChecked.push('fonts');
if(!args.checkDuplicateGeometry)notChecked.push('duplicateGeometry');
if(!args.includePowerClips)notChecked.push('PowerClipContents');
if(args.allPages!==true)notChecked.push('otherPages');
var scope=(pageMode?'selected document pages':'active-page objects')+' and nested groups'+(args.includePowerClips?' and PowerClip contents':'');
return {scope:scope,scannedPages:scannedPages,restrictedToIds:args.ids||null,unit:scalar(unit),total:total,scanned:scanned,items:reports,checks:summary,counts:counts,passed:passed,incomplete:incomplete,truncated:truncated,reportsTruncated:reports.length<total,reasons:reasons,notChecked:notChecked};`
};

export function buildInspectionOperation(name, args = {}) {
  if (!name.startsWith('coreldraw_')) return null;
  const suffix = name.slice('coreldraw_'.length);
  if (!Object.hasOwn(bodies, suffix)) return null;
  const operation = { body: helpers + bodies[suffix], mutates: false, label: `MCP ${suffix.replaceAll('_', ' ')}` };
  if (suffix === 'production_preflight' && args.checkFonts) operation.finish = confirmPreflightFonts;
  return operation;
}

// A font missing from CorelDRAW's script font list may still be installed (Courier is a
// hidden macOS system font). Fonts macOS can open drop from fail to unknown, the same
// result preflight gives every listed font, and the summary counts follow.
export async function confirmPreflightFonts(result, lookup = macFontLookup) {
  const failed = (result.items ?? []).filter(item => item.checks?.fonts?.status === 'fail' && item.checks.fonts.currentFontInstalled === false && item.checks.fonts.font);
  if (!failed.length) return result;
  const found = await lookup([...new Set(failed.map(item => item.checks.fonts.font))]);
  if (!found) return result;
  const summary = result.checks.fonts;
  for (const item of failed) {
    if (!found[item.checks.fonts.font]) continue;
    item.checks.fonts = { ...item.checks.fonts, status: 'unknown', currentFontInstalled: true, installedBy: 'macos',
      reason: 'Installed according to macOS, though missing from the CorelDRAW font list; substitution history is unavailable' };
    summary.fail--; summary.unknown++; result.counts.fail--; result.counts.unknown++;
  }
  if (summary.fail === 0 && summary.status === 'fail') summary.status = 'unknown';
  return result;
}
