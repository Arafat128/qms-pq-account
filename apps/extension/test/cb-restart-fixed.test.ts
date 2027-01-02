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

it("restart before the late result, with the old worker terminated",async()=>{
 const h:any=await boot();await h.setup();
 const root=h.account().keys.find((k:any)=>k.epoch===0).root as string;
 const id=h.account().id;
   h.core().receiptTimeoutMs=60000;
 const g=gate();const orig=h.net.send.bind(h.net);
 let op:any;
 try{
   h.net.send=async(x:any)=>{op=x;await g.p;throw new Error("old worker terminated");};
   (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
   expect((await h.send()).code).toBe("TIMEOUT");
   (await dl()).resetDeadlinesForTest();
   expect(op).toBeTruthy();

   const snap=structuredClone([...h.local.m]);
   h.core().lock(); h.core().receiptTimeoutMs=20;
   g.release();await sleep(500);
   h.net.send=orig;
   h.local.m.clear();for(const [k,v] of snap as any[])h.local.m.set(k,v);

   const h2:any=await timed("boot new worker",boot({restart:{net:h.net,local:h.local}}) as Promise<any>,3000);
   await timed("unlock new worker",h2.ok({type:"unlock",password:PASS}),3500);
   const pending=await timed("pending sends",h2.ok<any>({type:"getPendingSends"}),3000);
   const a=await timed("activity before landing",h2.ok<any[]>({type:"getActivity"}),3000);
   expect(a.filter(x=>x.userOpHash?.toLowerCase()===hashOf(op)).map(x=>x.status)).toEqual(["pending"]);
   expect(pending.items.map((x:any)=>x.leaf)).toContain(1);

   await h2.core().resendPending(id);
   await until(async()=>(await h2.ok<any[]>({type:"getActivity"})).some(x=>x.userOpHash?.toLowerCase()===hashOf(op)&&x.status==="included"));
   await h2.ok({type:"lock"});await h2.ok({type:"unlock",password:PASS});
   const a2=await h2.ok<any[]>({type:"getActivity"});
   console.log("fixed restart",JSON.stringify({before:brief(a),after:brief(a2),signed:h2.storedSigned(root)}));
   expect(a2.filter(x=>x.leaf===1).map(x=>x.status)).toEqual(["included"]);
   expect(h2.storedSigned(root)).toEqual([0,1]);
 }finally{g.release();h.net.send=orig;}
},30000);

it("baseline unlock time with no stalled operation",async()=>{
 const h:any=await boot();await h.setup();
 for(let i=0;i<3;i++){
   await h.ok({type:"lock"});
   await timed("baseline unlock",h.ok({type:"unlock",password:PASS}),5000);
 }
},30000);
