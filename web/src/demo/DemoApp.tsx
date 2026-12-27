import { useCallback, useEffect, useState } from "react";

interface Op {
  label: string; via: string; leaf: number; userOpHash: string; tx: string; block?: number;
  receiptGasUsed?: number; userOpActualGasUsed: number; success: boolean; at?: string;
}
interface Status {
  account: string; chainId: number; explorer: string; balance: string; deposit: string; keyEpoch: number;
  keyMatchesChain: boolean; leaves: { used: number; capacity: number }; bundlerOnline: boolean; history: Op[];
}
interface Bench {
  cap: number; verificationGasLimit: number; rows: { label: string; gas: number; kind: "ref" | "opt" | "worst" }[];
  samples: { local: number; qms: number }; live: { ops: number; mean: number; min: number; max: number } | null;
}
type Phase = { kind: "idle" } | { kind: "sending" } | { kind: "done"; op: Op } | { kind: "error"; message: string };

async function signerToken(): Promise<string> {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="signer-token"]');
  if (meta?.content) return meta.content;
  const r = await fetch("/api/session");
  if (!r.ok) throw new Error("Could not start a signer session. Reload the app.");
  return (await r.json()).token as string;
}

const short = (h: string, n = 6) => `${h.slice(0, n + 2)}…${h.slice(-4)}`;
const fmt = (n?: number) => (n === undefined ? "—" : n.toLocaleString("en-US"));
const qms = (s: string) => Number(s).toLocaleString("en-US", { maximumFractionDigits: 6 });

export function DemoApp() {
  const [status, setStatus] = useState<Status | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [mode, setMode] = useState<"transfer" | "noop">("transfer");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("0.0001");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [bench, setBench] = useState<Bench | null>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/status");
      if (!r.ok) throw new Error();
      setStatus(await r.json());
      setLoadError(false);
    } catch { setLoadError(true); }
  }, []);

  useEffect(() => {
    fetch("/api/benchmark").then((r) => (r.ok ? r.json() : null)).then(setBench).catch(() => setBench(null));
  }, [status?.history.length]);

  useEffect(() => { refresh(); const t = setInterval(refresh, 15000); return () => clearInterval(t); }, [refresh]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setPhase({ kind: "sending" });
    try {
      const token = await signerToken();
      const chainId = status?.chainId ?? 19480;
      const r = await fetch("/api/send", {
        method: "POST", headers: { "content-type": "application/json", "x-signer-token": token },
        body: JSON.stringify(mode === "transfer"
          ? { kind: "transfer", to, amountQms: amount, chainId, confirm: true }
          : { kind: "noop", chainId, confirm: true }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Send failed.");
      setPhase({ kind: "done", op: j });
      refresh();
    } catch (err) { setPhase({ kind: "error", message: err instanceof Error ? err.message : "Send failed." }); }
  }

  const ex = status?.explorer ?? "https://testnet.qmsscan.io";
  const used = status?.leaves.used ?? 0, cap = status?.leaves.capacity ?? 1024;
  const history = [...(status?.history ?? [])].reverse();

  return (
    <div className="page">
      <header>
        <div className="brand">
          <div className="logo">PQ</div>
          <div>
            <h1>Post-Quantum Account</h1>
            <p className="sub">ERC-4337 smart account secured by LMS hash-based signatures · QMS Testnet 2</p>
          </div>
        </div>
        <div className="pills">
          <span className={`pill ${status?.bundlerOnline ? "ok" : "warn"}`}>{status?.bundlerOnline ? "Bundler online" : "Bundler offline"}</span>
          <span className="pill">Chain {status?.chainId ?? 19480}</span>
        </div>
      </header>

      {loadError && <div className="banner">Can't reach the signer service. Start it and reload.</div>}

      <section className="grid">
        <div className="card wide">
          <div className="label">Account</div>
          <a className="mono big" href={status ? `${ex}/address/${status.account}` : undefined} target="_blank" rel="noreferrer">
            {status?.account ?? "Loading…"}
          </a>
          <div className="meta">No ECDSA owner. Every operation is authorized by a one-time LMS signature (RFC 8554, SHA-256).</div>
        </div>
        <div className="card">
          <div className="label">Balance</div>
          <div className="value">{status ? qms(status.balance) : "—"} <span className="unit">QMS</span></div>
          <div className="meta">Gas deposit {status ? qms(status.deposit) : "—"} QMS</div>
        </div>
        <div className="card">
          <div className="label">One-time signatures used</div>
          <div className="value">{used} <span className="unit">/ {cap}</span></div>
          <div className="bar"><div style={{ width: `${Math.max(0.5, (100 * used) / cap)}%` }} /></div>
          <div className="meta">Key epoch {status?.keyEpoch ?? 0} · LMS-H10 / W4 {status && !status.keyMatchesChain ? "· key mismatch" : ""}</div>
        </div>
      </section>

      <section className="grid two">
        <form className="card" onSubmit={send}>
          <div className="label">New operation</div>
          <div className="tabs">
            <button type="button" className={mode === "transfer" ? "on" : ""} onClick={() => setMode("transfer")}>Transfer QMS</button>
            <button type="button" className={mode === "noop" ? "on" : ""} onClick={() => setMode("noop")}>No-op call</button>
          </div>
          {mode === "transfer" ? (
            <>
              <label>Recipient<input className="mono" placeholder="0x…" value={to} onChange={(e) => setTo(e.target.value.trim())} required pattern="^0x[0-9a-fA-F]{40}$" /></label>
              <label>Amount (QMS, max 0.01)<input value={amount} onChange={(e) => setAmount(e.target.value.trim())} required inputMode="decimal" /></label>
            </>
          ) : (
            <p className="meta">Calls the account itself with no value. Useful to see the cost of authorization alone.</p>
          )}
          <button className="primary" disabled={phase.kind === "sending" || !status?.bundlerOnline}>
            {phase.kind === "sending" ? "Signing and waiting for inclusion…" : "Sign with LMS and send"}
          </button>
          {phase.kind === "done" && (
            <div className="result ok" data-testid="result">
              Included in block {phase.op.block}. Leaf {phase.op.leaf}, {fmt(phase.op.userOpActualGasUsed)} gas.{" "}
              <a href={`${ex}/tx/${phase.op.tx}`} target="_blank" rel="noreferrer">View transaction</a>
            </div>
          )}
          {phase.kind === "error" && <div className="result err">{phase.message}</div>}
        </form>
        <div className="card">
          <div className="label">How a send works</div>
          <ol className="steps">
            <li>The signer reserves the next unused leaf and saves it to disk first.</li>
            <li>The leaf index becomes the operation's nonce key, so it can only ever be used once on chain.</li>
            <li>The operation hash is signed with LMS on this machine. The key never reaches the browser.</li>
            <li>The bundler simulates it and submits it to EntryPoint v0.7.</li>
          </ol>
        </div>
      </section>

      {bench && (
        <section className="card" data-testid="benchmark">
          <div className="label">Gas benchmark · signature verification</div>
          <p className="meta">Mean execution gas per signature (randomizer grinding 256). The dashed line is the 500,000 ERC-7562
            verification cap; the bundler gives each operation {fmt(bench.verificationGasLimit)}.</p>
          <div className="bench">
            {bench.rows.map((r) => (
              <div className="brow" key={r.label}>
                <span>{r.label}</span>
                <div className="btrack">
                  <div className={`bfill ${r.kind}`} style={{ width: `${Math.min(100, (r.gas / bench.cap) * 100)}%` }} />
                  <i className="cap" />
                </div>
                <span className="mono r">{fmt(r.gas)}</span>
              </div>
            ))}
          </div>
          <p className="meta">Local: Foundry, {bench.samples.local} signatures. QMS: live <span className="mono">eth_call</span> on QMS Testnet 2, {bench.samples.qms} signatures.
            {bench.live && <> Live operations on this account cost {fmt(bench.live.mean)} gas per transaction on average ({fmt(bench.live.min)}–{fmt(bench.live.max)}, {bench.live.ops} ops, signature calldata included).</>}</p>
        </section>
      )}

      <section className="card">
        <div className="label">Activity</div>
        <table>
          <thead><tr><th>Operation</th><th>Leaf</th><th>Route</th><th className="r">Gas used</th><th>Transaction</th></tr></thead>
          <tbody>
            {history.map((o) => (
              <tr key={o.userOpHash}>
                <td>{o.label.replace(/^\d+\s/, "")}</td>
                <td className="mono">{o.leaf}</td>
                <td><span className={`tag ${o.via === "bundler" ? "b" : ""}`}>{o.via === "bundler" ? "Bundler" : "Direct"}</span></td>
                <td className="r mono">{fmt(o.userOpActualGasUsed)}</td>
                <td><a className="mono" href={`${ex}/tx/${o.tx}`} target="_blank" rel="noreferrer">{short(o.tx)}</a></td>
              </tr>
            ))}
            {history.length === 0 && <tr><td colSpan={5} className="meta">No operations yet.</td></tr>}
          </tbody>
        </table>
      </section>

      <footer>Testnet only. Test QMS has no value. Each send must be confirmed here; this demo session stops after 0.05 QMS of transfers in total.</footer>
    </div>
  );
}
