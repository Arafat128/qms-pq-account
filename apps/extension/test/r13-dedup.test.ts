import { expect, it } from "vitest";
import { boot } from "./harness";

it("a pending rotation that later lands updates Activity", async () => {
  const h: any = await boot(); await h.setup();
  await h.core().planRotation(h.account().id);
  await h.ok({ type: "exportBackup" }); await h.ok({ type: "confirmBackup" });
  const orig = h.net.send.bind(h.net);
  const held: any[] = [];
  h.net.send = async (op: any) => { held.push(op); throw new Error("bundler offline"); };
  const first = await h.call({ type: "executeRotation" });
  const show = async () => (await h.ok<any[]>({ type: "getActivity" })).filter(a => a.kind.startsWith("rotation")).map(a => ({ kind: a.kind, status: a.status, leaf: a.leaf, hash: a.userOpHash }));
  console.log("FIRST", JSON.stringify({ code: first.code, ok: first.ok, phase: first.data?.phase, act: await show(), held: held.length }));
  h.net.send = orig;
  const second = await h.call({ type: "executeRotation" });
  const after = await show();
  console.log("SECOND", JSON.stringify({ code: second.code, ok: second.ok, error: second.error, phase: second.data?.phase, act: after }));
  expect(after.some(a => a.status === "included")).toBe(true);
}, 30_000);
