// Count-only lifecycle accounting. Never accepts or retains message/summary bodies.
export function beginCompaction(stats, now, reason) {
 const row={startMs:now,elapsedMs:null,phase:stats.phase,responses:stats.responses,toolCalls:stats.toolCalls,lastGradePassed:stats.grades.at(-1)?.passed??0,reason:['manual','threshold','overflow'].includes(reason)?reason:'unknown',success:null,interrupted:false};
 stats.compactions.push(row);return row;
}
export function endCompaction(row, now, success, summaryCharacters) {
 if(!row||row.success!==null)return false;
 row.elapsedMs=Math.max(0,now-row.startMs);row.success=success;
 if(success&&Number.isSafeInteger(summaryCharacters)&&summaryCharacters>=0)row.summaryCharacters=summaryCharacters;
 return true;
}
export function settleMetrics(stats, {code,stopReason,elapsedMs}) {
 if(!stats)return null;
 const result=structuredClone(stats);
 // Abnormal termination can discard the final stream usage before extension hooks run.
 if(code!==0||stopReason||result.activeAssistantMessages>0)result.usageIncomplete=true;
 for(const row of result.compactions)if(row.success===null){row.interrupted=true;row.elapsedMs=Math.max(0,elapsedMs-row.startMs);row.durationRightCensored=true;result.usageIncomplete=true;}
 return result;
}
