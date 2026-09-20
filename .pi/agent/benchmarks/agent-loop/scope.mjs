import fs from 'node:fs';
import path from 'node:path';
export function scopeBlock(root, toolName, input) {
 if(['bench_test','bench_log'].includes(toolName))return null;
 if(!['read','write','edit'].includes(toolName))return 'unknown_tool';
 if(typeof input?.path!=='string'||/^[~@]/.test(input.path)||input.path.includes('\0'))return 'invalid_path';
 let file=path.resolve(root,input.path),ancestor=file;const missing=[];
 try {
  for(;;){try{fs.lstatSync(ancestor);break;}catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;const parent=path.dirname(ancestor);if(parent===ancestor)throw Error();missing.unshift(path.basename(ancestor));ancestor=parent;}}
  // lstat notices broken links: realpath must fail instead of treating them as new files.
  file=path.resolve(fs.realpathSync(ancestor),...missing);
 }catch{return 'unavailable_path';}
 if(file!==root&&!file.startsWith(root+path.sep))return 'outside_fixture';
 if(toolName==='read')return null;
 return file.startsWith(path.join(root,'src')+path.sep)||file===path.join(root,'cli.mjs')?null:'protected_write';
}
