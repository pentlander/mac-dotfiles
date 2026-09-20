import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createJiti} from '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.mjs';
const root='/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent';
const jiti=createJiti(import.meta.url,{alias:{
 '@mariozechner/pi-coding-agent':root+'/dist/index.js',
 '@mariozechner/pi-ai':root+'/node_modules/@earendil-works/pi-ai/dist/index.js',
 '@mariozechner/pi-tui':root+'/node_modules/@earendil-works/pi-tui/dist/index.js',
 '@sinclair/typebox':root+'/node_modules/typebox/build/index.mjs',
}});
const extension=await jiti.import('./index.ts',{default:true});
const {appendSourceExcerpts,navigationRanges}=jiti('./source-excerpts.ts');
const tools=new Map();extension({registerTool:t=>tools.set(t.name,t),on(){}});const tool=tools.get('code_nav');
function fixture(t,files){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pi-nav-source-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for(const [name,body] of Object.entries(files)){const file=path.join(dir,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);}
 return dir;
}
const call=(dir,params,signal)=>tool.execute('source-test',params,signal,undefined,{cwd:dir});
const text=r=>r.content[0].text;
const sample='// file scope\nexport function alpha(x: number) {\n  return x + 1;\n}\n\nexport function beta() {\n  return "🦊";\n}\n';
function direct(dir,lookup,patch={}){
 return appendSourceExcerpts({text:lookup,lookup,action:'outline',target:dir,isDirectory:true,cwd:dir,
  startedAt:Infinity,maxBytes:50*1024,maxLines:2000,...patch});
}
function assertBounded(body){assert.ok(Buffer.byteLength(body)<=50*1024);assert.ok(body.split('\n').length<=2000);}

test('source inclusion is opt-in; default and false preserve the CLI output and result shape',async t=>{
 const dir=fixture(t,{'a.ts':sample});assert.equal(tool.parameters.properties.includeSource.type,'boolean');
 for(const action of ['outline','symbols','inspect','scope']){
  const params={path:'a.ts',action,...(action==='inspect'?{symbol:'alpha'}:action==='scope'?{line:3}:{})};
  const args=['symbols',path.join(dir,'a.ts'),'--action',action,...(params.symbol?['--symbol',params.symbol]:[]),...(params.line?['--line',String(params.line)]:[])];
  const expected=execFileSync('code-search',args,{cwd:dir,encoding:'utf8'});
  const a=await call(dir,params),b=await call(dir,{...params,includeSource:false});
  assert.equal(text(a),expected);assert.equal(text(b),expected);assert.equal('source' in a.details,false);
  assert.deepEqual({...a.details,parseTimeMs:0},{...b.details,parseTimeMs:0});
 }
});
test('outline and flat lookup bundle exact numbered source lines with filters and signatures',async t=>{
 const dir=fixture(t,{'a.ts':sample});
 for(const action of ['outline','symbols']){
  const r=await call(dir,{path:'@a.ts',action,kind:'function',namePattern:'^alpha$',signatures:true,includeSource:true});
  assert.equal(r.details.source.included,1);assert.equal(r.details.source.omitted,0);
  assert.ok(text(r).includes('"a.ts":2-4\n2: export function alpha(x: number) {\n3:   return x + 1;\n4: }'));
  assert.ok(!text(r).includes('return "🦊"'));assertBounded(text(r));
 }
});
test('directory lookup expands files safely, including unusual paths and external requested roots',async t=>{
 const dir=fixture(t,{'odd ) ── name.ts':sample,'nested/b.ts':'export function alpha() { return 22; }\n'});
 const cwd=fixture(t,{});
 const r=await call(cwd,{path:dir,namePattern:'^alpha$',includeSource:true});
 assert.equal(r.details.source.included,2);assert.equal(r.details.source.omitted,0);
 assert.ok(text(r).includes('3:   return x + 1;'));assert.ok(text(r).includes('1: export function alpha() { return 22; }'));
 assertBounded(text(r));
});
test('inspect expands only its target, and scope only its innermost definition',async t=>{
 const dir=fixture(t,{'a.ts':'// scope\nclass Box {\n  alpha() {\n    return this.beta();\n  }\n  beta() { return 1; }\n}\n'});
 const inspect=await call(dir,{path:'a.ts',action:'inspect',symbol:'Box::alpha',include:['calls'],includeSource:true});
 assert.equal(inspect.details.source.included,1);assert.ok(text(inspect).includes('"a.ts":3-5'));assert.ok(!text(inspect).includes('6:'));
 const scope=await call(dir,{path:'a.ts',action:'scope',line:4,includeSource:true});
 assert.equal(scope.details.source.included,1);assert.ok(text(scope).includes('"a.ts":3-5'));assert.ok(!text(scope).includes('2: class'));
});
test('nested and same-line definitions do not repeat already included source',async t=>{
 const dir=fixture(t,{'a.ts':'class Box {\n  alpha() { return 1; }\n  beta() { return 2; }\n}\n'});
 const r=await call(dir,{path:'a.ts',includeSource:true});assert.equal(r.details.source.included,1);assert.equal(r.details.source.covered,2);
 assert.equal(text(r).split('3:   beta()').length-1,1);
 fs.writeFileSync(path.join(dir,'same.ts'),'function a() {} function b() {}');
 const same=await call(dir,{path:'same.ts',includeSource:true});assert.equal(same.details.source.included,1);assert.equal(same.details.source.covered,1);
});
test('oversized parent is omitted without hiding smaller nested definitions',async t=>{
 const dir=fixture(t,{'a.ts':'class Box {\n'+Array.from({length:130},()=> '  // padding\n').join('')+'  alpha() { return 1; }\n}\n'});
 const r=await call(dir,{path:'a.ts',includeSource:true});assert.equal(r.details.source.included,1);assert.equal(r.details.source.omitted,1);
 assert.ok(text(r).includes('120-line symbol limit'));assert.ok(text(r).includes('132:   alpha()'));assertBounded(text(r));
});
test('five-excerpt cap preserves navigation locations for omitted definitions',async t=>{
 const dir=fixture(t,{'a.ts':Array.from({length:8},(_,i)=>`function f${i}() { return ${i}; }`).join('\n')});
 const r=await call(dir,{path:'a.ts',includeSource:true});assert.equal(r.details.source.included,5);assert.equal(r.details.source.omitted,3);
 assert.ok(text(r).includes('f7 (fn L8)'));assert.ok(text(r).includes('5-excerpt limit'));assertBounded(text(r));
});
test('global source byte and line caps do not truncate individual implementations',async t=>{
 const dir=fixture(t,{'a.ts':Array.from({length:5},(_,i)=>`function f${i}() { return "${'x'.repeat(4000)}"; }`).join('\n')});
 const r=await call(dir,{path:'a.ts',includeSource:true});assert.ok(r.details.source.included<5);assert.ok(r.details.source.included>0);
 assert.ok(text(r).includes('combined source/output limit'));assertBounded(text(r));
 fs.writeFileSync(path.join(dir,'b.ts'),Array.from({length:5},(_,i)=>`function f${i}() {\n${'  // line\n'.repeat(98)}}`).join('\n'));
 const lines=await call(dir,{path:'b.ts',includeSource:true});assert.equal(lines.details.source.included,3);assert.ok(text(lines).includes('combined source/output limit'));
});
test('Unicode, CRLF and no final newline retain source characters',async t=>{
 const body='function alpha() {\r\n  return "🙂é";\r\n}',dir=fixture(t,{'a.ts':body});
 const r=await call(dir,{path:'a.ts',includeSource:true});assert.equal(r.details.source.included,1);
 assert.ok(text(r).includes('1: function alpha() {\r\n2:   return "🙂é";\r\n3: }'));
});
test('long UTF-8 lines and large files are omitted explicitly instead of sliced',async t=>{
 const dir=fixture(t,{'a.ts':`function big() { return "${'🦊'.repeat(2500)}"; }`,'b.ts':'function small() {}\n/*'+'x'.repeat(1024*1024)+'*/'});
 const r=await call(dir,{path:'a.ts',includeSource:true});assert.equal(r.details.source.included,0);assert.ok(text(r).includes('8 KiB symbol limit'));assertBounded(text(r));
 const big=await call(dir,{path:'b.ts',includeSource:true});assert.equal(big.details.source.included,0);assert.ok(text(big).includes('file exceeds 1 MiB'));
});
test('no matches, file scope, missing targets and backend errors do not invent source',async t=>{
 const dir=fixture(t,{'a.ts':sample});
 for(const params of [{path:'a.ts',namePattern:'NOT_PRESENT'},{path:'a.ts',action:'scope',line:1}]){
  const r=await call(dir,{...params,includeSource:true});assert.equal(r.details.source.included,0);assert.equal(r.details.source.omitted,0);
 }
 for(const params of [{path:'missing.ts'},{path:'a.ts',action:'inspect',symbol:'NOT_PRESENT'}]){
  const r=await call(dir,{...params,includeSource:true});assert.equal(r.isError,true);assert.equal(r.details.source,undefined);
 }
});
test('Python, Rust and Markdown definitions use their native line ranges',async t=>{
 const dir=fixture(t,{'a.py':'def alpha(x):\n    return x + 1\n','a.rs':'fn alpha(x: i32) -> i32 {\n    x + 1\n}\n','a.md':'# No symbols found in this title\nActual section content.\n'});
 for(const [file,expected] of [['a.py','2:     return x + 1'],['a.rs','2:     x + 1'],['a.md','2: Actual section content.']]){
  const r=await call(dir,{path:file,includeSource:true});assert.equal(r.details.source.included,1);assert.ok(text(r).includes(expected));
 }
});
test('strict adapter refuses malformed or ambiguous locations',()=>{
 for(const output of ['future JSON format','a (fn L0)','a (fn L3-L2)','a (unknown L1)','a (fn L1)\nUNRECOGNIZED'])
  assert.throws(()=>navigationRanges(output,'outline','a.ts',false));
 assert.deepEqual(navigationRanges('a (fn L1)\n└── do() [call:call L1]','inspect','a.ts',false),[{file:'a.ts',start:1,end:1}]);
});
test('source paths cannot escape a requested directory through headings or symlinks',t=>{
 const dir=fixture(t,{'a.ts':sample}),outside=fixture(t,{'secret.ts':'function privateMarker() {}'});
 fs.symlinkSync(path.join(outside,'secret.ts'),path.join(dir,'link.ts'));
 for(const file of [path.join(outside,'secret.ts'),'link.ts']){
  const lookup=`── ${file} (TypeScript) ──\nprivateMarker (fn L1)`;
  const r=direct(dir,lookup);assert.equal(r.source.included,0);assert.ok(r.text.includes('path outside requested target'));assert.ok(!r.text.includes('1: function privateMarker'));
 }
});
test('non-UTF-8, binary, missing and invalid-range sources fail visibly',t=>{
 const dir=fixture(t,{'bad.ts':Buffer.from([0xff]),'binary.ts':Buffer.from([0]),'a.ts':sample});
 for(const [file,range,reason] of [['bad.ts','L1','non-UTF-8'],['binary.ts','L1','binary source'],['absent.ts','L1','source unavailable'],['a.ts','L99','source range no longer exists']]){
  const r=direct(dir,`── ${file} (TypeScript) ──\na (fn ${range})`);assert.equal(r.source.included,0);assert.ok(r.text.includes(reason));
 }
});
test('file changes during the native lookup withhold source',async t=>{
 const dir=fixture(t,{'a.ts':sample});
 const bin=path.join(dir,'bin');fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'code-search'),`#!${process.execPath}\nconst fs=require('fs');fs.writeFileSync(process.argv[3],'function changed() {}');console.log('alpha (fn L2-L4)');`,{mode:0o755});
 const old=process.env.PATH;process.env.PATH=bin+path.delimiter+old;
 try{const r=await call(dir,{path:'a.ts',includeSource:true});assert.equal(r.details.source.included,0);assert.ok(text(r).includes('file changed during lookup'));}
 finally{process.env.PATH=old;}
});
test('a target deleted during lookup keeps navigation and reports unavailable source',async t=>{
 const dir=fixture(t,{'a.ts':sample});const bin=path.join(dir,'bin');fs.mkdirSync(bin);
 fs.writeFileSync(path.join(bin,'code-search'),`#!${process.execPath}\nrequire('fs').unlinkSync(process.argv[3]);console.log('alpha (fn L2-L4)');`,{mode:0o755});
 const old=process.env.PATH;process.env.PATH=bin+path.delimiter+old;
 try{const r=await call(dir,{path:'a.ts',includeSource:true});assert.ok(text(r).startsWith('alpha (fn L2-L4)'));assert.equal(r.details.source.included,0);assert.match(text(r),/Source omitted.*unavailable target/);}
 finally{process.env.PATH=old;}
});
test('non-regular files are refused without blocking on a source read',async t=>{
 const dir=fixture(t,{});execFileSync('mkfifo',[path.join(dir,'fifo.ts')]);
 const r=await call(dir,{path:'fifo.ts',includeSource:true});assert.equal(r.isError,true);assert.match(text(r),/Not a regular file/);
 const nested=direct(dir,'── fifo.ts (TypeScript) ──\na (fn L1)');assert.equal(nested.source.included,0);assert.match(nested.text,/not a regular file/);
});
test('the five-file read cap is independent of the excerpt count',t=>{
 const files=Object.fromEntries(Array.from({length:6},(_,i)=>[`${i}.ts`,`function f${i}() { return "${'x'.repeat(9000)}"; }`]));
 const dir=fixture(t,files);
 const lookup=Object.keys(files).map((file,i)=>`── ${file} (TypeScript) ──\nf${i} (fn L1)`).join('\n\n');
 const r=direct(dir,lookup);assert.equal(r.source.included,0);assert.equal(r.source.omitted,6);
 assert.ok(r.text.includes('5-file read limit'));assert.ok(r.text.includes('8 KiB symbol limit'));
});
test('navigation near its output cap still has a bounded explicit source notice',async t=>{
 const dir=fixture(t,{'a.ts':Array.from({length:2100},(_,i)=>`function f${i}() {}`).join('\n')});
 const r=await call(dir,{path:'a.ts',includeSource:true});assertBounded(text(r));assert.match(text(r),/Source.*(?:omitted|limit)/);
});
test('pre-cancelled opt-in calls do no source work',async t=>{
 const dir=fixture(t,{'a.ts':sample}),controller=new AbortController();controller.abort();
 await assert.rejects(call(dir,{path:'a.ts',includeSource:true},controller.signal));
});
