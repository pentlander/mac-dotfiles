import {tap} from 'node:test/reporters';
export default async function* report(source) {
 const passed=[], failed=[]; let unexpected=false,uncertain=false;
 async function* tracked() {
  for await(const event of source) {
   if(event.type==='test:pass' && event.data.nesting===0) passed.push(event.data.name);
   if(event.type==='test:fail' && event.data.nesting===0) failed.push(event.data.name);
   if(event.type==='test:stdout'||event.type==='test:stderr') unexpected=true;
   if(event.data?.skip||event.data?.todo)uncertain=true;
   yield event;
  }
 }
 for await(const chunk of tap(tracked())) yield chunk;
 yield '\nBENCH_RESULT:'+JSON.stringify({passed,failed,unexpected,uncertain})+'\n';
}
