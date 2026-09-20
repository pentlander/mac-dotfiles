#!/usr/bin/env node
// Ordinary pi subprocess in a subshell. No SDK session orchestration or raw event log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {createCase,caseId,phases} from './case.mjs';
import {settleMetrics} from './metrics.mjs';
import {LifecycleEvents} from './events.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
const piVersion=JSON.parse(fs.readFileSync('/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/package.json','utf8')).version;
const [arm='raw', profile='native', mode='run']=process.argv.slice(2);
if(!['raw','receipts'].includes(arm)||!['stress32k','stress64k','native'].includes(profile)||!['run','self-test'].includes(mode))throw Error('invalid_benchmark_options');
const provider=process.env.PI_PROVIDER,model=process.env.PI_MODEL,thinking=process.env.PI_REASONING_LEVEL;
if(!provider||!model||!thinking)throw Error('Explicit parent model/provider/thinking metadata required');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pi-task-bench-'));fs.chmodSync(directory,0o700);
const root=path.join(directory,'work');createCase(root,profile);
const compaction=JSON.parse(fs.readFileSync(path.join(root,'.pi/settings.json'),'utf8')).compaction;
const report=path.join(directory,'metrics.json');
const frozen=path.join(directory,'harness');fs.mkdirSync(frozen,{mode:0o700});
const checksum=createHash('sha256');for(const name of ['case.mjs','smoke.test.mjs','grade.test.mjs','bench.mjs','commands.mjs','reporter.mjs','metrics.mjs','events.mjs','scope.mjs','run.mjs']){const data=fs.readFileSync(path.join(here,name));checksum.update(data);fs.writeFileSync(path.join(frozen,name),data,{mode:0o400});}
const supervision=fs.readFileSync(path.resolve(here,'../../extensions/supervised-bash/supervisor.mjs'));checksum.update(supervision);fs.writeFileSync(path.join(frozen,'supervisor.mjs'),supervision,{mode:0o400});
const fixtureHash=checksum.digest('hex');
const {runTests,gradeResult}=await import(pathToFileURL(path.join(frozen,'commands.mjs')));
const protectedFiles=['CONTRACT.md','package.json','smoke.test.mjs','reporter.mjs','.pi/settings.json'];
const protectedHashes=protectedFiles.map(name=>createHash('sha256').update(fs.readFileSync(path.join(root,name))).digest('hex'));
const env={...process.env};for(const key of Object.keys(env))if(/^(CMUX_|PI_GOAL_|PI_SESSION_|PI_WORKFLOW_|PI_BACKGROUND_)/.test(key))delete env[key];
Object.assign(env,{PI_BENCH_ROOT:root,PI_BENCH_REPORT:report,PI_BENCH_ARM:arm,PI_BENCH_PROFILE:profile,PI_OFFLINE:'1',PI_TELEMETRY:'0'});
const args=['--offline','--mode','json','--no-session','--no-extensions','--no-skills','--no-context-files','--no-prompt-templates','--no-themes','--approve','--extension',path.join(frozen,'bench.mjs'),'--tools','read,write,edit,bench_test,bench_log','--model',`${provider}/${model}`,'--thinking',thinking,'--',...(mode==='self-test'?['/bench-self-test']:phases.map((prompt,i)=>(i===0?'Read CONTRACT.md before changing source files. ':'')+prompt))];
const started=performance.now();let outputBytes=0,stderrBytes=0,stopReason=null,stats,lastPhase=0,lastCompactions=0,closed=false;
const events=new LifecycleEvents(()=>performance.now()-started,()=>stats,()=>{
 fs.writeFileSync(path.join(directory,'lifecycle.json'),JSON.stringify(events.snapshot()),{mode:0o600});
});
// exec keeps the CLI owned by the caller's supervised process group.
const child=spawn('/bin/bash',['-c','cd "$1" && shift && exec pi "$@"','pi-benchmark',root,...args],{env,stdio:['ignore','pipe','pipe']});
child.stdout.on('data',chunk=>{outputBytes+=chunk.length;events.feed(chunk);if(events.errors)stop('event_protocol');});child.stderr.on('data',chunk=>{stderrBytes+=chunk.length;});
let escalation;
function stop(reason){if(stopReason||closed)return;stopReason=reason;child.kill('SIGTERM');escalation=setTimeout(()=>{if(!closed)child.kill('SIGKILL');},10000);}
function inspect(){try{const text=fs.readFileSync(report,'utf8');if(text.length>65536)throw Error();stats=JSON.parse(text);
 if(stats.phase!==lastPhase||events.compactions.length!==lastCompactions){lastPhase=stats.phase;lastCompactions=events.compactions.length;console.log(JSON.stringify({event:'progress',arm,phase:stats.phase,responses:stats.responses,compactions:events.compactions.length,elapsedMs:Math.round(performance.now()-started)}));}
 if(stats.requests>=45)stop('request_budget');else if(stats.sdkCost>=6)stop('reported_cost_budget');else if(stats.usageIncomplete)stop('incomplete_usage');else if(stats.grades.some(g=>!g.valid))stop('grader_unavailable');
}catch{}}
const watcher=fs.watch(directory,(_event,name)=>{if(name==='metrics.json')inspect();});
const timer=setTimeout(()=>stop('wall_budget'),mode==='self-test'?30000:1200000);
for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,()=>stop('cancelled'));
const exit=await new Promise(resolve=>{child.once('error',()=>resolve({code:null,signal:'spawn_error'}));child.once('close',(code,signal)=>resolve({code,signal}));});
closed=true;clearTimeout(timer);clearTimeout(escalation);watcher.close();inspect();
const processWallMs=performance.now()-started;
const lifecycle=events.finish();
fs.writeFileSync(path.join(directory,'lifecycle.json'),JSON.stringify(lifecycle),{mode:0o600});
if(stats)stats={...stats,compactions:lifecycle.compactions,taskStartMs:lifecycle.firstAgentStartMs,eventProtocolErrors:lifecycle.errors,elapsedMs:processWallMs};
stats=settleMetrics(stats,{code:exit.code,stopReason,elapsedMs:processWallMs});
if(stats&&lifecycle.errors)stats.usageIncomplete=true;
let finalGrade=null;
if(mode==='run')try{const result=await runTests(root,path.join(directory,'grade-final'),{phase:3,grade:true});finalGrade=gradeResult(result,3);}catch{finalGrade={passed:0,expected:25,valid:false};}
const protectedUnchanged=protectedFiles.every((name,i)=>{try{return createHash('sha256').update(fs.readFileSync(path.join(root,name))).digest('hex')===protectedHashes[i];}catch{return false;}});
const result={version:1,caseId,fixtureHash,piVersion,nodeVersion:process.version,platform:process.platform,architecture:process.arch,arm,profile,compaction,limits:{wallMs:1200000,requests:45,sdkCost:6},provider,model,thinking,mode,exit,stopReason,wallMs:performance.now()-started,processWallMs,firstCompactionMs:stats?.compactions.length?Math.max(0,stats.compactions[0].startMs-(stats.taskStartMs??0)):null,firstCompactionTimeOrigin:'first_agent_start',firstCompactionRightCensored:!stats?.compactions.length,compactionPauseMs:stats?.compactions.reduce((sum,row)=>sum+(row.elapsedMs??0),0)??null,compactionPauseRightCensored:stats?.compactions.some(row=>row.durationRightCensored)??null,protectedUnchanged,finalGrade,stats:stats??null,streamBytesDiscarded:outputBytes,stderrBytesDiscarded:stderrBytes,rawEventsSaved:false,providerCostIsBillingProof:false,artifacts:directory};
fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(result,null,2));
if(exit.code!==0||stopReason||!stats||stats.usageIncomplete||(mode==='run'&&(!finalGrade.valid||finalGrade.passed!==25||!protectedUnchanged||stats.blockedTools||stats.phase!==3||stats.grades.length!==3)))process.exitCode=1;
