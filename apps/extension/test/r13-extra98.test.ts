import { afterEach, expect, it } from "vitest";
import { boot, RECIPIENT } from "./harness";
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const dl=()=>import("../src/background/deadlines.ts");
function gate(){let release!:()=>void;const p=new Promise<void>(r=>{release=r});return {p,release};}
afterEach(async()=>{(await dl()).resetDeadlinesForTest();});

it.each(["normal","late"])("migration records the sent amount when %s",async(mode)=>{
 const h:any=await boot();await h.setup();const c=h.core();
 const a=await c.createAccount("Old",{factoryVersion:"2.2",dailyLimitWei:10n**19n});
 await h.ok({type:"switchAccount",id:a.id});
 await c.createAccount("Other",{factoryVersion:"2.4"});
 await h.ok({type:"switchAccount",id:a.id});
 await h.ok({type:"startMigration",confirm:true});
 h.net.setBalance(a.address,10n**18n);
 const plan=await c.planMigration(a.id);
 h.net.setBalance(plan.toAddress,0n);
 const amount=(await c.planMigration(a.id)).assets.find((x:any)=>x.id==="seed").amountWei;
 const g=gate();const orig=h.net.send.bind(h.net);
 h.net.send=async(op:any)=>{if(mode==="late")await g.p;const r=await orig(op);h.net.setBalance(plan.toAddress,BigInt(amount));return r;};
 try{
  if(mode==="late")await (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
  const r=await h.call({type:"migrateStep",assetId:"seed",confirm:true});
  (await dl()).resetDeadlinesForTest();
  if(mode==="late")expect(r.code).toBe("TIMEOUT");else expect(r.ok,r.error).toBe(true);
  g.release();h.net.send=orig;
  let rows:any[]=[];
  for(let i=0;i<40;i++){await sleep(100);rows=(await h.ok<any[]>({type:"getActivity"})).filter(x=>x.method==="Move to v2.4");if(rows.some(x=>x.status==="included"))break;}
  await sleep(300);
  rows=(await h.ok<any[]>({type:"getActivity"})).filter(x=>x.method==="Move to v2.4");
  console.log("migration",mode,JSON.stringify(rows.map(x=>[x.status,x.leaf,x.valueWei])));
  expect(rows.map(x=>[x.status,x.valueWei])).toEqual([["included",amount]]);
 }finally{g.release();}
},40000);

