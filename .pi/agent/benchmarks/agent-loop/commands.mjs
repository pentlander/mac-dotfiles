import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
const here=path.dirname(fileURLToPath(import.meta.url));
const supervisor=fs.existsSync(path.join(here,'supervisor.mjs'))?path.join(here,'supervisor.mjs'):path.resolve(here,'../../extensions/supervised-bash/supervisor.mjs');
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
export function sourceHash(root) {
 const hash=createHash('sha256');let files=0,total=0;
 function contents(file){if(!fs.lstatSync(file).isFile())throw Error('unsafe_source');const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.size>1024*1024||++files>128||(total+=stat.size)>16*1024*1024)throw Error('source_budget');return fs.readFileSync(fd);}finally{fs.closeSync(fd);}}
 function walk(dir) {if(!fs.lstatSync(dir).isDirectory())throw Error('unsafe_source'); for(const item of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
  const file=path.join(dir,item.name); if(item.isSymbolicLink()) throw Error('unsafe_source');
  if(item.isDirectory()) walk(file); else if(item.isFile()) { const data=contents(file);hash.update(path.relative(root,file));hash.update(data); }
 }}
 walk(path.join(root,'src')); if(fs.existsSync(path.join(root,'cli.mjs')))hash.update(contents(path.join(root,'cli.mjs')));return hash.digest('hex');
}
export function sandboxProfile(root, suite = root) {
 const literal=s=>JSON.stringify(fs.realpathSync(s));
 return `(version 1)(allow default)(deny network*)
 (deny process-exec (require-not (literal ${literal(process.execPath)})))
 (deny file-read-data (require-all
   (require-any (subpath "/Users") (subpath "/private/var/folders") (subpath "/private/tmp"))
   (require-not (require-any (subpath ${literal(root)}) (subpath ${literal(suite)})))))
 (deny file-write* (require-not (require-any
   (subpath ${literal(path.join(root,'.tmp'))}) (literal "/dev/null"))))`;
}
export async function runTests(root, directory, {phase=3,grade=false,signal}={}) {
 fs.mkdirSync(directory,{recursive:true,mode:0o700});
 const before=sourceHash(root), sandbox=path.join(directory,'sandbox.sb'), suite=grade?path.join(directory,'suite'):root;
 if(grade){fs.mkdirSync(suite,{mode:0o700});for(const name of ['grade.test.mjs','reporter.mjs'])fs.copyFileSync(path.join(here,name),path.join(suite,name));fs.writeFileSync(path.join(suite,'package.json'),'{"type":"module"}');}
 fs.writeFileSync(sandbox,sandboxProfile(root,suite),{mode:0o600});
 const args=['/usr/bin/sandbox-exec','-f',sandbox,process.execPath,'--test','--test-reporter',path.join(suite,'reporter.mjs'),grade?'grade.test.mjs':'smoke.test.mjs'];
 const spec=path.join(directory,'spec.json');
 fs.writeFileSync(spec,JSON.stringify({version:1,id:path.basename(directory),name:'benchmark-tests',command:args.map(quote).join(' '),cwd:suite,sessionId:'task-bench',shell:'/bin/bash',timeoutMs:30000,stopGraceMs:1000,logSegmentBytes:2*1024*1024}),{mode:0o600});
 const child=spawn(process.execPath,[supervisor,spec],{cwd:suite,env:{PATH:process.env.PATH,HOME:root,TMPDIR:path.join(root,'.tmp'),LANG:'en_US.UTF-8',TZ:'UTC',BENCH_PHASE:String(phase),BENCH_CASE_ROOT:root},stdio:['ignore','pipe','ignore','pipe']});
 const control=child.stdio[3]; control.on('error',()=>{}); child.stdout.resume();
 const stop=()=>{try{control.write(JSON.stringify({type:'stop',reason:'cancelled'})+'\n');}catch{}};
 signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
 try { await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}); }
 finally {signal?.removeEventListener('abort',stop);control.destroy();}
 const state=JSON.parse(fs.readFileSync(path.join(directory,'state.json'),'utf8'));
 const {log,summary}=readTestOutput(path.join(directory,'output.log'));
 const after=sourceHash(root);
 return {log,summary,code:state.exitCode,stopped:!!state.stopReason,stable:before===after,sourceHash:before,logPath:path.join(directory,'output.log'),rotated:fs.existsSync(path.join(directory,'output.log.1'))};
}
export function readTestOutput(file) {
 const raw=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
 const marker=raw.lastIndexOf('\nBENCH_RESULT:');let summary;
 if(marker>=0)try{summary=JSON.parse(raw.slice(marker+14).trim());}catch{}
 // Reporter metadata is measurement overhead, not native TAP for the model.
 return {log:summary?raw.slice(0,marker):raw,summary};
}
export function gradeResult(result,phase) {
 const expected=[0,8,21,25][phase],passed=result.summary?.passed,failed=result.summary?.failed;
 const arrays=Array.isArray(passed)&&Array.isArray(failed),names=arrays?[...passed,...failed]:[];
 const valid=arrays&&names.length===expected&&new Set(names).size===expected&&names.every(n=>typeof n==='string'&&n.startsWith('grade:'))&&!result.summary.uncertain&&!result.stopped&&!result.rotated&&result.stable&&result.code===(failed.length?1:0);
 return {passed:valid?passed.length:0,expected,valid,code:result.code,stable:result.stable};
}
export function testReceipt(result, id, compact) {
 const valid=result.summary && Array.isArray(result.summary.passed)&&Array.isArray(result.summary.failed);
 const safe=compact && valid && [85,95].includes(result.summary.passed.length) && new Set(result.summary.passed).size===result.summary.passed.length && result.summary.passed.every(n=>typeof n==='string'&&n.length<=512&&!/[\r\n\0]/.test(n)) && !result.summary.uncertain && result.code===0 && !result.stopped && !result.rotated && result.stable && !result.summary.unexpected && result.summary.failed.length===0;
 const header=`Test execution ${id}; exit ${result.code}; source ${result.sourceHash}; source unchanged: ${result.stable}. Full original output: bench_log({id:${id}}).\n`;
 return {text:header+(safe?`${result.summary.passed.length} tests passed; 0 failed. Test identities:\n`+result.summary.passed.join('\n'):result.log),compact:!!safe};
}
