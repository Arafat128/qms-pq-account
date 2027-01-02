// Test harness: boots the REAL background/index.ts service worker with the REAL WalletCore over the in-memory FakeNet
// (EntryPoint + PQAccountV2.2 + bundler) from packages/wallet-core/test/helpers. Only chrome.* and the network are faked.
import { vi } from "vitest";
import { FakeNet } from "../../../packages/wallet-core/test/helpers/fakenet.ts";
import { encodeFunctionData, hexToBytes, toHex } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";
import { ACCOUNT_ABI, nonceForLeaf, userOpHash } from "../../../packages/wallet-core/src/userop.ts";
import { WALLET_LMS, WALLET_LMOTS, buildTree, lmsSignAt } from "../../../packages/wallet-core/src/lms.ts";
import type { WalletCore } from "@qms-pq/wallet-core";
import { getAddress, type Address, type Hex } from "../../../packages/wallet-core/node_modules/viem/_esm/index.js";

export const PASS = "orbit-Lantern-47-quiet-Harbor-x9";
export const RECIPIENT = "0x00000000000000000000000000000000000000aa";
export const FOREIGN = { I: ("0x" + "11".repeat(16)) as Hex, root: ("0x" + "22".repeat(32)) as Hex };

type Listener = (...a: any[]) => any;
function area() {
  const m = new Map<string, unknown>();
  return {
    m,
    async get(k?: string | string[] | null) {
      if (k == null) return Object.fromEntries(m);
      const keys = Array.isArray(k) ? k : [k];
      const out: Record<string, unknown> = {};
      for (const x of keys) if (m.has(x)) out[x] = structuredClone(m.get(x));
      return out;
    },
    async set(o: Record<string, unknown>) { for (const [k, v] of Object.entries(o)) m.set(k, structuredClone(v)); },
    async remove(k: string | string[]) { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  };
}

export interface Hooks {
  leafScanError: Error | null;
  accountReadError: Error | null;
  landedReadError: Error | null;
}

/** restart: boot again over the same chain and local storage, with session storage and memory wiped (browser restart). */
export async function boot(opts: { jitter?: boolean; restart?: { net: FakeNet; local: ReturnType<typeof area> } } = {}) {
  vi.resetModules();
  const net = opts.restart?.net ?? new FakeNet();
  const hooks: Hooks = { leafScanError: null, accountReadError: null, landedReadError: null };
  const listeners = { message: [] as Listener[], alarm: [] as Listener[], button: [] as Listener[], click: [] as Listener[], startup: [] as Listener[], installed: [] as Listener[], connect: [] as Listener[], windowRemoved: [] as Listener[] };
  const alarms = new Map<string, { name: string; periodInMinutes?: number; delayInMinutes?: number }>();
  const badge = { text: "", color: "", title: "" };
  const notifications: { id: string; title: string; message: string }[] = [];
  const cleared: string[] = [];
  const local = opts.restart?.local ?? area(), session = area();
  const access = { level: "" };
  const ev = (arr: Listener[]) => ({ addListener: (f: Listener) => arr.push(f) });
  const noop = { addListener: () => undefined };
  const windows = { created: [] as string[], removed: [] as number[], next: 1 };
  /** Commands the background sent to the WalletConnect offscreen page, and that page's fake state. */
  const offscreenDoc = { open: false, created: 0, cmds: [] as any[], sessions: [] as any[] };
  (globalThis as any).chrome = {
    storage: { local: Object.assign(local, { setAccessLevel: async (o: { accessLevel: string }) => { access.level = o.accessLevel; } }), session },
    offscreen: {
      hasDocument: async () => offscreenDoc.open,
      createDocument: async () => { offscreenDoc.open = true; offscreenDoc.created += 1; },
    },
    runtime: {
      getPlatformInfo: async () => ({ os: "linux", arch: "x86-64", nacl_arch: "x86-64" }),
      sendMessage: async (m: any) => {
        offscreenDoc.cmds.push(structuredClone(m));
        if (m?.target !== "qms-offscreen" || !offscreenDoc.open) return undefined;
        if (m.cmd === "disconnect") offscreenDoc.sessions = offscreenDoc.sessions.filter((s: any) => s.topic !== m.topic);
        return { ok: true, sessions: structuredClone(offscreenDoc.sessions) };
      },
      id: "extid", getURL: (p: string) => "chrome-extension://extid/" + p, onConnect: ev(listeners.connect), onMessage: ev(listeners.message), onInstalled: ev(listeners.installed), onStartup: ev(listeners.startup) },
    alarms: {
      create: async (name: string, o: any) => { alarms.set(name, { name, ...o }); },
      get: async (name: string) => alarms.get(name),
      onAlarm: ev(listeners.alarm),
    },
    notifications: {
      create: async (id: string, o: any) => { notifications.push({ id, title: o.title, message: o.message }); return id; },
      clear: async (id: string) => { cleared.push(id); return true; },
      onButtonClicked: ev(listeners.button), onClicked: ev(listeners.click),
    },
    permissions: { contains: async () => true },
    tabs: { create: async () => undefined },
    windows: {
      create: async (o: { url: string }) => { windows.created.push(o.url); return { id: windows.next++ }; },
      remove: async (id: number) => { windows.removed.push(id); },
      onRemoved: ev(listeners.windowRemoved),
    },
    action: {
      openPopup: async () => undefined,
      setBadgeText: async (o: { text: string }) => { badge.text = o.text; },
      setBadgeBackgroundColor: async (o: { color: string }) => { badge.color = o.color; },
      setTitle: async (o: { title: string }) => { badge.title = o.title; },
    },
  };
  let core!: WalletCore;
  vi.doMock("../src/core/index.ts", async (orig) => {
    const o: any = await orig();
    return {
      ...o,
      createWalletCore: (deps: any) => {
        core = new o.WalletCore({
          storage: o.coreStorage(deps.storage), chain: net, bundler: net, chainId: 19480,
          receiptPollMs: 1, receiptTimeoutMs: 50, restoreSkipSpan: 0, ...(opts.jitter ? {} : { resyncJitterSpan: 0 }),
        } as any);
        return core;
      },
      createChainReader: () => ({ getBalance: async () => 10n ** 21n, isContract: async () => false }),
    };
  });
  vi.doMock("../src/core/watchChain.ts", async (orig) => {
    const o: any = await orig();
    const account = async (address: string) => {
      if (hooks.accountReadError) throw hooks.accountReadError;
      const st = await net.accountState(address as Address);
      return o.toAccountState(st, net.now);
    };
    const leaves = async (address: string, epoch: number, qs: number[]) => {
      if (hooks.leafScanError) throw hooks.leafScanError;
      return net.leafUsage(address as Address, BigInt(epoch), qs);
    };
    return {
      ...o,
      createWatchChain: () => ({
        readAccount: account,
        async readLeaves(address: string, epoch: number) {
          const used = await leaves(address, epoch, Array.from({ length: 1024 }, (_, q) => q));
          return used.flatMap((u: boolean, q: number) => (u ? [q] : []));
        },
        readLeafUsage: (address: string, epoch: number, qs: number[]) => leaves(address, epoch, qs),
        async readLandedUserOps(address: string) {
          if (hooks.landedReadError) throw hooks.landedReadError;
          return net.landedUserOps(address as Address);
        },
        async read(address: string) {
          const a = await account(address);
          if (!a) return null;
          const used = a.leavesUsed > 0 ? await leaves(address, a.epoch, Array.from({ length: 1024 }, (_, q) => q)) : [];
          return { ...a, highestUsed: used.lastIndexOf(true), usedLeaves: used.flatMap((u: boolean, q: number) => (u ? [q] : [])) };
        },
      }),
    };
  });
  await import("../src/background/index.ts");
  const sender = { id: "extid", url: "chrome-extension://extid/popup.html" };
  const call = <T = any>(msg: Record<string, unknown>): Promise<{ ok: boolean; data?: T; code?: string; error?: string }> =>
    new Promise((res) => { for (const l of listeners.message) l(msg, sender, res); });
  const ok = async <T = any>(msg: Record<string, unknown>): Promise<T> => {
    const r = await call<T>(msg);
    if (!r.ok) throw new Error(String(msg.type) + " failed: " + r.code + " " + r.error);
    return r.data as T;
  };
  let cached: any = null;
  const account = () => { const s = (core as any).s; if (s) cached = s.data.accounts[0]; return cached as { id: string; address: Address; keys: any[] }; };
  const addr = () => getAddress(account().address);
  const acct = () => net.accounts.get(addr())!;
  const burn = (...qs: number[]) => { const e = acct().epoch; for (const q of qs) net.markUsed(addr(), e, q); };
  const foreignPropose = (q = 1008, halfPending = false, key = FOREIGN) => {
    burn(q);
    acct().pending = { I: key.I.toLowerCase() as Hex, root: key.root.toLowerCase() as Hex, executeAfter: halfPending ? 0 : net.now + acct().delay };
  };
  const send = async () => {
    const r = await ok<any>({ type: "reviewSend", to: RECIPIENT, amount: "0.000001" });
    return call<any>({ type: "send", reviewId: r.reviewId });
  };
  /** Someone holding a copy of the current key signs leaf q of epoch 0 and submits it directly (as the core tests do). */
  const thief = async (q: number, callData: Hex) => {
    const k = account().keys.find((x: any) => x.epoch === 0);
    const I = hexToBytes(k.I); const seed = new Uint8Array(k.seed);
    const op: any = {
      sender: addr(), nonce: nonceForLeaf(0n, q), callData, signature: "0x",
      callGasLimit: 60_000n, verificationGasLimit: 320_000n, preVerificationGas: 60_000n,
      maxFeePerGas: net.maxFee, maxPriorityFeePerGas: net.maxFee,
    };
    const hash = userOpHash(op, 19480);
    op.signature = toHex(lmsSignAt(I, seed, buildTree(I, seed, WALLET_LMS, WALLET_LMOTS), q, hexToBytes(hash), WALLET_LMS, WALLET_LMOTS, 4));
    return net.send(op);
  };
  const thiefPropose = (q: number, key = FOREIGN) => thief(q, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "proposeKeyRotation", args: [key.I, key.root] }));
  const thiefCancel = (q: number) => thief(q, encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "cancelKeyRotation" }));
  /** Leaf indices this wallet bound for the key with this root, read straight from the stored core leaf records. */
  const storedSigned = (root: string) => {
    const r = root.slice(2).toLowerCase();
    const s = new Set<number>();
    for (const c of ["a", "b"]) {
      const v = local.m.get("core:qms-pq/leaf/" + r + "/" + c);
      if (typeof v === "string") for (const q of Object.keys(JSON.parse(v).signed ?? {})) s.add(Number(q));
    }
    return [...s].sort((x, y) => x - y);
  };
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const alerts = async () => (await ok<any>({ type: "checkSecurity" }));
  const fireAlarm = async () => { for (const l of listeners.alarm) l({ name: "qms-security-watch" }); await settle(); await ok({ type: "getSecurityAlerts" }); };
  const setup = async () => {
    await ok({ type: "createVault", password: PASS });
    await ok({ type: "newRecoveryPhrase" });
    await ok({ type: "confirmBackup" });
    const first = await send();
    if (!first.ok) throw new Error("first send failed " + JSON.stringify(first));
    await alerts();
    account();
  };
  const propose = async () => {
    const first = await call<any>({ type: "executeRotation" });
    if (first.ok) return first.data;
    if (first.code !== "BACKUP_REQUIRED") throw new Error("executeRotation " + first.code);
    await ok({ type: "exportBackup" });
    await ok({ type: "confirmBackup" });
    return ok<any>({ type: "executeRotation" });
  };
  /** A site's content-script port. origin and the rest of sender come from the browser in real use. */
  const site = (origin: string, over: Record<string, unknown> = {}) => {
    const msgL: Listener[] = [], discL: Listener[] = [];
    const posted: any[] = [];
    const state = { disconnected: false };
    const port = {
      name: "qms-dapp", sender: { id: "extid", origin, url: origin + "/app", tab: { id: 7 }, frameId: 0, ...over },
      postMessage: (m: any) => { posted.push(structuredClone(m)); },
      disconnect: () => { state.disconnected = true; },
      onMessage: ev(msgL), onDisconnect: ev(discL),
    };
    for (const l of listeners.connect) l(port);
    let n = 0;
    const request = (method: string, params?: unknown, extra: Record<string, unknown> = {}) => new Promise<any>((resolve) => {
      const id = "r" + ++n;
      const t = setInterval(() => { const r = posted.find((p) => p.id === id); if (r) { clearInterval(t); resolve(r); } }, 2);
      for (const l of msgL) l({ id, method, params, ...extra });
    });
    const send = (msg: unknown) => { for (const l of msgL) l(msg); };
    const events = (name: string) => posted.filter((p) => p.event === name);
    return { port, posted, request, send, events, state };
  };
  let seenWindows = 0;
  /** The request id of the next approval window the background opens (waits for one newer than the last seen). */
  const lastRequestId = async () => {
    for (let i = 0; i < 1000 && windows.created.length <= seenWindows; i++) await new Promise((r) => setTimeout(r, 2));
    seenWindows = windows.created.length;
    const url = windows.created[windows.created.length - 1] ?? "";
    return new URL(url).searchParams.get("request") ?? "";
  };
  /** A message from the WalletConnect offscreen page; resolves with the background's answer (undefined if none). */
  const fromOffscreen = (msg: Record<string, unknown>) => new Promise<any>((resolve) => {
    let async = false;
    for (const l of listeners.message) if (l(msg, { id: "extid", url: "chrome-extension://extid/offscreen.html" }, resolve) === true) async = true;
    if (!async) resolve(undefined);
  });
  const closeWindow = (id: number) => { for (const l of listeners.windowRemoved) l(id); };
  return { accessLevel: access.level, windows, site, lastRequestId, closeWindow, offscreenDoc, fromOffscreen, alarms, badge, thief, thiefPropose, thiefCancel, storedSigned, net, hooks, notifications, cleared, listeners, call, ok, send, alerts, fireAlarm, setup, propose, burn, foreignPropose, account, acct, addr, core: () => core, session, local, settle };
}