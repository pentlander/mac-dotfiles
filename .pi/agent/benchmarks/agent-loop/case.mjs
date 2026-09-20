import fs from 'node:fs';
import path from 'node:path';
export const caseId = 'mini-db-v1';
export const phases = [
  'Phase 1 of 3: implement src/csv.mjs and src/query.mjs according to CONTRACT.md. Add your own tests if useful. Use bench_test to run the public suite. Focus on phase 1; database and CLI are next. Finish with a short handoff of known issues, not a transcript.',
  'Phase 2 of 3: implement src/database.mjs according to CONTRACT.md, retaining all phase-1 behavior. Pay particular attention to atomic failure, copying, revision semantics and legacy snapshots. Use bench_test. Finish with a short status.',
  'Phase 3 of 3: implement cli.mjs, complete all remaining contract requirements, and investigate regressions across the entire package. Do not change CONTRACT.md, smoke.test.mjs, package.json or .pi settings. Use bench_test and finish when the implementation is ready for independent grading.',
];
export const contract = `# Mini database benchmark v1
Implement an ESM package using only Node built-ins. No network, dependency installs, subprocesses
in the implementation, publishing or changes outside this directory. Source code belongs in src/
and cli.mjs. CONTRACT.md, package.json, smoke.test.mjs and .pi are immutable. Export the specified
names from each module. Errors must have the specified message, without leaking input data.

## src/csv.mjs
parseCSV(text) returns arrays of string fields. Empty input is []. Records use LF or CRLF;
quoted fields may contain either verbatim, commas and doubled double-quotes. Only a quote at
the start of a field opens quoting. After a closing quote only comma, record end or EOF is
allowed. Unclosed/misplaced quotes and bare CR outside quotes throw Error('CSV_INVALID').
A final record terminator adds no extra row. Empty fields, blank rows and trailing commas
are meaningful. parseCSV(',') is [['','']]; parseCSV('\\n') is [['']].
formatCSV(rows) validates arrays of string fields (nonempty rows), emits LF separators and
no final newline, quotes exactly fields containing comma, quote, CR or LF, and doubles quotes.
[] formats to ''. Invalid arguments throw CSV_INVALID. Neither function mutates its inputs.

## src/query.mjs
compileQuery(expression) returns a pure predicate over records. Empty/whitespace expression
matches everything. Grammar: parentheses; NOT > AND > OR precedence; comparisons = != < <= > >=;
and field IN (literal, literal, ...). Keywords are case-insensitive. Identifiers match
[A-Za-z_][A-Za-z0-9_]* and are case-sensitive. Literals: single-quoted strings (escape a quote
by doubling it), finite signed decimal numbers (no exponent), TRUE, FALSE, NULL. No eval,
Function, regex code execution, property access or other JS syntax. __proto__, constructor and
prototype are forbidden field names. Parse the entire expression; malformed input throws
Error('BAD_QUERY') at compile time. A comparison is field/operator/literal, never two fields.
Equality is strict; missing fields are undefined. Ordered comparisons require both values to
be numbers or both strings; mixed types, null and missing never order. Read own properties
only. IN is nonempty strict equality against its list. Predicates do not mutate rows.

## src/database.mjs
Export class Database. constructor(rows=[]) copies JSON records deeply; each record needs an
own nonempty string id. Reject non-JSON values (including undefined, NaN, Infinity), arrays as
records, and dangerous keys __proto__/constructor/prototype anywhere, with INVALID_ROW.
Duplicate ids throw DUPLICATE_ID. Initially db.version is 0.
insert(row) adds a deep copy or throws; update(id, patch) shallow-merges a deep-copied patch
into an existing record; changing id throws INVALID_ROW, absent id throws MISSING_ID. delete(id)
returns true if removed, false if absent. Successful insert/update/delete increments version
once; an update counts even if values compare equal. A failed operation leaves all state and
version unchanged. find(expression='') uses compileQuery and returns deep copies in ascending
id order using JS string comparison (not localeCompare).
transact(operations) accepts {type:'insert',row}, {type:'update',id,patch} and {type:'delete',id}.
Execute sequentially and atomically: any failure rolls everything back, including version.
One transaction increments version once if any operation changed state; empty or only absent
deletes do not increment. Invalid operation shapes/type throw BAD_OPERATION. Return undefined.
snapshot() returns a fresh {version:2,revision:db.version,rows:<sorted deep copies>}.
Database.restore(snapshot) validates and copies v2 snapshots (nonnegative safe integer revision),
or legacy {version:1,rows} with revision 0. Unknown versions/bad shapes throw BAD_SNAPSHOT;
bad rows/duplicates retain INVALID_ROW/DUPLICATE_ID. No input, snapshot or returned value may
alias internal data. Use Maps, not unsafe object indexing, for row storage.

## cli.mjs
node cli.mjs <file.json> [query] loads an array of rows or a v1/v2 snapshot, applies the query,
and emits one JSON array plus newline. On malformed JSON/missing file/usage errors print
INPUT_ERROR plus newline to stderr and exit 2. Validation/query failures print only their
specified error code plus newline to stderr and exit 2. No other output; never echo input.

## Workflow
The supplied public suite covers common behavior. Independent grading adds boundary cases,
rollback, aliasing, hostile keys and legacy compatibility. Report success only after testing.
The bench_test tool accepts no commands; it runs smoke.test.mjs in a filesystem/network sandbox.
`;
export function createCase(root, profile = 'native') {
  fs.mkdirSync(path.join(root,'src'), {recursive:true});
  fs.mkdirSync(path.join(root,'.pi'), {recursive:true});
  fs.mkdirSync(path.join(root,'.tmp'), {recursive:true});
  fs.writeFileSync(path.join(root,'CONTRACT.md'), contract);
  fs.writeFileSync(path.join(root,'package.json'), JSON.stringify({private:true,type:'module'}));
  fs.writeFileSync(path.join(root,'.pi/settings.json'), JSON.stringify({transport:'sse',retry:{enabled:false},compaction:{enabled:true,reserveTokens:profile==='stress32k'?8192:16384,keepRecentTokens:profile==='stress32k'?4096:profile==='stress64k'?8192:20000}}));
  fs.writeFileSync(path.join(root,'src/csv.mjs'), "export function parseCSV() { throw Error('TODO'); }\nexport function formatCSV() { throw Error('TODO'); }\n");
  fs.writeFileSync(path.join(root,'src/query.mjs'), "export function compileQuery() { throw Error('TODO'); }\n");
  fs.writeFileSync(path.join(root,'src/database.mjs'), "export class Database { constructor() { throw Error('TODO'); } }\n");
  fs.writeFileSync(path.join(root,'cli.mjs'), "process.stderr.write('TODO\\n'); process.exitCode=2;\n");
  for(const name of ['smoke.test.mjs','reporter.mjs'])fs.copyFileSync(new URL('./'+name, import.meta.url),path.join(root,name));
}
