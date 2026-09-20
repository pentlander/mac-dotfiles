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
const tools=new Map();
extension({registerTool:tool=>tools.set(tool.name,tool),on(){}});
const tool=tools.get('string_search');
// Keep these subprocess tests independent of a developer's local ripgrep defaults.
delete process.env.RIPGREP_CONFIG_PATH;

function fixture(t,files){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pi-string-search-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const [name,text] of Object.entries(files)){
    const file=path.join(dir,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);
  }
  return dir;
}
const execute=(dir,params)=>tool.execute('test-search',params,undefined,undefined,{cwd:dir});
function text(result){assert.equal(result.content.length,1);assert.equal(result.content[0].type,'text');return result.content[0].text;}
function records(output,files,cwd){
  const headings=new Map(files.flatMap(file=>[[file,file],[path.relative(cwd,file),file]]));
  let file;const result=[];
  for(const line of output.split('\n')){
    if(!line){file=undefined;continue;}
    if(!file){file=headings.get(line);assert.ok(file,`Unknown file heading: ${line}`);continue;}
    if(line==='--')continue;
    const m=/^(\d+)([:-])([\s\S]*)$/.exec(line);assert.ok(m,`Unexpected output row: ${line}`);assert.ok(file);
    result.push({file,line:Number(m[1]),kind:m[2]===':'?'match':'context',text:m[3]});
  }
  return result.sort((a,b)=>a.file.localeCompare(b.file)||a.line-b.line);
}
function oracle(dir,pattern,context=0,maxResults){
  const args=['--no-config','--json','--line-number','-C',String(context)];
  if(maxResults!==undefined)args.push('--max-count',String(maxResults));
  const raw=execFileSync('rg',[...args,'--',pattern,dir],{encoding:'utf8'});
  return raw.trim().split('\n').map(JSON.parse).filter(e=>e.type==='match'||e.type==='context').map(e=>({
    file:e.data.path.text,line:e.data.line_number,kind:e.type,text:e.data.lines.text.replace(/\n$/,''),
  })).sort((a,b)=>a.file.localeCompare(b.file)||a.line-b.line);
}

test('registers the normal tool and documents the grouped, non-filtering format',()=>{
  assert.ok(tool);assert.match(tool.description,/file-path headings/);assert.match(tool.description,/No relevance filtering/);
  assert.ok(tools.has('code_nav'));assert.ok(tools.has('find_identifiers'));
});
test('multi-file matches retain every filename, line and character with one heading per file',async t=>{
  const dir=fixture(t,{'a.ts':'needle one\nother\nneedle two\n','nested/b.md':'needle three\nneedle four\n'});
  const files=[path.join(dir,'a.ts'),path.join(dir,'nested/b.md')];
  const result=await execute(dir,{pattern:'needle',path:'.'}),body=text(result);
  assert.deepEqual(records(body,files,dir),oracle(dir,'needle'));assert.equal(result.details.matchCount,4);
  for(const file of files)assert.equal(body.split(path.relative(dir,file)).length-1,1);
  assert.equal(result.details.truncated,false);
});
test('single-file and @-prefixed paths also get an explicit heading',async t=>{
  const dir=fixture(t,{'one.ts':'needle\nneedle again\n'});
  const result=await execute(dir,{pattern:'needle',path:'@one.ts'});
  assert.equal(text(result),'one.ts\n1:needle\n2:needle again\n');
  assert.equal(result.details.matchCount,2);
});
test('separate context groups, blank lines and match/context markers survive',async t=>{
  const dir=fixture(t,{'a.ts':'before\nneedle one\n\nunshown\nunshown\nunshown\ncontext\nneedle two\nafter\n'});
  const result=await execute(dir,{pattern:'needle',path:'.',context:1}),body=text(result);
  assert.deepEqual(records(body,[path.join(dir,'a.ts')],dir),oracle(dir,'needle',1));
  assert.match(body,/3-\n--\n7-context/);assert.equal(result.details.matchCount,2);
});
test('overlapping context is not duplicated or counted as additional matches',async t=>{
  const dir=fixture(t,{'a.ts':'before\nneedle one\nshared\nneedle two\nafter\n'});
  const result=await execute(dir,{pattern:'needle',path:'.',context:2});
  assert.deepEqual(records(text(result),[path.join(dir,'a.ts')],dir),oracle(dir,'needle',2));
  assert.equal(result.details.matchCount,2);assert.equal(text(result).split('3-shared').length-1,1);
});
test('paths appearing inside source text are never stripped or rewritten',async t=>{
  const dir=fixture(t,{}),file=path.join(dir,'paths.ts');
  const line=`const needle = "${dir}/nested/value"; // ${dir}/another`;
  fs.writeFileSync(file,line+'\n');
  const result=await execute(dir,{pattern:'needle',path:'.'});
  assert.deepEqual(records(text(result),[file],dir),[{file,line:1,kind:'match',text:line}]);
});
test('spaces, colon-number sequences, hyphens and Unicode in paths are unambiguous',async t=>{
  const names=['a:12:line.ts','space name.md','例-42-file','123:note'];
  const dir=fixture(t,Object.fromEntries(names.map(name=>[name,'needle 😀:12:text\n'])));
  const result=await execute(dir,{pattern:'needle',path:'.'});
  assert.deepEqual(records(text(result),names.map(name=>path.join(dir,name)),dir),oracle(dir,'needle'));
  assert.equal(result.details.matchCount,4);
});
test('CRLF and a final source line without a newline keep their text',async t=>{
  const dir=fixture(t,{'a.ts':'needle first\r\nneedle final'});
  const result=await execute(dir,{pattern:'needle',path:'.'});
  assert.deepEqual(records(text(result),[path.join(dir,'a.ts')],dir),oracle(dir,'needle'));
});
test('empty matching lines retain line numbers and count as matches',async t=>{
  const dir=fixture(t,{'a.ts':'\nneedle\n\n'});
  const result=await execute(dir,{pattern:'^$',path:'.'});
  assert.deepEqual(records(text(result),[path.join(dir,'a.ts')],dir),oracle(dir,'^$'));
  assert.equal(result.details.matchCount,2);
});
test('include/exclude globs and literal matching still apply',async t=>{
  const dir=fixture(t,{'a.ts':'a.b\naXb\n','skip.ts':'a.b\n','b.md':'a.b\n'});
  const result=await execute(dir,{pattern:'a.b',path:'.',fixedStrings:true,include:['*.ts'],exclude:['skip.ts']});
  assert.equal(text(result),'a.ts\n1:a.b\n');assert.equal(result.details.matchCount,1);
});
test('case-sensitive matching still applies',async t=>{
  const dir=fixture(t,{'a.ts':'needle\nNeedle\n'});
  const result=await execute(dir,{pattern:'needle',path:'.',caseSensitive:true});
  assert.equal(result.details.matchCount,1);assert.ok(!text(result).includes('Needle'));
});
test('existing per-file match cap and its trailing context are unchanged',async t=>{
  const dir=fixture(t,{'a.ts':'needle one\ncontext\nneedle two\ncontext\nneedle three\n','b.ts':'needle four\nneedle five\nneedle six\n'});
  const result=await execute(dir,{pattern:'needle',path:'.',context:1,maxResults:2});
  const expected=oracle(dir,'needle',1,2);
  assert.deepEqual(records(text(result),['a.ts','b.ts'].map(file=>path.join(dir,file)),dir),expected);
  assert.equal(result.details.matchCount,expected.filter(r=>r.kind==='match').length);
  assert.ok(!text(result).includes('needle three'));assert.match(text(result),/4-context/);
});
test('no matches and search errors keep their existing result behavior',async t=>{
  const dir=fixture(t,{'a.ts':'ordinary text\n'});
  const absent=await execute(dir,{pattern:'needle',path:'.'});
  assert.equal(absent.details.matchCount,0);assert.match(text(absent),/^No matches/);
  const badPattern=await execute(dir,{pattern:'[',path:'.'});
  assert.equal(badPattern.isError,true);assert.match(text(badPattern),/regex parse error/);
  const badPath=await execute(dir,{pattern:'needle',path:'missing'});
  assert.equal(badPath.isError,true);assert.match(text(badPath),/No such file/);
});
test('headings outside the working directory stay absolute',async t=>{
  const cwd=fixture(t,{}),outside=fixture(t,{'external.txt':'needle\n'}),file=path.join(outside,'external.txt');
  const result=await execute(cwd,{pattern:'needle',path:outside});
  assert.equal(text(result),`${file}\n1:needle\n`);
});
test('ignored, hidden and binary files remain excluded',async t=>{
  const dir=fixture(t,{'visible.ts':'needle\n','ignored.ts':'needle\n','.ignore':'ignored.ts\n','.hidden.ts':'needle\n',
    'binary.bin':Buffer.from('\0needle\n')});
  const result=await execute(dir,{pattern:'needle',path:'.'});
  assert.equal(text(result),'visible.ts\n1:needle\n');assert.equal(result.details.matchCount,1);
});
test('line truncation remains explicit and excludes headings from match counts',async t=>{
  const dir=fixture(t,{'many.txt':Array.from({length:2100},(_,i)=>`needle ${i}\n`).join('')});
  const result=await execute(dir,{pattern:'needle',path:'.',maxResults:3000}),body=text(result);
  assert.equal(result.details.matchCount,2100);assert.equal(result.details.truncated,true);
  assert.match(body,/\[Output truncated: showing 2000 of/);assert.ok(!body.includes('2100:needle 2099'));
});
test('byte truncation remains explicit on long Unicode lines',async t=>{
  const dir=fixture(t,{'wide.txt':Array.from({length:60},()=>`needle ${'😀'.repeat(300)}\n`).join('')});
  const result=await execute(dir,{pattern:'needle',path:'.'}),body=text(result);
  assert.equal(result.details.matchCount,60);assert.equal(result.details.truncated,true);
  assert.match(body,/\[Output truncated/);assert.ok(Buffer.byteLength(body)<52*1024);assert.ok(!body.includes('\uFFFD'));
});
