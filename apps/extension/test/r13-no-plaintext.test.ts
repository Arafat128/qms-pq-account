import { afterEach, expect, it } from "vitest";
import { boot, RECIPIENT } from "./harness";

function storageDump(h: any): string {
  return JSON.stringify({
    local: [...h.local.m.entries()],
    session: [...h.session.m.entries()],
  });
}

afterEach(async () => {
  const d = await import("../src/background/deadlines.ts");
  d.resetDeadlinesForTest();
});

it("never writes plaintext transaction details to extension storage after a send TIMEOUT", async () => {
  const h: any = await boot();
  await h.setup();
  const deadlines = await import("../src/background/deadlines.ts");
  deadlines.setDeadlinesForTest({ exclusiveOpMs: 300 });
  let release!: () => void;
  h.net.hangSend = new Promise<void>((r: () => void) => { release = r; });
  const res = await h.send();
  expect(res.ok).toBe(false);
  expect(res.code).toBe("TIMEOUT");

  const dump = storageDump(h);
  expect(dump).not.toContain("qms-late-activity");
  expect(h.session.m.has("qms-late-activity")).toBe(false);

  const late = h.local.m.get("ext:lateActivity");
  expect(late).toBeTruthy();
  const lateJson = JSON.stringify(late);
  expect(lateJson).not.toContain(RECIPIENT);
  expect(lateJson).not.toContain(RECIPIENT.toLowerCase());
  expect(lateJson).not.toContain("1000000000000");
  for (const row of late as { ephemeral?: unknown; iv?: unknown; data?: unknown; item?: unknown; to?: unknown }[]) {
    expect(row.ephemeral).toBeTruthy();
    expect(row.iv).toBeTruthy();
    expect(row.data).toBeTruthy();
    expect(row.item).toBeUndefined();
    expect(row.to).toBeUndefined();
  }

  release();
  h.net.hangSend = null;
}, 60_000);
