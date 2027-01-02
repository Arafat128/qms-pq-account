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

it("a normal send does not inherit another operation's late Activity context",async()=>{
 const h:any=await boot();await h.setup();
 const A=(await h.ok<any>({type:"getState"})).activeAccountId;
 const c=h.core();
 const sendGate=gate(),hold=gate();
 const orig=h.net.send.bind(h.net);
 const put=c.putAppData.bind(c);
 let armed=false,entered=false;
 const ops:any[]=[];
 try{
   h.net.send=async(op:any)=>{ops.push(op);if(ops.length===1)await sendGate.p;return orig(op);};
   (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
   expect((await h.send()).code).toBe("TIMEOUT");
   (await dl()).resetDeadlinesForTest();

   c.putAppData=async(k:string,v:string)=>{
     if(armed&&k==="activity:"+A){
       armed=false;entered=true;await hold.p;
     }
     return put(k,v);
   };
   armed=true;sendGate.release();
   await until(()=>entered);

   const second=h.send();
   await until(()=>ops.length===2);
   await sleep(500);
   hold.release();
   const r2=await timed("second send",second,5000);
   await sleep(400);
   const rows=await h.ok<any[]>({type:"getActivity"});
   console.log("context",JSON.stringify({second:r2.ok,first:hashOf(ops[0]).slice(-8),secondHash:hashOf(ops[1]).slice(-8),rows:brief(rows)}));
   expect(rows.filter(x=>x.userOpHash?.toLowerCase()===hashOf(ops[0]))).toHaveLength(1);
   expect(rows.filter(x=>x.userOpHash?.toLowerCase()===hashOf(ops[1]))).toHaveLength(1);
   expect(rows.find(x=>x.userOpHash?.toLowerCase()===hashOf(ops[1]))?.lateId).toBeUndefined();
 }finally{sendGate.release();hold.release();c.putAppData=put;h.net.send=orig;}
},30000);
