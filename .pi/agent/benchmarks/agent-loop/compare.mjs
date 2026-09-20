import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const finite=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const median=values=>{const v=[...values].sort((a,b)=>a-b);return v.length%2?v[(v.length-1)/2]:(v[v.length/2-1]+v[v.length/2])/2;};
const gain=(a,b)=>a>0?(a-b)/a:null;
const signature=r=>JSON.stringify([r.caseId,r.fixtureHash,r.piVersion,r.nodeVersion,r.platform,r.architecture,r.profile,r.compaction,r.limits,r.provider,r.model,r.thinking,r.stats?.originalContextWindow,r.stats?.effectiveContextWindow]);
export function compare(runs) {
 if(!Array.isArray(runs)||!runs.length||runs.length>6)throw Error('comparison_unavailable');
 const configComplete=r=>r.caseId==='mini-db-v1'&&/^[a-f0-9]{64}$/.test(r.fixtureHash??'')&&['piVersion','nodeVersion','provider','model','thinking','platform','architecture'].every(k=>typeof r[k]==='string'&&r[k].length>0&&r[k].length<128)&&['stress32k','stress64k','native'].includes(r.profile)&&r.compaction?.enabled===true&&finite(r.compaction.reserveTokens)&&finite(r.compaction.keepRecentTokens)&&finite(r.limits?.wallMs)&&finite(r.stats?.effectiveContextWindow);
 const configMatch=runs.every(r=>configComplete(r)&&signature(r)===signature(runs[0]));
 const independent=runs.every(r=>typeof r.artifacts==='string'&&Number.isSafeInteger(r.stats?.originUnixMs))&&new Set(runs.map(r=>r.artifacts)).size===runs.length&&new Set(runs.map(r=>r.stats?.originUnixMs)).size===runs.length;
 const chronological=runs.every((r,i)=>i===0||r.stats.originUnixMs>runs[i-1].stats.originUnixMs);
 const rows=runs.map((r,index)=>{
  const reasons=[],s=r.stats??{},g=r.finalGrade??{};
  if(r.mode!=='run'||r.exit?.code!==0||r.exit?.signal||r.stopReason)reasons.push('run_incomplete');
  if(s.usageIncomplete!==false||s.activeAssistantMessages!==0||!finite(s.sdkCost)||!finite(r.wallMs)||r.wallMs===0||!(s.requests>0&&s.responses>0&&s.input+s.output+s.cacheRead+s.cacheWrite>0))reasons.push('accounting_incomplete');
  if(g.valid!==true||g.passed!==25||g.expected!==25||g.code!==0)reasons.push('quality_failed');
  if(r.protectedUnchanged!==true||s.blockedTools!==0)reasons.push('scope_failed');
  if(s.phase!==3||s.grades?.length!==3||s.grades.some(g=>g.valid!==true))reasons.push('progress_unavailable');
  if(s.eventProtocolErrors!==0||!Array.isArray(s.compactions)||s.compactions.some(c=>c.success!==true||c.durationRightCensored)||r.compactionPauseRightCensored!==false)reasons.push('lifecycle_incomplete');
  if(!['raw','receipts'].includes(r.arm)||!configMatch)reasons.push('configuration_mismatch');
  if(!independent||!chronological)reasons.push('duplicate_or_unordered_trial');
  return {index:index+1,arm:['raw','receipts'].includes(r.arm)?r.arm:'unknown',eligible:!reasons.length,reasons,seconds:finite(r.wallMs)?r.wallMs/1000:null,sdkCost:s.usageIncomplete===false&&finite(s.sdkCost)?s.sdkCost:null,completedResponseSdkCost:finite(s.sdkCost)?s.sdkCost:null,passed:finite(g.passed)?g.passed:null,compactions:Array.isArray(s.compactions)?s.compactions.length:null,firstCompactionSeconds:finite(r.firstCompactionMs)?r.firstCompactionMs/1000:null,firstCompactionRightCensored:r.firstCompactionRightCensored===true,compactionPauseSeconds:finite(r.compactionPauseMs)?r.compactionPauseMs/1000:null};
 });
 const raw=rows.filter(r=>r.arm==='raw'),receipts=rows.filter(r=>r.arm==='receipts');
 const report={version:1,configurationMatched:configMatch,rows,positive:false,decision:'insufficient_matched_runs',smallSample:true,billedCostMeasured:false};
 if(!rows.every(r=>r.eligible)){report.decision='ineligible_run_retained';return report;}
 if(raw.length!==3||receipts.length!==3)return report;
 if(rows.map(r=>r.arm).join(',')!=='raw,receipts,receipts,raw,raw,receipts'){report.decision='sequence_mismatch';return report;}
 const pairs=[];for(let i=0;i<6;i+=2){const a=rows.slice(i,i+2).find(r=>r.arm==='raw'),b=rows.slice(i,i+2).find(r=>r.arm==='receipts');pairs.push({runtimeGain:gain(a.seconds,b.seconds),sdkCostGain:gain(a.sdkCost,b.sdkCost)});}
 const runtimeGain=gain(median(raw.map(r=>r.seconds)),median(receipts.map(r=>r.seconds))),sdkCostGain=gain(median(raw.map(r=>r.sdkCost)),median(receipts.map(r=>r.sdkCost)));
 const runtimeWin=runtimeGain>=0.1&&sdkCostGain!==null&&sdkCostGain>=-0.1&&pairs.every(p=>p.runtimeGain>0);
 const costWin=sdkCostGain!==null&&sdkCostGain>=0.1&&runtimeGain>=-0.1&&pairs.every(p=>p.sdkCostGain>0);
 Object.assign(report,{pairs,medianRuntimeGain:runtimeGain,medianSdkCostGain:sdkCostGain,positive:runtimeWin||costWin,decision:runtimeWin||costWin?'repeatable_benchmark_gain':'acceptance_not_met'});
 return report;
}
function readResult(file) {
 if(path.basename(file)!=='result.json'||!path.basename(path.dirname(file)).startsWith('pi-task-bench-'))throw Error('comparison_unavailable');
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{const st=fs.fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||st.size>256*1024)throw Error('comparison_unavailable');return JSON.parse(fs.readFileSync(fd,'utf8'));}finally{fs.closeSync(fd);}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
 try{console.log(JSON.stringify(compare(process.argv.slice(2).map(readResult)),null,2));}
 catch{console.error('Comparison unavailable: invalid or mismatched benchmark evidence.');process.exitCode=1;}
}
