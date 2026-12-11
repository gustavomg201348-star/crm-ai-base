// Local-only genuine build contention. No server, worker or external provider is started.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createWriteStream,readFileSync,writeFileSync} from 'node:fs';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
const output=resolve(process.env.CAMPAIGN_ANALYTICS_LOAD_OUTPUT??''),log=resolve(process.env.CAMPAIGN_ANALYTICS_BUILD_LOG??'');
for(const file of [output,log]){const rel=relative(resolve(tmpdir()),file);assert(rel&&!rel.startsWith('..')&&!isAbsolute(rel));}
const base=resolve(process.env.CAMPAIGN_ANALYTICS_BASELINE_ROOT??'');
assert.equal(execFileSync('git',['-C',base,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),'25064aeb2057dd114c07604ebc20d6a76f618614');
const manifest=JSON.parse(readFileSync(process.env.CAMPAIGN_ANALYTICS_LOAD_MANIFEST,'utf8'));
const primary=manifest.fixtures.find(f=>f.size===3000),secondary=manifest.fixtures.find(f=>f.size===1000);assert(primary&&secondary);
const {analyticsHarness}=await import(pathToFileURL(join(process.cwd(),'scripts/campaign-analytics-test-support.ts')).href);
const {campaignAnalytics:baseline}=await import(pathToFileURL(join(base,'src/lib/campaign-analytics.service.ts')).href);
const harnesses=[await analyticsHarness(),await analyticsHarness(),await analyticsHarness()],samples=[];
let build,buildExit=null,buildFailed=false;
const stream=createWriteStream(log);
try{
  let markReady,markFailed;const ready=new Promise((yes,no)=>{markReady=yes;markFailed=no;});let tail='';
  build=spawn(process.platform==='win32'?'cmd.exe':'npm',process.platform==='win32'?['/d','/s','/c','npm.cmd run build']:['run','build'],{
    cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,
      OPENCREDIT_MATERIALIZATION_WORKER_ENABLED:'false',OPENAI_API_KEY:'',NEXT_TELEMETRY_DISABLED:'1'}});
  build.on('error',error=>{buildFailed=true;markFailed(error);});
  const complete=new Promise(resolve=>build.on('close',code=>{buildExit=code;stream.end();if(code!==0)buildFailed=true;
    markFailed(Error('BUILD_EXITED_BEFORE_LOAD_BARRIER'));resolve(code);}));
  for(const source of [build.stdout,build.stderr])source.on('data',chunk=>{stream.write(chunk);tail=(tail+chunk.toString()).slice(-2000);
    if(tail.includes('Creating an optimized production build'))markReady();});
  await ready;
  for(let round=0;round<5;round++)for(const variant of round%2?['patch','baseline']:['baseline','patch']){
    const buildActive=buildExit===null&&!buildFailed;
    const outcomes=await Promise.all(harnesses.map(async(h,index)=>{
      const fixture=index===2?secondary:primary,service=variant==='patch'?h.campaignAnalytics:baseline;
      const result=await h.measured(()=>service(h.db,fixture.companyId,h.filters(),'dashboard','postgresql'));
      if(result.metrics.ok){assert.equal(result.data.metrics.selected,fixture.size);assert(result.data.logs.length<=50);}
      else assert(['57014',null].includes(result.metrics.sqlState)&&['P2010','P2028'].includes(result.metrics.prismaCode));
      return {round,variant,reader:index,size:fixture.size,buildActive,...result.metrics};
    }));
    for(const outcome of outcomes)outcome.buildActiveAtEnd=buildExit===null&&!buildFailed;
    samples.push(...outcomes);writeFileSync(output,JSON.stringify({samples,buildExit,buildFailed,
      note:'Three independent clients, two tenants, same five rounds per variant, alternating order during a real local build. No synthetic delays. Concurrent heap deltas are process-wide and cannot be attributed to a single request.'},null,2));
    console.log(JSON.stringify({event:'ANALYTICS_LOAD_ROUND',round,variant,buildActive,passed:outcomes.filter(o=>o.ok).length,total:outcomes.length}));
    assert(outcomes.filter(o=>o.variant==='patch').every(o=>o.ok),'PATCH_FAILED_UNDER_BUILD_LOAD');
  }
  await complete;assert.equal(buildExit,0,'BUILD_FAILED');
  writeFileSync(output,JSON.stringify({samples,buildExit,buildFailed,
    note:'Three independent clients, two tenants, same five rounds per variant, alternating order during a real local build. Concurrent heap deltas are process-wide, not per-request. buildActive is recorded for every batch; only active batches qualify as build contention.'},null,2));
  assert(samples.filter(s=>s.variant==='patch'&&s.buildActive&&s.buildActiveAtEnd).length>=3,'NO_BUILD_LOAD_EVIDENCE');
}finally{
  for(const h of harnesses.reverse())await h.close();
  if(build&&buildExit===null)await new Promise(resolve=>build.once('close',resolve));
}
