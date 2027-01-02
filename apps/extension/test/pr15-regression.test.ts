import { afterEach, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { boot, RECIPIENT } from "./harness";

const mock = vi.hoisted(() => ({ migration: null as any, index: 0, active: false }));
vi.mock("react", async (original) => {
  const actual: any = await original();
  const useState = (initial: any) => {
    if (mock.active) {
      const i = mock.index++;
      if (i === 0 && mock.migration) initial = mock.migration;
    }
    return actual.useState(initial);
  };
  return { ...actual, default: { ...actual.default, useState }, useState };
});

import { Migration } from "../src/ui/popup/screens/Migration";
import { Home } from "../src/ui/popup/screens/Home";
import { Backup } from "../src/ui/popup/screens/Backup";

const Q = 10n ** 15n;
afterEach(() => { mock.migration = null; mock.active = false; mock.index = 0; });

function renderMigration(plan: any) {
  mock.migration = { ...plan, factoryReady: true };
  mock.index = 0;
  mock.active = true;
  try {
    return renderToStaticMarkup(React.createElement(Migration, { nav: () => undefined }));
  } finally { mock.active = false; }
}

it("PR15-01: a signed-in user missing the signing key has a recovery action", () => {
  const state: any = { hasVault: true, locked: false, backupDone: true, activeAccountId: "a1" };
  const view: any = {
    id: "a1", label: "Main", address: "0x1111111111111111111111111111111111111111", balanceWei: "0",
    leaf: { used: 10, total: 1024, warn: false, urgent: false, remaining: 1014, mustRotate: false },
    status: { deployed: true, dailyLimitWei: "100", remainingTodayWei: "100", keyHeld: false, pendingDailyLimit: null,
      rotation: { phase: "not-proposed", executeAfter: null, chainTime: 1000 } }
  };
  const html = renderToStaticMarkup(React.createElement(Home, { view, state, nav: () => undefined }));
  expect(html).toContain("Signing blocked");
  expect(html).toContain('data-testid="missing-key-restore"');
  const backup = (st: any, v: any) => renderToStaticMarkup(React.createElement(Backup, { state: st, view: v, nav: () => undefined }));
  expect(backup(state, view)).toContain("Restore from a backup file");
  const held = { ...view, status: { ...view.status, keyHeld: true } };
  expect(renderToStaticMarkup(React.createElement(Home, { view: held, state, nav: () => undefined }))).not.toContain("missing-key-restore");
  for (const [st, v] of [
    [state, held],
    [state, null],
    [state, { ...view, status: null }],
    [{ ...state, locked: true }, view],
    [{ ...state, activeAccountId: "a2" }, view],
  ]) expect(backup(st, v)).not.toContain("Restore from a backup file");
});

it("PR15-02: migration shows the actual required balance before every insufficient seed", async () => {
  const h: any = await boot(); await h.setup();
  const c = h.core();
  const a = await c.createAccount("Old", { factoryVersion: "2.2", dailyLimitWei: 10n ** 19n });
  await c.buildAndSend({ accountId: a.id, to: RECIPIENT, valueWei: 1n });
  await c.createAccount("Old v2.4", { factoryVersion: "2.4" });
  const p = await c.startMigration(a.id, { confirm: true });
  await h.ok({ type: "switchAccount", id: a.id });
  const results: any[] = [];
  for (const [from, to, expected] of [
    [0n, 0n, "Needs 0.04 QMS"],
    [30n * Q, 0n, "Needs 0.04 QMS"],
    [40n * Q - 1n, 0n, "Needs 0.04 QMS"],
    [0n, 10n * Q, "Needs 0.03 QMS"],
    [25n * Q, 10n * Q, "Needs 0.03 QMS"],
    [40n * Q, 0n, "20000000000000000"],
    [30n * Q, 10n * Q, "10000000000000000"],
  ] as [bigint, bigint, string][]) {
    h.net.setBalance(a.address, from);
    h.net.setBalance(p.toAddress, to);
    const plan = await h.ok<any>({ type: "getMigration" });
    const html = renderMigration(plan);
    const seed = html.split("<li").find((x) => x.includes("QMS for deploy")) ?? "";
    results.push({ from: from.toString(), to: to.toString(), expected, actual: seed.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() });
  }
  for (const r of results) expect(r.actual, JSON.stringify(r)).toContain(r.expected);
  for (const r of results.slice(0, 5)) expect(r.actual, JSON.stringify(r)).toContain("Network fees can make the amount needed higher.");
  for (const r of results.slice(5)) expect(r.actual, JSON.stringify(r)).not.toContain("This account needs");
}, 120000);
