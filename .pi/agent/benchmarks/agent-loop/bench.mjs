import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {runTests,testReceipt,gradeResult,readTestOutput} from './commands.mjs';
import {scopeBlock} from './scope.mjs';
const {Type}=createRequire('/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/package.json')('typebox');
export default function(pi) {
 const root=fs.realpathSync(process.env.PI_BENCH_ROOT), report=process.env.PI_BENCH_REPORT, arm=process.env.PI_BENCH_ARM;
 if(!report||!['raw','receipts'].includes(arm))throw Error('benchmark_configuration');
 const started=performance.now(), jobs=new Map();let busy=false,testId=0;
 const stats={version:1,originUnixMs:Date.now(),arm,profile:process.env.PI_BENCH_PROFILE,model:null,provider:null,originalContextWindow:null,effectiveContextWindow:null,phase:0,taskStartMs:null,requests:0,responses:0,activeAssistantMessages:0,peakReportedTokens:0,toolCalls:0,toolFailures:0,blockedTools:0,blockReasons:{busy:0,unknown_tool:0,invalid_path:0,unavailable_path:0,outside_fixture:0,protected_write:0},testRuns:0,testRecoveries:0,compactReceipts:0,testOutputBytes:0,testReturnedBytes:0,payloadBytes:0,payloadSamples:0,payloadIncomplete:0,input:0,output:0,cacheRead:0,cacheWrite:0,sdkCost:0,usageIncomplete:false,compactions:[],grades:[],elapsedMs:0};
 const save=()=>{stats.elapsedMs=performance.now()-started;fs.writeFileSync(report+'.tmp',JSON.stringify(stats),{mode:0o600});fs.renameSync(report+'.tmp',report);};
 const addUsage=u=>{if(!u||!Number.isFinite(u.totalTokens)||u.totalTokens<=0){stats.usageIncomplete=true;return;}stats.peakReportedTokens=Math.max(stats.peakReportedTokens,u.totalTokens);for(const k of ['input','output','cacheRead','cacheWrite']){if(!Number.isFinite(u[k])||u[k]<0)stats.usageIncomplete=true;else stats[k]+=u[k];}if(Number.isFinite(u.cost?.total)&&u.cost.total>=0)stats.sdkCost+=u.cost.total;else stats.usageIncomplete=true;};
 pi.on('session_start',(_e,ctx)=>{if(fs.realpathSync(ctx.cwd)!==root)throw Error('benchmark_cwd');stats.model=ctx.model?.id;stats.provider=ctx.model?.provider;stats.originalContextWindow=ctx.model?.contextWindow;if(ctx.model&&['stress32k','stress64k'].includes(stats.profile))ctx.model.contextWindow=stats.profile==='stress32k'?32768:65536;stats.effectiveContextWindow=ctx.model?.contextWindow;save();});
 pi.registerCommand('bench-self-test',{description:'Benchmark wiring check; no model request',handler:async()=>save()});
 pi.on('agent_start',()=>{stats.phase++;stats.taskStartMs??=performance.now()-started;save();});
 pi.on('message_start',e=>{if(e.message.role==='assistant'){stats.activeAssistantMessages++;save();}});
 pi.on('before_provider_request',e=>{stats.requests++;try{const size=Buffer.byteLength(JSON.stringify(e.payload));if(size<=32*1024*1024){stats.payloadBytes+=size;stats.payloadSamples++;}else stats.payloadIncomplete++;}catch{stats.payloadIncomplete++;}save();});
 pi.on('message_end',e=>{if(e.message.role==='assistant'){stats.activeAssistantMessages=Math.max(0,stats.activeAssistantMessages-1);stats.responses++;addUsage(e.message.usage);if(['error','aborted'].includes(e.message.stopReason))stats.usageIncomplete=true;save();}});
 pi.on('tool_result',e=>{if(e.isError)stats.toolFailures++;});
 pi.on('tool_call',e=>{
  stats.toolCalls++;
  const reason=busy&&e.toolName!=='bench_log'?'busy':scopeBlock(root,e.toolName,e.input);
  if(reason){stats.blockedTools++;stats.blockReasons[reason]++;save();return{block:true,reason:`Benchmark scope (${reason}): edit only src/ or cli.mjs; no tools may leave the fixture.`};}
 });
 pi.on('session_compact',e=>{addUsage(e.compactionEntry.usage);save();});
 pi.on('session_compact_failed',()=>{stats.usageIncomplete=true;save();});
 pi.on('agent_settled',async(_e,ctx)=>{
  if(stats.phase<1||stats.phase>3)return;
  const at=performance.now();busy=true;
  try{const result=await runTests(root,path.join(path.dirname(report),'grade-'+stats.phase),{phase:stats.phase,grade:true});
   stats.grades.push({phase:stats.phase,...gradeResult(result,stats.phase),elapsedMs:performance.now()-at});
  }catch{stats.grades.push({phase:stats.phase,passed:0,expected:[0,8,21,25][stats.phase],valid:false,elapsedMs:performance.now()-at});}
  finally{busy=false;save();}
 });
 pi.on('session_shutdown',()=>{if(stats.activeAssistantMessages>0)stats.usageIncomplete=true;save();});
 pi.registerTool({name:'bench_test',executionMode:'sequential',promptSnippet:'Run the supplied public suite with bench_test({phase:1|2|3}).',promptGuidelines:['Write code, including optional tests, only under src/ or cli.mjs. bench_test runs the supplied smoke suite, not added test files. The CLI is independently graded.'],label:'Benchmark public tests',description:'Run the fixed public test suite. Choose phase 1 for CSV/query, phase 2 or 3 for all library tests. CLI is independently graded. Full test output is recoverable with bench_log.',parameters:Type.Object({phase:Type.Integer({minimum:1,maximum:3})}),execute:async(_id,params,signal)=>{
  if(busy)throw Error('Tests are already running');busy=true;const id=++testId;
  try{const result=await runTests(root,path.join(path.dirname(report),'test-'+id),{phase:params.phase,signal});jobs.set(id,result.logPath);stats.testRuns++;
   const output=testReceipt(result,id,arm==='receipts');stats.testOutputBytes+=Buffer.byteLength(result.log);stats.testReturnedBytes+=Buffer.byteLength(output.text);if(output.compact)stats.compactReceipts++;save();
   return{content:[{type:'text',text:output.text}],details:{exitCode:result.code,testId:id,sourceHash:result.sourceHash},isError:result.code!==0||result.stopped};
  }finally{busy=false;}
 }});
 pi.registerTool({name:'bench_log',label:'Recover benchmark test output',description:'Read original output of a completed bench_test execution without rerunning it. Bounded to 4096 characters per call.',parameters:Type.Object({id:Type.Integer({minimum:1}),offset:Type.Optional(Type.Integer({minimum:0}))}),execute:async(_id,p)=>{const file=jobs.get(p.id);if(!file)throw Error('Unknown test evidence');stats.testRecoveries++;save();const body=readTestOutput(file).log,offset=p.offset??0;return{content:[{type:'text',text:body.slice(offset,offset+4096)+(offset+4096<body.length?'\n[More output available]':'')}],details:{}};}});
}
