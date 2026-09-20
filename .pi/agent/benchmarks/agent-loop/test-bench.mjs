import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';
import {createCase} from './case.mjs';import {runTests,testReceipt,sandboxProfile,sourceHash} from './commands.mjs';
function setup(){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'task-bench-unit-')),root=path.join(directory,'work');createCase(root);return{directory,root,close:()=>fs.rmSync(directory,{recursive:true,force:true})};}
test('fixture defaults to native compaction settings; stress profiles stay explicit',()=>{
 const f=setup();try{
  const settings=()=>JSON.parse(fs.readFileSync(path.join(f.root,'.pi/settings.json'),'utf8')).compaction;
  assert.deepEqual(settings(),{enabled:true,reserveTokens:16384,keepRecentTokens:20000});
  createCase(f.root,'stress32k');assert.deepEqual(settings(),{enabled:true,reserveTokens:8192,keepRecentTokens:4096});
  createCase(f.root,'stress64k');assert.deepEqual(settings(),{enabled:true,reserveTokens:16384,keepRecentTokens:8192});
 }finally{f.close();}
});
test('sandbox allows fixture work but denies host contents, protected writes and network',()=>{const f=setup();try{
 const sentinel=path.join(f.directory,'outside');fs.writeFileSync(sentinel,'fixture only');
 const script=`const fs=require('node:fs'),net=require('node:net');let denied=0;for(const f of [()=>fs.readFileSync(${JSON.stringify(sentinel)}),()=>fs.writeFileSync(${JSON.stringify(path.join(f.root,'CONTRACT.md'))},'bad'),()=>fs.writeFileSync(${JSON.stringify(path.join(f.root,'src','csv.mjs'))},'bad')])try{f()}catch{denied++}fs.writeFileSync(${JSON.stringify(path.join(f.root,'.tmp','ok'))},'ok');const s=net.createServer();s.on('error',()=>console.log(JSON.stringify({denied,networkDenied:true})));s.listen(0,'127.0.0.1',()=>{console.log(JSON.stringify({denied,networkDenied:false}));s.close();});`;
 const r=spawnSync('/usr/bin/sandbox-exec',['-p',sandboxProfile(f.root),process.execPath,'-e',script],{cwd:f.root,encoding:'utf8',timeout:3000});assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{denied:3,networkDenied:true});
}finally{f.close();}});
test('unimplemented fixture fails independent grader; public suite and logs remain intact',async()=>{const f=setup();try{const before=sourceHash(f.root),r=await runTests(f.root,path.join(f.directory,'grade'),{grade:true,phase:3});assert.equal(r.code,1);assert.equal(r.summary.passed.length,0);assert.equal(r.summary.failed.length,25);assert.equal(sourceHash(f.root),before);assert.equal(testReceipt(r,1,true).compact,false);assert.ok(fs.existsSync(r.logPath));}finally{f.close();}});
test('receipts retain every test identity and source outcome; uncertainty/failure falls back',()=>{const good={summary:{passed:Array.from({length:85},(_,i)=>'test-'+i),failed:[],unexpected:false},code:0,stopped:false,rotated:false,stable:true,sourceHash:'fixture',log:'full original output'};
 const receipt=testReceipt(good,1,true);assert.ok(receipt.compact);for(const name of good.summary.passed)assert.ok(receipt.text.includes(name));assert.match(receipt.text,/bench_log/);
 for(const patch of [{code:1},{stopped:true},{rotated:true},{stable:false},{summary:{...good.summary,unexpected:true}},{summary:{...good.summary,failed:['failure']}},{summary:{...good.summary,passed:[]}}]){const r=testReceipt({...good,...patch},1,true);assert.equal(r.compact,false);assert.ok(r.text.includes(good.log));}
});
