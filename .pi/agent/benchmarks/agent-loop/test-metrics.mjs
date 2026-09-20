import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {LifecycleEvents} from './events.mjs';import {settleMetrics} from './metrics.mjs';import {readTestOutput,gradeResult} from './commands.mjs';
const emit=(reader,event)=>reader.feed(Buffer.from(JSON.stringify(event)+'\n'));
test('full lifecycle timing ignores auto aliases and discards all event content',()=>{
 let clock=5;const reader=new LifecycleEvents(()=>clock,()=>({responses:7,toolCalls:10,grades:[{passed:8}]}));
 emit(reader,{type:'agent_start'});clock=20;emit(reader,{type:'compaction_start',reason:'threshold'});emit(reader,{type:'auto_compaction_start'});
 const privateLine=Buffer.from(JSON.stringify({type:'message_update',data:'PRIVATE_FIXTURE 🌱'})+'\n');for(const byte of privateLine)reader.feed(Buffer.from([byte]));
 clock=65;emit(reader,{type:'compaction_end',aborted:false,result:{summary:'🌱'}});emit(reader,{type:'auto_compaction_end'});
 const result=reader.finish();assert.equal(result.errors,0);assert.equal(result.firstAgentStartMs,5);assert.equal(result.compactions.length,1);assert.equal(result.compactions[0].elapsedMs,45);assert.equal(result.compactions[0].lastGradePassed,8);assert.equal(result.compactions[0].summaryCharacters,1);assert.doesNotMatch(JSON.stringify(result),/PRIVATE_FIXTURE|🌱|summary"/);
});
test('an interrupted compaction records its start and a censored pause',()=>{
 let clock=100;const reader=new LifecycleEvents(()=>clock);emit(reader,{type:'agent_start'});emit(reader,{type:'compaction_start',reason:'manual'});clock=350;
 const result=reader.finish();assert.equal(result.compactions.length,1);assert.equal(result.compactions[0].success,null);assert.equal(result.compactions[0].elapsedMs,250);assert.equal(result.compactions[0].durationRightCensored,true);
});
test('normal missing usage, signals and wall stops cannot claim complete accounting',()=>{
 const initial={usageIncomplete:false,activeAssistantMessages:0,compactions:[]};
 for(const end of [{code:143,stopReason:'wall_budget'},{code:null,stopReason:'cancelled'},{code:1,stopReason:null}])assert.equal(settleMetrics(initial,{...end,elapsedMs:20}).usageIncomplete,true);
 assert.equal(settleMetrics({...initial,activeAssistantMessages:1},{code:0,elapsedMs:20}).usageIncomplete,true);
 assert.equal(settleMetrics(initial,{code:0,elapsedMs:20}).usageIncomplete,false);assert.equal(initial.usageIncomplete,false);
});
test('malformed, partial, duplicate and over-budget event records fail without content leakage',()=>{
 const broken=new LifecycleEvents(()=>0);broken.feed(Buffer.from('PRIVATE_FIXTURE\n'));emit(broken,{type:'compaction_end',result:{summary:'PRIVATE_FIXTURE'}});broken.feed(Buffer.from('{"private":"PRIVATE_FIXTURE'));assert.equal(broken.finish().errors,3);assert.doesNotMatch(JSON.stringify(broken.snapshot()),/PRIVATE_FIXTURE/);
 const huge=new LifecycleEvents(()=>0);huge.feed(Buffer.alloc(16*1024*1024+1,120));assert.ok(huge.finish().errors);assert.ok(JSON.stringify(huge.snapshot()).length<200);
});
test('measurement trailer is excluded from raw TAP and incomplete graders are unavailable',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bench-log-unit-'));try{const file=path.join(dir,'log'),summary={passed:['case'],failed:[]};fs.writeFileSync(file,'TAP version 13\nok 1 - case\n\nBENCH_RESULT:'+JSON.stringify(summary)+'\n');const result=readTestOutput(file);assert.equal(result.log,'TAP version 13\nok 1 - case\n');assert.deepEqual(result.summary,summary);
 const fixture={summary:{passed:Array.from({length:8},(_,i)=>'grade:'+i),failed:[]},stable:true,stopped:false,rotated:false,code:0};assert.equal(gradeResult(fixture,1).passed,8);
 for(const patch of [{summary:null},{summary:{passed:{},failed:[]}},{code:1},{stable:false},{summary:{passed:['grade:1'],failed:[]}}])assert.equal(gradeResult({...fixture,...patch},1).valid,false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
