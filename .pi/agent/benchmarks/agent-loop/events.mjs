import {StringDecoder} from 'node:string_decoder';
import {beginCompaction,endCompaction} from './metrics.mjs';

// Only fixed lifecycle fields survive parsing. Raw JSON (including thinking) is discarded.
export class LifecycleEvents {
 #decoder=new StringDecoder('utf8'); #parts=[]; #length=0; #current;
 constructor(clock,checkpoint=()=>null,onChange=()=>{}) {
  this.clock=clock;this.checkpoint=checkpoint;this.onChange=onChange;
  this.phase=0;this.firstAgentStartMs=null;this.compactions=[];this.errors=0;this.bytes=0;
 }
 feed(chunk) {
  this.bytes+=chunk.length;
  if(this.bytes>128*1024*1024){this.errors++;this.#parts=[];return;}
  const text=this.#decoder.write(chunk);let start=0;
  for(let end=text.indexOf('\n');end>=0;end=text.indexOf('\n',start)) {
   this.#append(text.slice(start,end));
   if(this.#length<=16*1024*1024)this.#line(this.#parts.join(''));
   this.#parts=[];this.#length=0;start=end+1;
  }
  this.#append(text.slice(start));
 }
 #append(text){this.#length+=text.length;if(this.#length<=16*1024*1024)this.#parts.push(text);else{this.errors++;this.#parts=[];}}
 #line(line) {
  if(!line.trim())return;
  let event;try{event=JSON.parse(line);}catch{this.errors++;return;}
  if(event?.type==='agent_start') {
   this.phase++;this.firstAgentStartMs??=this.clock();this.onChange();
  }else if(event?.type==='compaction_start') {
   if(this.#current||this.compactions.length>=128){this.errors++;return;}
   const checkpoint=this.checkpoint();
   this.#current=beginCompaction({phase:this.phase,responses:checkpoint?.responses??0,toolCalls:checkpoint?.toolCalls??0,grades:checkpoint?.grades??[],compactions:this.compactions},this.clock(),event.reason);
   this.onChange();
  }else if(event?.type==='compaction_end') {
   if(!this.#current){this.errors++;return;}
   const success=typeof event.result?.summary==='string'&&!event.aborted&&!event.errorMessage;
   let characters=0;if(success)for(const _ of event.result.summary)characters++;
   endCompaction(this.#current,this.clock(),success,success?characters:undefined);
   this.#current=undefined;this.onChange();
  }
  // Ignore legacy auto_compaction_* aliases so one compaction is counted once.
 }
 finish() {
  const tail=this.#decoder.end();if(this.#length||tail)this.errors++;
  this.#parts=[];this.#length=0;
  if(this.#current){this.#current.elapsedMs=Math.max(0,this.clock()-this.#current.startMs);this.#current.interrupted=true;this.#current.durationRightCensored=true;this.#current=undefined;}
  return this.snapshot();
 }
 snapshot(){return structuredClone({phase:this.phase,firstAgentStartMs:this.firstAgentStartMs,compactions:this.compactions,errors:this.errors,bytes:this.bytes});}
}
