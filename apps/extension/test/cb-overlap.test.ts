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

it("overlapping reconciliations do not retain a completed operation",async()=>{
 const h:any=await boot();await h.setup();
 const g=gate(),hold=gate();const orig=h.net.send.bind(h.net);
 let op:any;let c:any;let rd:any;
 try{
  h.net.send=async(x:any)=>{op=x;await g.p;throw new Error("old worker terminated");};
  (await dl()).setDeadlinesForTest({exclusiveOpMs:1500});
  expect((await h.send()).code).toBe("TIMEOUT");
  (await dl()).resetDeadlinesForTest();
  const snap=structuredClone([...h.local.m]);
  h.core().lock();h.core().receiptTimeoutMs=20;g.release();await sleep(500);
  h.net.send=orig;
  h.local.m.clear();for(const [k,v] of snap as any[])h.local.m.set(k,v);
  const h2:any=await boot({restart:{net:h.net,local:h.local}});
  await h2.ok({type:"unlock",password:PASS});await sleep(500);
  c=h2.core();rd=c.storedPendingSends.bind(c);
  let calls=0;
  c.storedPendingSends=async(...args:any[])=>{calls++;if(calls===1)await hold.p;return rd(...args);};
  const before=JSON.stringify(h2.local.m.get("ext:lateActivity"));
  await h2.ok({type:"getActivity"});await until(()=>calls===1);
  await h2.ok({type:"getActivity"});await sleep(500);
  const middle=await journal(h2);
  console.log("overlap middle",JSON.stringify({calls,changed:before!==JSON.stringify(h2.local.m.get("ext:lateActivity")),journal:middle.map(x=>[x.item.status,x.linkOnly??false])}));
  await orig(op);
  hold.release();await sleep(600);
  const after=await journal(h2);
  const rows=await h2.ok<any[]>({type:"getActivity"});await sleep(400);
  const later=await journal(h2);
  console.log("overlap result",JSON.stringify({calls,after:after.map(x=>[x.item.status,x.linkOnly??false]),later:later.map(x=>[x.item.status,x.linkOnly??false]),rows:brief(rows)}));
  expect(rows.filter(x=>x.userOpHash?.toLowerCase()===hashOf(op)).map(x=>x.status)).toEqual(["included"]);
  expect(after).toHaveLength(0);
 }finally{hold.release();g.release();if(c&&rd)c.storedPendingSends=rd;h.net.send=orig;}
},40000);
