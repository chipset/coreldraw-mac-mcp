import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile),cli=fileURLToPath(new URL('../graphtec/cli.mjs',import.meta.url));
async function invoke(args){try{const r=await exec(process.execPath,[cli,...args]);return {code:0,value:JSON.parse(r.stdout)};}catch(e){let value;try{value=JSON.parse(e.stdout);}catch{value={error:e.message};}return {code:e.code,value};}}
test('CLI creates and inspects an offline demo and exports only GPGL movements',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'graphtec-cli-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'demo.graphtec.json');const demo=await invoke(['demo','--output',path]);assert.equal(demo.code,0,JSON.stringify(demo));
  const inspect=await invoke(['inspect','--job',path]);assert.equal(inspect.code,0);assert.match(inspect.value.sha256,/^[a-f0-9]{64}$/);
  const out=join(dir,'cut.gpgl');const exported=await invoke(['export-gpgl','--job',path,'--output',out,'--step','0.025']);assert.equal(exported.code,0,JSON.stringify(exported));
  const data=await readFile(out,'ascii');assert.match(data,/^M/);assert.doesNotMatch(data,/TB|IN|J1|!/);
  const duplicate=await invoke(['demo','--output',path]);assert.notEqual(duplicate.code,0);assert.match(duplicate.value.error,/exist|overwrite/i);
});
test('CLI refuses incomplete send requests and unknown flags with structured errors',async()=>{
  for(const args of [['send','--job','missing.json'],['inspect','--job','missing.json','--force'],['probe','--host','http://cutter/']]){
    const result=await invoke(args);assert.notEqual(result.code,0);assert.equal(typeof result.value.error,'string');
  }
});
test('CLI reports unknown commands instead of missing network flags',async()=>{
  const result=await invoke(['inspct','--job','x.json']);assert.notEqual(result.code,0);assert.match(result.value.error,/Unknown command: inspct/);
});

test('CLI builds a printable 10 mm calibration sheet and checks the export offline',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'graphtec-calibration-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const jobPath=join(dir,'calibration.json');
  const result=await invoke(['calibration','--output',jobPath,'--sheet-width','215.9','--sheet-height','279.4']);
  assert.equal(result.code,0,JSON.stringify(result));
  const {job,sha256}=result.value;
  assert.deepEqual(job.sheet,{widthMm:215.9,heightMm:279.4});
  assert.equal(job.artworkBounds.width,10);
  assert.equal(job.artworkBounds.height,10);
  assert.equal(job.paths.length,2);
  assert.ok(job.paths.every(path=>path.closed));
  assert.equal(job.paths[1].points.length,3);

  const plan=await invoke(['plan-gpgl','--job',jobPath,'--step','0.025']);
  assert.equal(plan.code,0,JSON.stringify(plan));
  assert.equal(plan.value.status,'offline-plan');
  assert.deepEqual(await readdir(dir),['calibration.json']);
  assert.equal(plan.value.sha256,sha256);
  assert.equal(plan.value.hardwareVerified,false);
  assert.equal(plan.value.completionVerified,false);
  assert.equal(plan.value.maxAxisRoundingMm,0);
  assert.deepEqual(plan.value.plottedBoundsMm,{feedMin:20,feedMax:30,crossfeedMin:20,crossfeedMax:30});

  const sheetPath=join(dir,'reference.svg');
  const printed=await invoke(['export-calibration-sheet','--job',jobPath,'--output',sheetPath]);
  assert.equal(printed.code,0,JSON.stringify(printed));
  const svg=await readFile(sheetPath,'utf8');
  assert.match(svg,/width="215\.9mm" height="279\.4mm"/);
  assert.equal([...svg.matchAll(/stroke="black"/g)].length,4);
  assert.match(svg,/<g fill="none" stroke="#777"/);
  assert.doesNotMatch(svg,/<text|stroke="red"/);

  const gpglPath=join(dir,'pen.gpgl');
  const exported=await invoke(['export-gpgl','--job',jobPath,'--output',gpglPath,'--step','0.025']);
  assert.equal(exported.code,0,JSON.stringify(exported));
  const bytes=await readFile(gpglPath);
  const hash=createHash('sha256').update(bytes).digest('hex');
  assert.equal(plan.value.programSha256,hash);
  assert.equal(exported.value.programSha256,hash);
  assert.equal(plan.value.bytes,bytes.length);
  assert.ok(bytes.toString('ascii').startsWith('M800,1200\x03D800,800\x03D1200,800\x03D1200,1200\x03D800,1200\x03M800,1200\x03'));

  job.paths[1].points.reverse();
  await writeFile(jobPath,JSON.stringify(job));
  const altered=await invoke(['export-calibration-sheet','--job',jobPath,'--output',join(dir,'altered.svg')]);
  assert.notEqual(altered.code,0);
  assert.match(altered.value.error,/not a standard CE8000 pen calibration job/);
});
test('CLI demo jobs accept cut order, overcut and weeding flags',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'graphtec-cli-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'weed.graphtec.json');
  const demo=await invoke(['demo','--output',path,'--cut-order','nearest','--overcut','0.5','--weed-margin','3','--weed-lines']);
  assert.equal(demo.code,0,JSON.stringify(demo));
  assert.equal(demo.value.job.version,2);
  assert.deepEqual({order:demo.value.job.cut.order,overcutMm:demo.value.job.cut.overcutMm,margin:demo.value.job.cut.weed.marginMm},{order:'nearest',overcutMm:0.5,margin:3});
  const plan=await invoke(['plan-gpgl','--job',path]);
  assert.equal(plan.code,0,JSON.stringify(plan));
  assert.equal(plan.value.weedPathCount,1);assert.equal(plan.value.cutOrder,'nearest');
  const bad=await invoke(['demo','--output',join(dir,'bad.json'),'--weed-lines']);
  assert.match(bad.value.error,/weed box margin/);
});
