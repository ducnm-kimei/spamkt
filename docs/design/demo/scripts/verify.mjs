// Offline checks: compile repository TS in memory; no app server, browser, or network.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const ts=require('typescript');
const cache=new Map();
function load(file){
 const absolute=path.resolve(file);
 if(cache.has(absolute))return cache.get(absolute).exports;
 const module={exports:{}};cache.set(absolute,module);
 const code=ts.transpileModule(fs.readFileSync(absolute,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
 const localRequire=id=>{if(id.startsWith('.')){const base=path.resolve(path.dirname(absolute),id);const target=[base+'.ts',base+'.tsx',base+'/index.tsx'].find(f=>fs.existsSync(f));if(!target)throw new Error('Missing import '+id);return load(target);}return require(id);};
 vm.runInThisContext('(function(require,module,exports){'+code+'\n})',{filename:absolute})(localRequire,module,module.exports);
 return module.exports;
}
const {createSeed,today,transitions}=load('src/data/seed.ts');
const {hasScope,stockBalance,isAvailable,canTransition}=load('src/store/domain.ts');
let checks=0;
const check=(condition,message)=>{assert.ok(condition,message);checks++};
const state=createSeed();
check(state.customers.length===60,'60 customers');
check(state.conversations.length===25,'25 conversations');
check(state.staff.length===12,'12 staff');
for(const role of ['owner','manager','sale','technician'])for(let branch=0;branch<3;branch++){
 const expected=role==='owner'||role==='manager'&&branch===0||role==='sale'||role==='technician';
 check(hasScope(role,branch,role==='technician'?'s3':'s2')===expected,'Role scope '+role);
 check(!hasScope(role,branch,'other',branch===0?1:0),'Branch filter never expands scope');
}
check(!hasScope('sale',0,'s3'),'Sale cannot read technician assignments');
check(!hasScope('technician',0,'s2'),'Technician cannot read sale assignments');
check(stockBalance(state,'p0',0)===6,'Ledger opening balance');
state.movements.push({id:'test',productId:'p0',branch:0,quantity:-2,type:'sale',time:new Date().toISOString(),lot:'test',expiry:'2027-01-01'});
check(stockBalance(state,'p0',0)===4,'Sale decrements ledger');
check(stockBalance(state,'p0',1)===6,'No cross-branch movement');
const free=createSeed();free.appointments=[];
check(isAvailable(free,'s3',0,today,'09:00','sv0'),'Open appointment fits shift');
check(!isAvailable(free,'s3',1,today,'09:00','sv0'),'Staff outside branch denied');
check(!isAvailable(free,'s3',0,today,'11:30','sv0'),'Cleanup included before break');
free.shifts['s3|'+today]='Nghỉ';
check(!isAvailable(free,'s3',0,today,'09:00','sv0'),'Leave blocks availability');
free.shifts['s3|'+today]='Sáng';
const appointment={id:'test',customerId:'c0',branch:0,staffId:'s3',date:today,time:'09:00',serviceId:'sv0',status:'Đã xác nhận',history:[]};free.appointments.push(appointment);
check(!isAvailable(free,'s3',0,today,'10:00','sv0'),'Overlapping cleanup denied');
check(isAvailable(free,'s3',0,today,'10:15','sv0'),'Next appointment after cleanup');
check(canTransition('owner',appointment,'Đã check-in'),'Owner updates status');
check(!canTransition('sale',appointment,'Đã xác nhận'),'Sale cannot approve');
check(canTransition('technician',appointment,'Đang làm'),'Assigned technician starts service');
check(!canTransition('technician',{...appointment,staffId:'s4'},'Hoàn thành'),'Other technician denied');
check(!transitions['Hoàn thành'],'Completed is terminal');
// Render each screen with each demo role to detect runtime render errors.
const React=require('react');const {renderToString}=require('react-dom/server');const {MemoryRouter}=require('react-router-dom');
const {Provider}=load('src/store/index.tsx');
const screens=[['Dashboard','Dashboard'],['Dashboard','Reports'],['Chat','Chat'],['Customers','Customers'],['Appointments','Appointments'],['Appointments','Shifts'],['Campaigns','Campaigns'],['Inventory','Inventory'],['Management','Staff'],['Management','AuditLog'],['Management','Settings'],['Management','Admin'],['Booking','PublicBooking']];
const originalError=console.error;
console.error=(message,...args)=>{if(typeof message==='string'&&message.includes('useLayoutEffect does nothing on the server'))return;originalError(message,...args)};
for(const role of ['owner','manager','sale','technician']){
 const current=createSeed();current.role=role;current.loggedIn=true;current.branch=role==='owner'?-1:0;
 globalThis.localStorage={getItem:()=>JSON.stringify(current),setItem:()=>{}};
 for(const [file,name] of screens){const Screen=load('src/pages/'+file+'.tsx')[name];const html=renderToString(React.createElement(Provider,null,React.createElement(MemoryRouter,null,React.createElement(Screen))));check(html.length>100,'SSR '+name+' as '+role);}
}
console.error=originalError;
console.log(`PASS: ${checks} seed, scope, ledger, availability, status and screen rendering checks.`);
