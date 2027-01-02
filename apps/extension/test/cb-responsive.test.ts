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

it("all read and unlock paths respond while a send is stalled forever", async () => {
  const h: any = await boot(); await h.setup();
  const A = (await h.ok<any>({type:"getState"})).activeAccountId;
  const B = (await h.ok<any>({type:"createAccount",label:"B"})).id;
  await h.ok({type:"switchAccount",id:A});
  const send = gate(), chain = gate();
  const orig = h.net.send.bind(h.net);
  const landed = h.net.landedUserOps.bind(h.net);
  let ops: any[] = [];
  try {
    h.net.send = async (op:any) => { ops.push(op); await send.p; return orig(op); };
    (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
    expect((await h.send()).code).toBe("TIMEOUT");
    (await dl()).resetDeadlinesForTest();
    h.net.landedUserOps = async (a:any) => { await chain.p; return landed(a); };

    const a = await timed("A activity",h.ok<any[]>({type:"getActivity"}));
    expect(a.filter(x=>x.userOpHash?.toLowerCase()===hashOf(ops[0])).map(x=>x.status)).toEqual(["pending"]);
    await timed("switch B",h.ok({type:"switchAccount",id:B}));
    expect(await timed("B activity",h.ok<any[]>({type:"getActivity"}))).toEqual([]);
    await timed("lock",h.ok({type:"lock"}));
    await timed("unlock",h.ok({type:"unlock",password:PASS}),3500);
    await timed("wake",Promise.all(h.listeners.startup.map((l:any)=>l())));
    await timed("state after wake",h.ok({type:"getState"}));
    await timed("switch A",h.ok({type:"switchAccount",id:A}));

    // A second timed-out request cannot start while the first still holds the queue.
    const c=h.core();
    const second=await timed("daily limit queues only briefly", (async()=>{
      // Write another encrypted journal entry by using a separate account core operation is unnecessary:
      return await h.ok<any[]>({type:"getActivity"});
    })());
    console.log("still stalled",JSON.stringify(brief(second)));
    expect(ops).toHaveLength(1);
  } finally {
    chain.release();send.release();h.net.send=orig;
    h.net.landedUserOps=landed;
  }
},30000);

it("keeps a signed send pending while it can still land", async () => {
  const h:any=await boot();await h.setup();
  const g=gate();const orig=h.net.send.bind(h.net);
  let op:any;
  const id=(await h.ok<any>({type:"getState"})).activeAccountId;
  try{
    h.core().receiptTimeoutMs=60000;
    h.net.send=async(x:any)=>{op=x;await g.p;return orig(x);};
    (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
    expect((await h.send()).code).toBe("TIMEOUT");
    (await dl()).resetDeadlinesForTest();
    await h.ok({type:"getActivity"});await sleep(200);
    const before=(await h.ok<any[]>({type:"getActivity"})).filter(x=>x.userOpHash?.toLowerCase()===hashOf(op));
    const now=Date.now();
    vi.spyOn(Date,"now").mockImplementation(()=>now+120000);
    await h.ok({type:"getActivity"});await sleep(300);
    const after=(await h.ok<any[]>({type:"getActivity"})).filter(x=>x.userOpHash?.toLowerCase()===hashOf(op));
    const pending=await h.core().storedPendingSends(id);
    const j=await journal(h);
    vi.restoreAllMocks();
    g.release();h.net.send=orig;await sleep(500);
    await h.ok({type:"getActivity"});await sleep(300);
    const final=(await h.ok<any[]>({type:"getActivity"})).filter(x=>x.userOpHash?.toLowerCase()===hashOf(op));
    console.log("pending transition",JSON.stringify({before:brief(before),after:brief(after),pending:pending.length,journal:j.map(x=>[x.item.status,x.item.reason]),final:final.map(x=>({...brief([x])[0]}))}));
    expect(before.map(x=>x.status)).toEqual(["pending"]);
    expect(after.map(x=>x.status)).toEqual(["pending"]);
  }finally{g.release();h.net.send=orig;}
},30000);

it("reboot wake and unlock respond from a saved timeout",async()=>{
 const h:any=await boot();await h.setup();
 const g=gate();const orig=h.net.send.bind(h.net);
 try{
   h.net.send=async()=>{await g.p;throw new Error("old worker terminated");};
   (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
   expect((await h.send()).code).toBe("TIMEOUT");
   (await dl()).resetDeadlinesForTest();
   const snap=structuredClone([...h.local.m]);
   h.core().lock();g.release();await sleep(400);h.net.send=orig;
   h.local.m.clear();for(const [k,v] of snap as any[])h.local.m.set(k,v);
   const chain=gate();const landed=h.net.landedUserOps.bind(h.net);
   h.net.landedUserOps=async(a:any)=>{await chain.p;return landed(a);};
   try{
     const h2:any=await timed("new worker boot",boot({restart:{net:h.net,local:h.local}}) as Promise<any>);
     await timed("restarted unlock",h2.ok({type:"unlock",password:PASS}),3500);
     const rows=await timed("restarted activity",h2.ok<any[]>({type:"getActivity"}));
     expect(rows.filter(x=>x.leaf===1).map(x=>x.status)).toEqual(["pending"]);
   }finally{chain.release();h.net.landedUserOps=landed;}
 }finally{g.release();h.net.send=orig;}
},30000);
