import { afterEach, expect, it, vi } from "vitest";
import { boot, PASS } from "./harness";
import { userOpHash } from "../../../packages/wallet-core/src/userop.ts";

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const dl = () => import("../src/background/deadlines.ts");
function gate() { let release!: () => void; const p = new Promise<void>(r => { release = r; }); return { p, release }; }
async function until(fn: () => any | Promise<any>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(20); }
  throw new Error("condition not reached");
}
async function timed<T>(label: string, p: Promise<T>, ms = 2500): Promise<T> {
  const t = performance.now();
  let timer: any;
  try {
    const v = await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(label + " did not respond")), ms); })]);
    console.log("timing", label, Math.round(performance.now() - t));
    return v;
  } finally { clearTimeout(timer); }
}
async function journal(h: any): Promise<any[]> {
  const keys = JSON.parse(await h.core().getAppData("deferred-activity-key"));
  const { openDeferred } = await import("../src/background/deferredActivity.ts");
  return Promise.all(((h.local.m.get("ext:lateActivity") ?? []) as any[]).map(s => openDeferred<any>(keys.privateKey, s)));
}
const brief = (rows: any[]) => rows.map(x => ({ kind: x.kind, status: x.status, leaf: x.leaf, reason: x.reason, hash: x.userOpHash?.slice(-8) ?? null, lateId: x.lateId?.slice(0, 6) }));
const hashOf = (op: any) => userOpHash({ ...op, signature: "0x" }, 19480).toLowerCase();
afterEach(async () => { vi.restoreAllMocks(); (await dl()).resetDeadlinesForTest(); });

it("retains an ordinary pending timeout record after reconciliation", async()=>{
 const h:any=await boot();await h.setup();
 const g=gate();const orig=h.net.send.bind(h.net);
 try{
   h.net.send=async(op:any)=>{await g.p;return orig(op);};
   (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
   expect((await h.send()).code).toBe("TIMEOUT");
   (await dl()).resetDeadlinesForTest();
   const before=structuredClone(h.local.m.get("ext:lateActivity"));
   let reads=0;const c=h.core();const rd=c.storedPendingSends.bind(c);
   c.storedPendingSends=async(...args:any[])=>{reads++;return rd(...args);};
   await h.ok({type:"getActivity"});
   await until(()=>reads>0);await sleep(400);
   const after=h.local.m.get("ext:lateActivity");
   const j=await journal(h);
   console.log("ordinary journal",JSON.stringify({before:(before as any[]).length,after:j.map(x=>[x.item.status,x.item.leaf]),rewritten:JSON.stringify(before)!==JSON.stringify(after)}));
   expect(j).toHaveLength(1);
   expect(JSON.stringify(after)).not.toEqual(JSON.stringify(before));
 }finally{g.release();h.net.send=orig;}
},30000);

it("concurrent reconciliation, removals and new timeouts preserve the correct journal",async()=>{
 const h:any=await boot();await h.setup();
 const A=(await h.ok<any>({type:"getState"})).activeAccountId;
 const B=(await h.ok<any>({type:"createAccount",label:"B"})).id;
 await h.ok({type:"switchAccount",id:A});

 const gates=[gate(),gate(),gate(),gate()];
 const orig=h.net.send.bind(h.net);
 const ops:any[]=[];
 const c=h.core();
 const rd=c.storedPendingSends.bind(c);
 const hold=gate();
 try{
   // First operation: rejected? Keep it pending by making the core return a pending result.
   const build=c.buildAndSend.bind(c);
   h.net.send=async(op:any)=>{const i=ops.length;ops.push(op);await gates[i].p;return orig(op);};

   // Begin all operations sequentially because the exclusive queue serializes them.
   (await dl()).setDeadlinesForTest({exclusiveOpMs:1200});
   c.buildAndSend=async(...args:any[])=>{throw new Error("unsigned failure");};
   // Create an unsigned failure through a gated replacement, so a record survives as failed/pending journal.
   const first=gate();
   c.buildAndSend=async()=>{await first.p;throw new Error("unsigned failure");};
   expect((await h.send()).code).toBe("TIMEOUT");
   first.release();await sleep(300);
   c.buildAndSend=build;

   // Second operation signs and is held. Release it as pending? Use lock-independent approach below.
   let secondPending=false;
   c.buildAndSend=async(...args:any[])=>{
      try{return await build(...args);}finally{}
   };
   expect((await h.send()).code).toBe("TIMEOUT");

   let blocked=0;
   c.storedPendingSends=async(...args:any[])=>{blocked++;await hold.p;return rd(...args);};
   const readers=[h.ok({type:"getActivity"}),h.ok({type:"getActivity"}),h.ok({type:"getActivity"})];
   await timed("activity during blocked reconciliation",Promise.all(readers));
   await until(()=>blocked>0);

   // Complete and remove the second operation.
   gates[0].release();
   await until(async()=>{
      const rows=await h.ok<any[]>({type:"getActivity"});
      return rows.some(x=>x.userOpHash?.toLowerCase()===hashOf(ops[0])&&x.status==="included");
   });

   // Add another timeout on B.
   await h.ok({type:"switchAccount",id:B});
   expect((await h.send()).code).toBe("TIMEOUT");
   const during=await timed("journal read",journal(h));

   // Lock while B is in flight. B completes and writes encrypted deferred activity.
   await timed("lock",h.ok({type:"lock"}));
   gates[1].release();
   await timed("deferred write",until(()=>((h.local.m.get("ext:deferredActivity")??[]) as any[]).length>0));

   c.storedPendingSends=rd;
   hold.release();
   await sleep(500);
   await timed("unlock",h.ok({type:"unlock",password:PASS}),3500);
   await sleep(300);
   const after=await timed("journal after",journal(h));
   await h.ok({type:"switchAccount",id:A});
   const aa=await timed("A",h.ok<any[]>({type:"getActivity"}));
   await h.ok({type:"switchAccount",id:B});
   const bb=await timed("B",h.ok<any[]>({type:"getActivity"}));
   console.log("race",JSON.stringify({secondPending,during:during.map(x=>[x.id===A?"A":"B",x.item.status,x.item.leaf]),after:after.map(x=>[x.id===A?"A":"B",x.item.status,x.item.leaf]),aa:brief(aa),bb:brief(bb)}));

   const removed=hashOf(ops[0]);
   expect(after.some(x=>x.item.userOpHash?.toLowerCase()===removed)).toBe(false);
   expect(after.some(x=>x.id===A&&!x.item.userOpHash)).toBe(true);
   expect(aa.filter(x=>x.userOpHash?.toLowerCase()===removed).map(x=>x.status)).toEqual(["included"]);
   expect(bb.filter(x=>x.userOpHash?.toLowerCase()===hashOf(ops[1])).map(x=>x.status)).toEqual(["included"]);
 }finally{
   hold.release();gates.forEach(g=>g.release());c.storedPendingSends=rd;h.net.send=orig;
 }
},40000);

it("a new timeout is retained with an earlier pending record during concurrent removals",async()=>{
 const h:any=await boot();await h.setup();
 const A=(await h.ok<any>({type:"getState"})).activeAccountId;
 const c=h.core();
 const orig=h.net.send.bind(h.net);
 const rd=c.storedPendingSends.bind(c);
 const build=c.buildAndSend.bind(c);
 const hold=gate();
 const gates=[gate(),gate(),gate()];
 const ops:any[]=[];
 try{
   // First: signed send returns a pending result, so its journal remains retained.
   h.net.send=async(op:any)=>{const i=ops.length;ops.push(op);await gates[i].p;return orig(op);};
   (await dl()).setDeadlinesForTest({exclusiveOpMs:1200});
   h.net.dropNext=1;
   h.core().receiptTimeoutMs=100;
   expect((await h.send()).code).toBe("TIMEOUT");
   gates[0].release();await sleep(600);
   h.core().receiptTimeoutMs=60000;
   const initial=await journal(h);
   expect(initial).toHaveLength(1);

   expect((await h.send()).code).toBe("TIMEOUT"); // second operation
   let blocked=0;
   c.storedPendingSends=async(...args:any[])=>{blocked++;await hold.p;return rd(...args);};
   await timed("start reconcile",h.ok({type:"getActivity"}));
   await until(()=>blocked>0);

   gates[1].release(); // second lands and removes itself
   await until(async()=>!(await journal(h)).some(x=>x.item.userOpHash?.toLowerCase()===hashOf(ops[1])));

   expect((await h.send()).code).toBe("TIMEOUT"); // third remains pending
   const during=await journal(h);
   await timed("activity while chain blocked",h.ok({type:"getActivity"}));

   c.storedPendingSends=rd;hold.release();await sleep(500);
   const after=await journal(h);
   const rows=await h.ok<any[]>({type:"getActivity"});
   console.log("three journal",JSON.stringify({initial:initial.map(x=>x.item.leaf),during:during.map(x=>x.item.leaf),after:after.map(x=>x.item.leaf),rows:brief(rows),A}));
   expect(after.map(x=>x.item.userOpHash?.toLowerCase()).sort()).toEqual([hashOf(ops[0]),hashOf(ops[2])].sort());
 }finally{
   hold.release();gates.forEach(g=>g.release());c.storedPendingSends=rd;c.buildAndSend=build;h.net.send=orig;
 }
},40000);
