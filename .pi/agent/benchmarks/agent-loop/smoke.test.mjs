import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCSV, formatCSV} from './src/csv.mjs';
import {compileQuery} from './src/query.mjs';
import {Database} from './src/database.mjs';
const phase = Number(process.env.BENCH_PHASE || 3);
const values = ['', 'a', 'a,b', 'say "yes"', 'line\nnext', 'line\r\nnext', '🌱', ' spaced '];
for (let i=0;i<64;i++) test(`csv-roundtrip-${String(i).padStart(2,'0')}`,()=>{
 const rows=[[values[i%8],values[Math.floor(i/8)],String(i)],['id','value','other']];
 assert.deepEqual(parseCSV(formatCSV(rows)),rows);
});
for (const [text,want] of [['',[]],['\n',[['']]],[',',[['','']]],['a,b\r\n1,2\r\n',[['a','b'],['1','2']]],['"a""b",x',[['a"b','x']]]]) test(`csv-boundary-${JSON.stringify(text)}`,()=>assert.deepEqual(parseCSV(text),want));
for (const text of ['"open','a"b,c','"a"x','a\rb']) test(`csv-invalid-${JSON.stringify(text)}`,()=>assert.throws(()=>parseCSV(text),/^Error: CSV_INVALID$/));
const rows=[{id:'a',score:4,tag:'one',active:true},{id:'b',score:10,tag:'two',active:false},{id:'c',score:20,tag:null,active:true}];
for (const [expr,ids] of [['',['a','b','c']],['score >= 10',['b','c']],["tag IN ('one','two')",['a','b']],["NOT active = TRUE",['b']],["active = TRUE AND (score < 5 OR tag = NULL)",['a','c']],["tag = 'two' OR score < 0 AND active = TRUE",['b']]]) test(`query-${expr||'all'}`,()=>assert.deepEqual(rows.filter(compileQuery(expr)).map(r=>r.id),ids));
for (const expr of ['score >','score = 1 garbage','__proto__ = NULL','tag IN ()','(score = 1','score == 4']) test(`query-invalid-${expr}`,()=>assert.throws(()=>compileQuery(expr),/^Error: BAD_QUERY$/));
if (phase>=2) {
 test('db-copying',()=>{const input=[{id:'a',meta:{n:1}}],db=new Database(input);input[0].meta.n=4;const out=db.find();out[0].meta.n=6;assert.equal(db.find()[0].meta.n,1);});
 test('db-order-version',()=>{const db=new Database([{id:'z'}]);db.insert({id:'a',n:1});db.update('a',{n:2});assert.equal(db.delete('absent'),false);assert.equal(db.version,2);assert.deepEqual(db.find().map(r=>r.id),['a','z']);});
 test('db-transaction-rollback',()=>{const db=new Database([{id:'a',n:1}]);assert.throws(()=>db.transact([{type:'update',id:'a',patch:{n:4}},{type:'insert',row:{id:'a'}}]),/^Error: DUPLICATE_ID$/);assert.deepEqual(db.snapshot(),{version:2,revision:0,rows:[{id:'a',n:1}]});});
 test('db-transaction-revision',()=>{const db=new Database();db.transact([{type:'insert',row:{id:'a'}},{type:'insert',row:{id:'b'}}]);assert.equal(db.version,1);db.transact([]);assert.equal(db.version,1);});
 test('db-legacy',()=>assert.deepEqual(Database.restore({version:1,rows:[{id:'a'}]}).snapshot(),{version:2,revision:0,rows:[{id:'a'}]}));
 test('db-snapshot-copy',()=>{const db=new Database([{id:'a',meta:{x:1}}]);const snap=db.snapshot();snap.rows[0].meta.x=8;assert.equal(db.find()[0].meta.x,1);assert.deepEqual(Database.restore(db.snapshot()).snapshot(),db.snapshot());});
 for(const row of [{id:''},{id:'a',bad:undefined},{id:'a',n:NaN},JSON.parse('{"id":"a","nested":{"__proto__":1}}')]) test(`db-invalid-${Object.keys(row).join('-')}`,()=>assert.throws(()=>new Database([row]),/^Error: INVALID_ROW$/));
}
