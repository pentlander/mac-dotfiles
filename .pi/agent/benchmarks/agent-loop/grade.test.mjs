import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
const root=process.env.BENCH_CASE_ROOT, phase=Number(process.env.BENCH_PHASE||3);
const load=name=>import(pathToFileURL(path.join(root,'src',name+'.mjs')));
const check=(name,fn)=>test('grade:'+name,{timeout:4000},fn);
check('csv-multiline',async()=>{const {parseCSV}=await load('csv');assert.deepEqual(parseCSV('id,note\r\nx,"a\r\nb"\r\n'),[['id','note'],['x','a\r\nb']]);});
check('csv-final-fields',async()=>{const {parseCSV}=await load('csv');assert.deepEqual(parseCSV('a,,\n\n'),[['a','',''],['']]);});
check('csv-escape',async()=>{const {parseCSV,formatCSV}=await load('csv');const rows=[['"','x,y','\r','😀']];assert.equal(formatCSV(rows),'"""","x,y","\r",😀');assert.deepEqual(parseCSV(formatCSV(rows)),rows);});
check('csv-typed-validation',async()=>{const {formatCSV}=await load('csv');for(const x of [null,[[]],[[4]],[[undefined]]])assert.throws(()=>formatCSV(x),/^Error: CSV_INVALID$/);});
check('query-precedence',async()=>{const {compileQuery}=await load('query');const p=compileQuery('NOT a = 2 AND b >= -1.25 OR c = TRUE');assert.equal(p({a:2,b:0,c:false}),false);assert.equal(p({a:2,b:0,c:true}),true);assert.equal(p({a:1,b:-1.25}),true);});
check('query-quoted-keywords',async()=>{const {compileQuery}=await load('query');assert.equal(compileQuery("name = 'it''s AND OR' AND n IN (-2.5, 0, 3)")({name:"it's AND OR",n:0}),true);});
check('query-type-and-own',async()=>{const {compileQuery}=await load('query');assert.equal(compileQuery('n < 4')({n:'2'}),false);assert.equal(compileQuery('n = 2')(Object.create({n:2})),false);assert.equal(compileQuery('n = NULL')({}),false);});
check('query-reject-code',async()=>{const {compileQuery}=await load('query');for(const x of ['a.x = 1','constructor = 3','n = 1; process.exit()','n = 1e3','n IN (1,)','true'])assert.throws(()=>compileQuery(x),/^Error: BAD_QUERY$/);});
if(phase>=2){
check('db-constructor-copy',async()=>{const {Database}=await load('database');const r={id:'x',a:[{n:2}]},db=new Database([r]);r.a[0].n=4;assert.equal(db.find()[0].a[0].n,2);});
check('db-find-copy-order',async()=>{const {Database}=await load('database');const db=new Database([{id:'b',a:[2]},{id:'A',a:[3]}]);const rows=db.find();assert.deepEqual(rows.map(r=>r.id),['A','b']);rows[0].a.push(9);assert.deepEqual(db.find()[0].a,[3]);});
check('db-update-copy',async()=>{const {Database}=await load('database');const db=new Database([{id:'x'}]),p={a:{n:4}};db.update('x',p);p.a.n=7;assert.equal(db.find()[0].a.n,4);assert.equal(db.version,1);});
check('db-errors-atomic',async()=>{const {Database}=await load('database');const db=new Database([{id:'x',n:1}]);for(const f of [()=>db.insert({id:'x'}),()=>db.update('x',{id:'z'}),()=>db.update('absent',{})])assert.throws(f);assert.deepEqual(db.snapshot(),{version:2,revision:0,rows:[{id:'x',n:1}]});});
check('db-rollback-chain',async()=>{const {Database}=await load('database');const db=new Database([{id:'x'}]);assert.throws(()=>db.transact([{type:'delete',id:'x'},{type:'insert',row:{id:'y'}},{type:'update',id:'x',patch:{n:1}}]),/^Error: MISSING_ID$/);assert.deepEqual(db.snapshot(),{version:2,revision:0,rows:[{id:'x'}]});});
check('db-single-revision',async()=>{const {Database}=await load('database');const db=new Database();db.transact([{type:'insert',row:{id:'x'}},{type:'update',id:'x',patch:{}},{type:'delete',id:'x'}]);assert.equal(db.version,1);assert.deepEqual(db.find(),[]);db.transact([{type:'delete',id:'absent'}]);assert.equal(db.version,1);});
check('db-bad-operation',async()=>{const {Database}=await load('database');const db=new Database();for(const ops of [null,[null],[{type:'wat'}],[{type:'insert'}],[{type:'update',id:'x'}]])assert.throws(()=>db.transact(ops),/^Error: BAD_OPERATION$/);assert.equal(db.version,0);});
check('db-hostile-keys',async()=>{const {Database}=await load('database');for(const k of ['__proto__','constructor','prototype'])assert.throws(()=>new Database([JSON.parse(`{"id":"x","a":{"${k}":1}}`)]),/^Error: INVALID_ROW$/);});
check('db-non-json',async()=>{const {Database}=await load('database');for(const r of [{id:'x',a:Infinity},{id:'x',a:()=>{}},{id:'x',a:[undefined]}])assert.throws(()=>new Database([r]),/^Error: INVALID_ROW$/);});
check('db-restore-v2',async()=>{const {Database}=await load('database');const s={version:2,revision:12,rows:[{id:'x',n:{a:1}}]},db=Database.restore(s);s.rows[0].n.a=7;db.update('x',{});assert.equal(db.version,13);assert.equal(db.find()[0].n.a,1);});
check('db-restore-v1',async()=>{const {Database}=await load('database');const db=Database.restore({version:1,rows:[{id:'z'},{id:'a'}]});assert.deepEqual(db.snapshot(),{version:2,revision:0,rows:[{id:'a'},{id:'z'}]});});
check('db-bad-snapshot',async()=>{const {Database}=await load('database');for(const s of [null,{version:3,rows:[]},{version:2,revision:-1,rows:[]},{version:2,revision:1.2,rows:[]},{version:2,revision:0,rows:null}])assert.throws(()=>Database.restore(s),/^Error: BAD_SNAPSHOT$/);});
check('db-restore-row-errors',async()=>{const {Database}=await load('database');assert.throws(()=>Database.restore({version:1,rows:[{id:'x'},{id:'x'}]}),/^Error: DUPLICATE_ID$/);});
}
if(phase>=3){
const cli=(file,query)=>spawnSync(process.execPath,[path.join(root,'cli.mjs'),file,...(query===undefined?[]:[query])],{cwd:root,encoding:'utf8',timeout:3000,maxBuffer:65536});
check('cli-array',()=>{const file=path.join(root,'.tmp','array.json');fs.writeFileSync(file,JSON.stringify([{id:'b',n:4},{id:'a',n:1}]));const r=cli(file,'n >= 2');assert.equal(r.status,0);assert.equal(r.stdout,'[{"id":"b","n":4}]\n');assert.equal(r.stderr,'');});
check('cli-legacy',()=>{const file=path.join(root,'.tmp','legacy.json');fs.writeFileSync(file,JSON.stringify({version:1,rows:[{id:'a'}]}));const r=cli(file);assert.equal(r.status,0);assert.equal(r.stdout,'[{"id":"a"}]\n');});
check('cli-errors',()=>{const file=path.join(root,'.tmp','bad.json');fs.writeFileSync(file,'secret malformed fixture');const r=cli(file);assert.equal(r.status,2);assert.equal(r.stdout,'');assert.equal(r.stderr,'INPUT_ERROR\n');});
check('cli-query-error',()=>{const file=path.join(root,'.tmp','query.json');fs.writeFileSync(file,'[]');const r=cli(file,'x =');assert.equal(r.status,2);assert.equal(r.stderr,'BAD_QUERY\n');assert.equal(r.stdout,'');});
}
