import { afterEach, describe, expect, it } from "vitest";
import { boot, PASS, RECIPIENT } from "./harness";
import { userOpHash } from "../../../packages/wallet-core/src/userop.ts";

const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const dl=()=>import("../src/background/deadlines.ts");
const J=(v:any)=>JSON.stringify(v,(_,x)=>typeof x==="bigint"?x.toString():x);
const log=(n:string,v:any)=>console.log(n,J(v));
function gate(){let release!:()=>void;const p=new Promise<void>(r=>{release=r});return {p,release};}
async function act(h:any){return (await h.ok<any[]>({type:"getActivity"})).map(a=>({kind:a.kind,status:a.status,leaf:a.leaf,hash:a.userOpHash,to:a.to,valueWei:a.valueWei}));}
const brief=(a:any[])=>a.map(x=>[x.kind,x.status,x.leaf,x.hash?.slice(-8)??null]);
const late=(h:any)=>(h.local.m.get("ext:lateActivity") as any[]|undefined)?.length??0;
async function relock(h:any){await h.ok({type:"lock"});await h.ok({type:"unlock",password:PASS});await sleep(150);}
function leaves(h:any){return J([...h.local.m].filter(([k]:any)=>k.startsWith("core:qms-pq/leaf/")));}

async function start(h:any, land=false){
 const g=gate(); const orig=h.net.send.bind(h.net); const held:any[]=[];
 h.net.send=async(op:any)=>{held.push(op);if(land)await orig(op);await g.p;throw new Error("old worker terminated");};
 (await dl()).setDeadlinesForTest({exclusiveOpMs:1200});
 const r=await h.send();
 (await dl()).resetDeadlinesForTest();
 expect(r.code,J(r)).toBe("TIMEOUT");
 expect(held).toHaveLength(1);
 return {g,orig,op:held[0],hash:userOpHash({...held[0],signature:"0x"},19480).toLowerCase()};
}
async function restart(h:any,s:any){
 const snap=structuredClone([...h.local.m]);
 h.core().lock();s.g.release();await sleep(500);
 h.net.send=s.orig;
 h.local.m.clear();for(const [k,v] of snap)h.local.m.set(k,v);
 return await boot({restart:{net:h.net,local:h.local}}) as any;
}

describe("98d5308 reconciliation",()=>{
 afterEach(async()=>{(await dl()).resetDeadlinesForTest();});

 it("lock, late callback, unlock and restart leave one entry",async()=>{
  const h:any=await boot();await h.setup();
  const g=gate();let op:any;
  const orig=h.net.send.bind(h.net);
  h.net.send=async(x:any)=>{op=x;await g.p;return orig(x);};
  (await dl()).setDeadlinesForTest({exclusiveOpMs:1200});
  const r=await h.send();expect(r.code).toBe("TIMEOUT");
  (await dl()).resetDeadlinesForTest();
  const hash=userOpHash({...op,signature:"0x"},19480).toLowerCase();
  const stored=h.local.m.get("ext:lateActivity");
  expect(late(h)).toBe(1);
  const raw=J(stored).toLowerCase();
  expect(raw).not.toContain(RECIPIENT.slice(2).toLowerCase());
  expect(raw).not.toContain("1000000000000");
  expect(raw).not.toContain(hash.slice(2));
  expect(Object.keys((stored as any[])[0]).sort()).toEqual(["data","ephemeral","iv"]);

  console.log("STEP const before=await act(h);"); const before=await act(h);
  console.log("STEP await h.ok({type:lock});"); await h.ok({type:"lock"});
  g.release();h.net.send=orig;
  await sleep(700);
  console.log("STEP await h.ok({type:unlock,password:PASS});"); await h.ok({type:"unlock",password:PASS});
  console.log("STEP const results=await Promise.all([act(h),act(h),act(h)]);"); const results=await Promise.all([act(h),act(h),act(h)]);
  console.log("STEP await relock(h);"); await relock(h);
  console.log("STEP const h2:any=await boot({restart:{net:h.net,local:h.local}});"); const h2:any=await boot({restart:{net:h.net,local:h.local}});
  console.log("STEP await h2.ok({type:unlock,password:PASS});"); await h2.ok({type:"unlock",password:PASS});
  const after=await act(h2);
  log("combined",{before:brief(before),results:results.map(brief),after:brief(after),late:late(h2)});
  expect(after.filter(x=>x.hash?.toLowerCase()===hash).map(x=>x.status)).toEqual(["included"]);
  expect(after).toHaveLength(2);
  for(const x of results)expect(x).toHaveLength(2);
 },30000);

 it.each(["never lands","rejected","released"])("shows %s correctly",async(mode)=>{
  const h:any=await boot();await h.setup();
  const s=await start(h);
  const h2:any=await restart(h,s);
  await h2.ok({type:"unlock",password:PASS});
  const first=await act(h2);
  let release:any=null;
  if(mode==="rejected"){h2.hooks.landedReadError=new Error("offline");}
  if(mode==="released"){
   try{release=await h2.core().releasePendingSends((await h2.ok<any>({type:"getState"})).activeAccountId);}catch(e:any){release=String(e.message);}
  }
  await relock(h2);
  const second=await act(h2);
  h2.hooks.landedReadError=null;
  let third:any[]=[];
  await sleep(400);
  for(let i=0;i<40;i++){
    third=await act(h2);
    const row=third.find(x=>x.leaf===1);
    if(row&&(mode==="released"?true:row.status==="reverted"||row.status==="pending")) {
      if(mode==="released"||i>=3) break;
    }
    await sleep(50);
  }
  log(mode,{first:brief(first),release,second:brief(second),third:brief(third),late:late(h2),pending:(await h2.ok<any>({type:"getPendingSends"})).items.map((x:any)=>x.leaf)});
  expect(third.filter(x=>x.leaf===1&&x.status==="included")).toHaveLength(0);
  const row=third.find(x=>x.leaf===1);
  expect(row).toBeTruthy();
  expect(["pending","reverted"]).toContain(row.status);
  if(mode==="never lands"||mode==="rejected"){
   expect(row.status).toBe("pending");
   expect((await h2.ok<any>({type:"getPendingSends"})).items.map((x:any)=>x.leaf)).toContain(1);
  }
 },30000);

 it("rejected late send",async()=>{
  const h:any=await boot();await h.setup();
  const g=gate();h.net.hangSend=g.p;
  (await dl()).setDeadlinesForTest({exclusiveOpMs:1200});
  const r=await h.send();expect(r.code).toBe("TIMEOUT");
  (await dl()).resetDeadlinesForTest();
  h.net.rejectSends=true;g.release();h.net.hangSend=null;
  await sleep(800);
  const a=await act(h);
  await relock(h);
  let b:any[]=[];
  for(let i=0;i<40;i++){b=await act(h);if(b.some(x=>x.leaf===1&&x.status==="pending"))break;await sleep(50);}
  log("rejected callback",{a:brief(a),b:brief(b),late:late(h)});
  expect(b.filter(x=>x.leaf===1&&x.status==="included")).toHaveLength(0);
  const failed=b.filter(x=>x.leaf===1);
  expect(failed).toHaveLength(1);
  expect(failed[0].status).toBe("pending");
  expect((await h.ok<any>({type:"getPendingSends"})).items.map((x:any)=>x.leaf)).toContain(1);
 },30000);

 it("reconciles account A only into A without signing",async()=>{
  const h:any=await boot();await h.setup();
  const A=(await h.ok<any>({type:"getState"})).activeAccountId;
  const B=(await h.ok<any>({type:"createAccount",label:"B"})).id;
 await h.ok({type:"switchAccount",id:A});
  const s=await start(h);
  const h2:any=await restart(h,s);
  await h2.ok({type:"unlock",password:PASS});
  await h2.ok({type:"switchAccount",id:B});
  const before=leaves(h2);
  let sends=0,signs=0;
  const send=h2.net.send.bind(h2.net);
  h2.net.send=async(...args:any[])=>{sends++;return send(...args);};
  for(const m of ["buildAndSend","resendPending","executeRotation","migrateStep","sendCall"]){
   const c=h2.core();if(typeof c[m]==="function"){const o=c[m].bind(c);c[m]=async(...args:any[])=>{signs++;return o(...args);};}
  }
  const b1=await act(h2);
  await h2.ok({type:"switchAccount",id:A});
  const a1=await act(h2);
  log("accounts",{A,B,a1:brief(a1),b1:brief(b1),sends,signs,leavesSame:leaves(h2)===before});
  expect(b1).toEqual([]);
  expect(a1.filter(x=>x.hash?.toLowerCase()===s.hash)).toHaveLength(1);
  expect(sends).toBe(0);expect(signs).toBe(0);expect(leaves(h2)).toBe(before);
  await s.orig(s.op);
  await h2.ok({type:"switchAccount",id:B});
  const landedLeaves=leaves(h2);
  const b2=await act(h2);
  await h2.ok({type:"switchAccount",id:A});
  let a2:any[]=[];
  for(let i=0;i<40;i++){a2=await act(h2);if(a2.some(x=>x.hash?.toLowerCase()===s.hash&&x.status==="included"))break;await sleep(50);}
  expect(b2).toEqual([]);
  expect(a2.filter(x=>x.hash?.toLowerCase()===s.hash).map(x=>x.status)).toEqual(["included"]);
  expect(sends).toBe(0);expect(signs).toBe(0);expect(leaves(h2)).toBe(landedLeaves);
 },30000);

 it("a second timeout before signing does not attach an unrecorded earlier transaction",async()=>{
  const h:any=await boot();await h.setup();
  const id=(await h.ok<any>({type:"getState"})).activeAccountId;
  const orig=h.net.send.bind(h.net);
  // An earlier signed send completes while locked is normally deferred. Make the earlier
  // transaction exist without Activity by sending through the core, modelling an older missing entry.
  const c=h.core();
  await c.buildAndSend({accountId:id,to:"0x00000000000000000000000000000000000000bb",valueWei:7n});
  const g=gate();
  c.buildAndSend=async()=>{await g.p;throw new Error("second send failed before signing");};
  (await dl()).setDeadlinesForTest({exclusiveOpMs:1200});
  const r=await h.send();expect(r.code).toBe("TIMEOUT");
  (await dl()).resetDeadlinesForTest();
  g.release();await sleep(200);
  let full:any[]=[];
  for(let i=0;i<40;i++){
    full=await h.ok<any[]>({type:"getActivity"});
    if(full.some(x=>x.valueWei==="1000000000000"&&x.leaf===1&&x.status==="reverted")) break;
    await sleep(50);
  }
  const a=full.map(x=>({kind:x.kind,status:x.status,leaf:x.leaf,hash:x.userOpHash,to:x.to,valueWei:x.valueWei,reason:x.reason}));
  log("unsigned timeout",{a,late:late(h)});
  h.net.send=orig;
  const claimed=a.filter(x=>x.valueWei==="1000000000000"&&x.to?.toLowerCase()===RECIPIENT.toLowerCase()&&x.leaf!==0);
  expect(claimed.filter(x=>x.status==="included")).toHaveLength(0);
  expect(claimed.filter(x=>x.status==="reverted")).toHaveLength(1);
  expect(claimed.find(x=>x.status==="reverted")?.hash??null).toBeNull();
  expect(String(claimed.find(x=>x.status==="reverted")?.reason??"")).toMatch(/not sent|failed/i);
 },30000);

 it("missing encryption key before sending prevents the send",async()=>{
  const h:any=await boot();await h.setup();
  const c=h.core();
  const orig=h.net.send.bind(h.net);let sends=0;
  h.net.send=async(...args:any[])=>{sends++;return orig(...args);};
  const review=await h.ok<any>({type:"reviewSend",to:RECIPIENT,amount:"0.000001"});
  const key="core:qms-pq/app/deferred-activity-key";
  c.getAppData && null;
  const saved=h.local.m.get(key);
  h.local.m.set(key,"corrupted");
  const r=await h.call({type:"send",reviewId:review.reviewId});
  log("missing key",{r,sends,late:late(h),deferred:((h.local.m.get("ext:deferredActivity") as any[])??[]).length,session:[...h.session.m.keys()]});
  h.local.m.set(key,saved);
  expect(r.ok).toBe(false);
  expect(sends).toBe(0);
  expect(late(h)).toBe(0);
 },30000);
});
