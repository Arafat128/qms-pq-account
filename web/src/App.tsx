import { useEffect, useMemo, useRef, useState } from "react";
import { DecryptedText } from "./components/DecryptedText";
import { TypeLines } from "./components/TypeLines";
import {
  BUNDLER, CONTRACTS, EIP6963_SNIPPET, EXPLORER, FAQS, GITHUB, ISSUES, LICENSE, RELEASE, RELEASE_ZIP, STAGES, TELEGRAM, TELEGRAM_CHAT,
} from "./content";
import { formatCount, useLiveStats, usePrefersReducedMotion } from "./hooks";
import { mountPipeline } from "./viz/pipeline";

type Route = "/" | "/docs" | "/roadmap" | "/faq" | "/how-it-works";

const NAV: { href: Route; label: string }[] = [
  { href: "/", label: "Overview" },
  { href: "/how-it-works", label: "How It Works" },
  { href: "/docs", label: "Docs" },
  { href: "/roadmap", label: "Roadmap" },
  { href: "/faq", label: "FAQ" },
];

function currentRoute(): Route {
  const hash = window.location.hash.replace("#", "");
  if (hash === "docs") return "/docs";
  if (hash === "roadmap") return "/roadmap";
  if (hash === "faq") return "/faq";
  if (hash === "how-it-works") return "/how-it-works";
  if (hash === "architecture") return "/";
  const path = window.location.pathname.replace(/\/$/, "") || "/";
  if (path === "/docs" || path === "/roadmap" || path === "/faq" || path === "/how-it-works") return path;
  return "/";
}

export function App() {
  const [route, setRoute] = useState<Route>(() => currentRoute());
  const [menuOpen, setMenuOpen] = useState(false);
  const stats = useLiveStats();

  useEffect(() => {
    const sync = () => {
      const next = currentRoute();
      const hash = window.location.hash.replace("#", "");
      if (window.location.hash && hash !== "architecture") window.history.replaceState({}, "", next);
      setRoute(next);
      setMenuOpen(false);
      if (hash === "architecture") {
        window.requestAnimationFrame(() => document.getElementById("architecture")?.scrollIntoView());
        return;
      }
      window.scrollTo(0, 0);
    };
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    sync();
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
  }, []);

  const go = (href: string) => {
    window.history.pushState({}, "", href);
    setRoute(currentRoute());
    setMenuOpen(false);
    if (href.includes("architecture")) {
      window.requestAnimationFrame(() => document.getElementById("architecture")?.scrollIntoView());
      return;
    }
    window.scrollTo(0, 0);
  };

  return (
    <div className="shell">
      <div className="frame">
        <div className="gridbg" aria-hidden="true" />
        <header className="nav">
          <a className="brand" href="/" onClick={(e) => { e.preventDefault(); go("/"); }}>
            <img src="/logo-white.png" alt="PQ Wallet" width="38" height="32" />
            <span>PQ Wallet</span>
          </a>
          <nav className="links" aria-label="Primary">
            {NAV.map((item) => (
              <a key={item.href} href={item.href} className={route === item.href ? "on" : ""} onClick={(e) => { e.preventDefault(); go(item.href); }}>
                {item.label}
              </a>
            ))}
          </nav>
          <div className="navr">
            <a href={GITHUB} target="_blank" rel="noopener">GitHub ↗</a>
            <a className="dl" href={RELEASE} target="_blank" rel="noopener">Download v1.2.1 ↓</a>
          </div>
          <button className="menu-toggle" type="button" aria-expanded={menuOpen} aria-label="Toggle navigation menu" onClick={() => setMenuOpen((v) => !v)}>
            {menuOpen ? "Close" : "Menu"}
          </button>
        </header>
        {menuOpen && (
          <div className="mobile-menu">
            {NAV.map((item) => (
              <a key={item.href} href={item.href} onClick={(e) => { e.preventDefault(); go(item.href); }}>{item.label}</a>
            ))}
            <a href={GITHUB} target="_blank" rel="noopener">GitHub ↗</a>
            <a href={RELEASE} target="_blank" rel="noopener">Download Extension v1.2.1 ↓</a>
          </div>
        )}

        {route === "/" && <Home stats={stats} go={go} />}
        {route === "/how-it-works" && <HowItWorks />}
        {route === "/docs" && <Docs key={typeof window !== "undefined" ? window.location.search : ""} />}
        {route === "/roadmap" && <Roadmap />}
        {route === "/faq" && <Faq />}
        <Footer stats={stats} go={go} />
      </div>
    </div>
  );
}

function Home({ stats, go }: { stats: ReturnType<typeof useLiveStats>; go: (href: string) => void }) {
  return (
    <>
      <section className="hero">
        <div className="hl">
          <div className="status">
            <span className="chip"><i />QMS Testnet 2 · {stats.live === false ? "Last update" : "Live"}{stats.blockNumber ? ` · Block #${formatCount(stats.blockNumber)}` : ""}</span>
            <span className="chip">ERC-4337 v0.7</span>
            <span className="chip">LMS Post-Quantum</span>
            <span className="chip">v1.3.0</span>
          </div>
          <h1>
            <DecryptedText text="ZERO" /><br />
            <span className="o"><DecryptedText text="ECDSA" /></span><br />
            <span className="lm"><DecryptedText text="OWNER KEYS." /></span>
          </h1>
          <p className="lead">Post-quantum LMS ERC-4337 smart accounts and a browser extension wallet, built natively for QMS Testnet 2.</p>
          <div className="cta">
            <a href={RELEASE} target="_blank" rel="noopener">Download Extension v1.2.1 ↓</a>
            <a href="/how-it-works" onClick={(e) => { e.preventDefault(); go("/how-it-works"); }}>Explore 3D Pipeline →</a>
            <a href="/docs" onClick={(e) => { e.preventDefault(); go("/docs"); }}>Read Docs →</a>
          </div>
          <p className="audit-note">Testnet software, not externally audited.</p>
          <p className="audit-note">Update to v1.2.1 before rotating keys.</p>
        </div>
        <div className="hr">
          <div className="term">
            <div className="bar"><span>userop.verify · pqaccountv2.2</span><span>{stats.live === false ? "last update" : "live readout"}</span></div>
            <TypeLines lines={[
              { n: "01", k: "scheme", v: "LMS_SHA256_M32_H10" },
              { n: "02", k: "lmots", v: "LMOTS_SHA256_N32_W4" },
              { n: "03", k: "leaf", v: "reserved", note: "// crash-safe, one-time", accent: true },
              { n: "04", k: "hash", v: "keccak256(UserOperation)" },
              { n: "05", k: "path", v: "leaf → root", note: "// local Merkle path" },
              { n: "06", k: "route", v: "bundler → EntryPoint v0.7" },
              { n: "07", k: "verify", v: "LMSVerifier", accent: true },
              { n: "08", k: "ecdsa", v: "none" },
            ]} />
          </div>
          <div className="bignum">
            <div><div className="n">{formatCount(stats.pqAccounts)}</div><div className="l">PQ Wallet accounts</div></div>
            <div><div className="n">{formatCount(stats.pqUserOps)}</div><div className="l">PQ UserOperations</div></div>
            <div><div className="n">{stats.blockNumber ? `#${formatCount(stats.blockNumber)}` : "—"}</div><div className="l">QMS Testnet 2 block</div></div>
            <div><div className="n">{stats.bundlerOnline === undefined ? "—" : stats.bundlerOnline ? "ON" : "OFF"}</div><div className="l">Public bundler</div></div>
          </div>
        </div>
      </section>
      <Ticker />
      <Features />
      <WalletFeatures go={go} />
      <Architecture />
    </>
  );
}

function Ticker() {
  const items = ["Smart Account · ERC-4337", "QWAP Token Swaps", "Browser Extension · EIP-6963", "WalletConnect v2", "Live Bundler", "Argon2id + AES-256-GCM", "MIT License"];
  const loop = [...items, ...items];
  return (
    <div className="ticker" aria-hidden="true">
      <div className="ticker-track">
        {loop.map((item, i) => (
          <span key={`${item}-${i}`}>{item}<i>/</i></span>
        ))}
      </div>
    </div>
  );
}

function Features() {
  return (
    <section className="features">
      <article>
        <h3>Smart Account (ERC-4337)</h3>
        <p>Post-quantum smart contract accounts on QMS Testnet 2, deployed counterfactually through the PQAccountV2.2 factory with the canonical EntryPoint v0.7.</p>
        <span>Chain ID 19480</span>
      </article>
      <article>
        <h3>Browser Extension (EIP-6963)</h3>
        <p>Manifest V3 wallet for Chrome and Edge that announces itself to dApps through EIP-6963 and connects over an injected EIP-1193 provider or WalletConnect v2.</p>
        <a href={RELEASE} target="_blank" rel="noopener">Release v1.2.1 ↗</a>
      </article>
      <article>
        <h3>Live Bundler</h3>
        <p>A dedicated public ERC-4337 UserOperation bundler behind a hardened JSON-RPC proxy with strict method allowlisting and rate limiting.</p>
        <a href={BUNDLER} target="_blank" rel="noopener">qms-pq-bundler.onrender.com ↗</a>
      </article>
      <article>
        <h3>Post-Quantum Security</h3>
        <p>Stateful LMS hash-based signatures (RFC 8554 / NIST SP 800-208) verified on-chain instead of quantum-vulnerable ECDSA, with zero ECDSA owner keys.</p>
        <span>LMS_SHA256_M32_H10</span>
      </article>
    </section>
  );
}

function WalletFeatures({ go }: { go: (href: string) => void }) {
  return (
    <section className="wallet-features" id="wallet-features">
      <div className="sechead">
        <div className="idx">PQ Wallet v1.3.0</div>
        <h2>Swap and manage<br />your tokens</h2>
        <div className="side">QMS Testnet 2</div>
      </div>
      <div className="sec-grid">
        <article>
          <h3>Swap on QWAP</h3>
          <p>Click Swap on Home to exchange WQMS, USDC, USDT, WETH and WBTC. PQ Wallet compares the direct route with the route through WQMS and chooses the higher output. Native QMS must be wrapped to WQMS before you can swap it.</p>
        </article>
        <article>
          <h3>Review Before Signing</h3>
          <p>Default slippage is 0.5%, with 0.1% and 1% also available. The review shows the exact estimate and the minimum you will receive. If approval is needed, the wallet approves exactly the amount being swapped, then sends the swap.</p>
        </article>
        <article>
          <h3>Reliable Balances</h3>
          <p>Your last cached balance appears instantly while the wallet updates it. Temporary failures are retried automatically. If there is no cached balance, you see a loading indicator, or an error with Retry if loading fails.</p>
        </article>
        <article>
          <h3>Readable Amounts and Full-Tab View</h3>
          <p>Home shows balances with up to six decimal places; hover to see the full value. Send, Max and swap screens use exact amounts. Click Open in tab in the popup header to use the wallet in a separate browser tab.</p>
        </article>
      </div>
      <p className="wallet-features-link"><a href="/docs" onClick={(e) => { e.preventDefault(); go("/docs"); }}>Installation and usage guide →</a> <a href={RELEASE} target="_blank" rel="noopener">What changed in v1.2.1 ↗</a></p>
    </section>
  );
}

function Architecture() {
  const section = useRef<HTMLElement>(null);
  const reduce = usePrefersReducedMotion();
  const [progress, setProgress] = useState(reduce ? 1 : 0.25);

  useEffect(() => {
    if (reduce) {
      setProgress(1);
      return;
    }
    const onScroll = () => {
      const el = section.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const view = window.innerHeight;
      const raw = (view - rect.top) / (rect.height + view * 0.2);
      setProgress(Math.max(0.08, Math.min(1, raw)));
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [reduce]);

  const hot = Math.min(3, Math.floor(progress * 4));

  return (
    <section className="arch" id="architecture" ref={section}>
      <div className="sechead">
        <div className="idx">02 / Architecture<br />&amp; Benchmarks</div>
        <h2>Engineered for<br />quantum resilience</h2>
        <div className="side">4 stages · browser → chain</div>
      </div>
      <div className="pipe">
        <div className="rail"><b style={{ width: `${progress * 100}%` }} /></div>
        {[
          ["STAGE 01", "LMS Sign", "The extension reserves the next unused one-time LMS leaf, computes the EntryPoint UserOperation hash with keccak-256, and signs that hash with LMS, which uses SHA-256. The leaf-to-root Merkle path is built locally.", "Crash-safe 1-time leaf"],
          ["STAGE 02", "Bundle UserOp", "The signed UserOperation goes to the dedicated public ERC-4337 bundler, behind a hardened JSON-RPC proxy with strict method allowlisting and rate limiting.", "Public bundler"],
          ["STAGE 03", "EntryPoint v0.7", "The bundler submits the UserOperation to the canonical ERC-4337 EntryPoint v0.7 deployed on QMS Testnet 2.", "Chain ID 19480"],
          ["STAGE 04", "On-Chain Verify", "PQAccountV2.2 verifies the LMS signature on-chain with its LMSVerifier library, with no ECDSA owner keys and no centralized co-signer.", "RFC 8554 / NIST SP 800-208"],
        ].map((node, i) => (
          <div className={`node${i <= hot ? " hot" : ""}`} key={node[0]}>
            <div className="top"><span className="no">{node[0]}</span><span className="sq" /></div>
            <h3>{node[1]}</h3>
            <p>{node[2]}</p>
            <div className="foot">{node[3]}</div>
          </div>
        ))}
      </div>
      <div className="mods">
        <div className="mod"><div className="t">Guardrail</div><h4>Crash-Safe Leaf Reservation</h4><p>Each one-time LMS leaf index is atomically reserved before signing so a browser crash can never trigger state reuse.</p></div>
        <div className="mod"><div className="t">Guardrail</div><h4>Foreign-Signer Detection</h4><p>Reconciles local leaf counters against on-chain account state before dispatching new UserOperations.</p></div>
        <div className="mod"><div className="t">Guardrail</div><h4>Delayed Key Rotation</h4><p>Time-locked owner root replacement protects accounts against unauthorized key takeover.</p></div>
        <div className="mod"><div className="t">Guardrail</div><h4>Daily Spending Limit</h4><p>Enforceable on-chain native value caps per 24-hour window directly inside PQAccountV2.2.</p></div>
      </div>
      <div className="specs">
        <div className="sechead compact">
          <div className="idx">Specs</div>
          <h2>Cryptographic specs</h2>
          <div className="side">LMS · SHA-256</div>
        </div>
        <div className="stat-row">
          <div><b>145,447</b><span>validateUserOp gas</span></div>
          <div><b>1,024</b><span>One-time leaves / key</span></div>
          <div><b>0</b><span>ECDSA owner keys</span></div>
        </div>
        <ul>
          <li><b>Signature Scheme</b> LMS_SHA256_M32_H10 + LMOTS_SHA256_N32_W4 (RFC 8554 / NIST SP 800-208).</li>
          <li><b>Validation gas</b> On-chain validation measured at 145,447 gas on average, under the 500,000 verification gas ceiling. The public bundler cannot run ERC-7562 tracing.</li>
          <li><b>Local Vault Encryption</b> Argon2id key derivation + AES-256-GCM encrypted browser storage with 12-word recovery phrase.</li>
        </ul>
      </div>
    </section>
  );
}

function HowItWorks() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<ReturnType<typeof mountPipeline> | null>(null);
  const reduce = usePrefersReducedMotion();
  const [stage, setStage] = useState(0);
  const [cycle, setCycle] = useState(true);
  const info = STAGES[stage];

  useEffect(() => {
    if (!canvasRef.current || !stageRef.current) return;
    const mounted = mountPipeline({
      canvas: canvasRef.current,
      stageEl: stageRef.current,
      reduce,
      onStage: setStage,
    });
    apiRef.current = mounted;
    return () => mounted();
  }, [reduce]);

  return (
    <section className="page-block">
      <div className="sechead">
        <div className="idx">How It Works</div>
        <h2>How post-quantum<br />ERC-4337 works</h2>
        <div className="side">Orbit the 3D pipeline</div>
      </div>
      <p className="page-lead">Orbit the 3D pipeline or select a stage to inspect how an LMS-signed UserOperation travels from your browser to on-chain finality on QMS Testnet 2.</p>
      <div className="viz-toolbar">
        {STAGES.map((s, i) => (
          <button key={s.pill} type="button" className={stage === i ? "on" : ""} onClick={() => { setCycle(false); apiRef.current?.setStage(i); }}>
            {i + 1}. {["LMS Sign", "Bundle UserOp", "EntryPoint v0.7", "On-Chain Verify"][i]}
          </button>
        ))}
        <button type="button" className={cycle ? "on" : ""} onClick={() => { const next = !cycle; setCycle(next); apiRef.current?.setAutoCycle(next); }}>
          Auto-Cycle
        </button>
      </div>
      <div className="viz-stage" ref={stageRef}>
        <canvas ref={canvasRef} aria-label="Interactive 3D visualization of the PQ Wallet ERC-4337 post-quantum transaction flow" />
        <div className="viz-badge">{info.pill}</div>
        <div className="viz-hint">Drag to orbit 3D</div>
      </div>
      <div className="telemetry">
        <div>
          <div className="kicker">{info.kicker}</div>
          <h3>{info.title}</h3>
          <p>{info.desc}</p>
        </div>
        <div><span>{info.l1}</span><b>{info.v1}</b></div>
        <div><span>{info.l2}</span><b>{info.v2}</b></div>
        <div><span>{info.l3}</span><b>{info.v3}</b></div>
      </div>
    </section>
  );
}

function Docs() {
  const initial = new URLSearchParams(window.location.search).get("tab");
  const [tab, setTab] = useState(initial === "security" || initial === "dapp" || initial === "contracts" ? initial : "quickstart");
  const copy = async (text: string, btn: HTMLButtonElement) => {
    try { await navigator.clipboard.writeText(text); } catch { /* ignore */ }
    const orig = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = orig; }, 1200);
  };
  return (
    <section className="page-block">
      <div className="sechead">
        <div className="idx">Docs</div>
        <h2>Install &amp;<br />user docs</h2>
        <div className="side">Install · integrate · verify</div>
      </div>
      <p className="page-lead">Everything needed to install PQ Wallet, integrate dApps via EIP-6963, and verify QMS Testnet 2 contracts. Update to v1.2.1 before rotating keys.</p>
      <div className="tabs" role="tablist" aria-label="Documentation sections">
        {[["quickstart", "Quickstart"], ["dapp", "dApp Integration"], ["contracts", "Contracts & RPC"], ["security", "Security Model"]].map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => {
            setTab(id);
            const next = id === "quickstart" ? "/docs" : `/docs?tab=${id}`;
            window.history.replaceState({}, "", next);
          }}>{label}</button>
        ))}
      </div>
      {tab === "quickstart" && (
        <div className="doc-steps">
          <article><span>01</span><h3>Install Extension v1.2.1</h3><p>Download <a href={RELEASE_ZIP} target="_blank" rel="noopener"><code>pq-wallet-extension-v1.2.1.zip</code></a> from <a href={RELEASE} target="_blank" rel="noopener">GitHub Releases</a> and extract it. Open <code>chrome://extensions</code> or <code>edge://extensions</code>, enable Developer Mode, click Load unpacked, and select the extracted folder containing <code>manifest.json</code>.</p></article>
          <article><span>02</span><h3>Initialize LMS Vault</h3><p>Create a wallet or restore an existing one. Your post-quantum LMS keys are secured locally with Argon2id + AES-256-GCM. Save your 12-word recovery phrase and encrypted backup. PQ Wallet uses QMS Testnet 2 (Chain ID 19480).</p></article>
          <article><span>03</span><h3>Deploy Smart Account</h3><p>Fund your deterministic counterfactual address with QMS Testnet 2 gas. Your first UserOperation automatically deploys PQAccountV2.4 via the live factory and verifies your LMS signature on-chain. Existing v2.2 accounts keep working, and the guided move to v2.4 is available in the wallet.</p></article>
        </div>
      )}
      {tab === "quickstart" && (
        <div className="wallet-docs">
          <div className="sechead">
            <div className="idx">Usage guide</div>
            <h2>Using v1.2.1</h2>
          </div>
          <div className="sec-grid">
            <article>
              <h3>Swap Tokens</h3>
              <p>Click Swap on Home. Choose two of WQMS, USDC, USDT, WETH and WBTC, enter an amount, and review the live quote. The wallet compares the direct QWAP route and the route through WQMS and uses the one with the higher output.</p>
              <p>Native QMS must be wrapped to WQMS before swapping. Custom tokens cannot be swapped here, and a swap needs available liquidity.</p>
            </article>
            <article>
              <h3>Slippage and Approval</h3>
              <p>Slippage defaults to 0.5%; 0.1% and 1% are also available. It determines the minimum received shown on the review screen. The swap fails if it would return less.</p>
              <p>If needed, the first transaction approves the exact swap amount and the second performs the swap. Each transaction uses a one-time LMS key. An existing sufficient allowance lets the wallet skip the approval.</p>
            </article>
            <article>
              <h3>Balances</h3>
              <p>Cached balances appear instantly and are marked Updating… while the wallet checks the network. Without a cached balance, the wallet shows a loading indicator. It retries temporary errors and provides Retry if loading fails. Locking clears the balance cache.</p>
              <p>Home shows up to six decimal places, with the full value on hover. Send, Max and swap screens use exact amounts.</p>
            </article>
            <article>
              <h3>Open in Tab and Updates</h3>
              <p>Click Open in tab in the popup header to open the wallet in a separate browser tab. The installed version appears at the bottom of Settings.</p>
              <p>To update, back up your wallet, replace the files in your existing extension folder with the extracted <a href={RELEASE_ZIP} target="_blank" rel="noopener">pq-wallet-extension-v1.2.1.zip</a>, and click Reload on the browser's Extensions page. Keep the extension installed so its local browser data is preserved.</p>
            </article>
          </div>
          <div className="sechead">
            <div className="idx">Release fixes</div>
            <h2>Swap and balance fixes</h2>
          </div>
          <ul className="wallet-fixes">
            <li>The wallet refuses a swap if the minimum received would be zero.</li>
            <li>The wallet shows when an approval is still waiting for confirmation. If the approval succeeds but the swap fails, it says so and warns that the router approval may remain.</li>
            <li>Swap estimates, minimum received, confirmation screens and new swap entries in Activity show exact amounts.</li>
            <li>Switching accounts clears the previous account&apos;s swap balances, shows any error loading the new balances, and offers Retry.</li>
            <li>Swap review errors describe the cause, such as a network failure, timeout or rate limit.</li>
            <li>Locking the wallet clears cached balances, including balances from requests that finish after locking.</li>
            <li>An older balance request cannot overwrite a newer balance after a transaction, and an open wallet keeps the latest known balance if a refresh fails.</li>
          </ul>
        </div>
      )}
      {tab === "dapp" && (
        <div className="code-wrap">
          <p>PQ Wallet announces an EIP-1193 provider via EIP-6963 (automatically supported by wagmi, RainbowKit, Web3Modal, and custom dApps) and also supports WalletConnect v2 sessions.</p>
          <div className="code-head"><span>EIP-6963 Discovery · JavaScript / TypeScript</span><button type="button" onClick={(e) => copy(EIP6963_SNIPPET, e.currentTarget)}>Copy</button></div>
          <pre>{EIP6963_SNIPPET}</pre>
        </div>
      )}
      {tab === "contracts" && (
        <>
        <p className="page-lead">PQAccount v2.2 and v2.4 are live. New accounts use the v2.4 factory, and the guided move from v2.2 to v2.4 is available. Existing v2.2 accounts keep their addresses and history, and they keep working.</p>
        <ul className="contract-list">
          {CONTRACTS.map((c) => (
            <li key={c.name}>
              <div><b>{c.name}</b><span>{c.sub}</span></div>
              <div>
                <a href={c.href} target="_blank" rel="noopener">{c.value} ↗</a>
                <button type="button" onClick={(e) => copy(c.value, e.currentTarget)}>Copy</button>
              </div>
            </li>
          ))}
        </ul>
        </>
      )}
      {tab === "security" && (
        <div className="sec-grid">
          <article><h3>Testnet software</h3><p>Testnet software, not externally audited. Use it only on QMS Testnet 2.</p></article>
          <article><h3>Hash-Based Stateful LMS</h3><p>Built on RFC 8554 and NIST SP 800-208 using SHA-256 (LMS_SHA256_M32_H10). Security relies strictly on cryptographic hash pre-image resistance rather than elliptic curves vulnerable to Shor's algorithm.</p></article>
          <article><h3>One-Time Leaf Protection</h3><p>Every signature consumes a unique one-time leaf index (0–1,023). The extension reserves the leaf atomically before signing and cross-checks on-chain state to prevent accidental leaf reuse.</p></article>
          <article><h3>On-Chain ERC-4337 Verification</h3><p>All UserOperations pass through canonical EntryPoint v0.7 and are validated by PQAccountV2.2 or PQAccountV2.4, which check the LMS signature with the LMSVerifier library. No centralized co-signer is used.</p></article>
          <article><h3>Swaps and Cached Balances</h3><p>Swap approvals are limited to the exact amount of the swap. The wallet refuses swaps whose minimum received is zero. If an approval succeeds and the swap fails, the wallet warns that the approval may remain. Cached balances are kept only for the browser session and cleared when the wallet locks.</p></article>
          <article><h3>Non-Custodial Local Signing</h3><p>Private seeds and Merkle state never leave your device. Vault material is encrypted at rest using Argon2id and AES-256-GCM, reinforced by delayed key rotation and on-chain daily spending limits.</p></article>
        </div>
      )}
    </section>
  );
}

function Roadmap() {
  return (
    <section className="page-block">
      <div className="sechead">
        <div className="idx">Roadmap</div>
        <h2>Path to<br />QMS Mainnet</h2>
        <div className="side">Testnet → mainnet</div>
      </div>
      <p className="page-lead">Clear, milestone-driven execution from live post-quantum testnet infrastructure to mainnet readiness.</p>
      <div className="road-grid">
        <article>
          <div className="road-top"><span>Phase 01</span><b>Live</b></div>
          <h3>Testnet Foundation</h3>
          <ul>
            <li>PQAccountV2.2 verified on QMS Testnet 2</li>
            <li>Dedicated public ERC-4337 v0.7 Bundler live</li>
            <li>Chrome &amp; Edge Extension v1.2.1 with EIP-6963 &amp; WalletConnect v2</li>
            <li>In-wallet QWAP swaps, cached balances and Open in tab</li>
            <li>Argon2id + AES-256-GCM vault &amp; on-chain daily spending limits</li>
          </ul>
        </article>
        <article>
          <div className="road-top"><span>Phase 02</span><b>90-Day Sprint</b></div>
          <h3>UX &amp; Ecosystem</h3>
          <ul>
            <li>Encrypted LMS key-backup &amp; automatic on-chain state-sync recovery</li>
            <li>Sponsored-gas ERC-4337 Paymaster for frictionless onboarding</li>
            <li>QMS ecosystem dApp onboarding &amp; integration starter kits</li>
            <li>Guided multi-tree key rotation UX before leaf exhaustion</li>
          </ul>
        </article>
        <article>
          <div className="road-top"><span>Phase 03</span><b>Mainnet Prep</b></div>
          <h3>Hardening &amp; Scale</h3>
          <ul>
            <li>External smart contract &amp; cryptographic security audit</li>
            <li>Further LMS on-chain verification gas optimizations</li>
            <li>Hardware &amp; multi-device backup verification workflows</li>
            <li>PQ Wallet Mobile App (iOS &amp; Android) with native LMS signing &amp; WalletConnect</li>
            <li>QMS Mainnet production deployment &amp; monitoring</li>
          </ul>
        </article>
      </div>
    </section>
  );
}

function Faq() {
  const [open, setOpen] = useState(0);
  return (
    <section className="page-block">
      <div className="sechead">
        <div className="idx">FAQ</div>
        <h2>Frequently asked<br />questions</h2>
        <div className="side">Keys · recovery · dApps</div>
      </div>
      <p className="page-lead">Key answers on post-quantum cryptography, stateful key recovery, and connecting dApps on QMS.</p>
      <div className="faq-list">
        {FAQS.map((item, i) => (
          <div className={`faq-item${open === i ? " open" : ""}`} key={item.q}>
            <button type="button" aria-expanded={open === i} onClick={() => setOpen(open === i ? -1 : i)}>
              <span>{item.q}</span><i>{open === i ? "–" : "+"}</i>
            </button>
            {open === i && (
              <p>
                {item.q.startsWith("Is PQ Wallet") ? (
                  <>Yes. All smart contracts, verifier code, and the browser extension are open source under the <a href={LICENSE} target="_blank" rel="noopener">MIT License</a>. Private keys are generated and encrypted locally in your browser using Argon2id + AES-256-GCM and are never transmitted to any server.</>
                ) : item.q.startsWith("How do I report") ? (
                  <>Follow announcements in the <a href={TELEGRAM} target="_blank" rel="noopener">PQ Wallet Telegram Channel</a>, ask questions in the <a href={TELEGRAM_CHAT} target="_blank" rel="noopener">Community Chat</a>, or file technical bug reports and feature requests on <a href={ISSUES} target="_blank" rel="noopener">GitHub Issues</a>.</>
                ) : item.a}
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function Footer({ stats, go }: { stats: ReturnType<typeof useLiveStats>; go: (href: string) => void }) {
  const live = useMemo(() => {
    const bundler = stats.bundlerOnline === undefined ? "—" : stats.bundlerOnline ? "ONLINE" : "OFFLINE";
    return `PQ WALLET ACCOUNTS ${formatCount(stats.pqAccounts)} · PQ USEROPERATIONS ${formatCount(stats.pqUserOps)} · BUNDLER ${bundler} · BLOCK ${stats.blockNumber ? `#${formatCount(stats.blockNumber)}` : "—"}`;
  }, [stats]);
  return (
    <footer className="site-footer">
      <div className="footer-top">
        <div>
          <a className="brand" href="/" onClick={(e) => { e.preventDefault(); go("/"); }}>
            <img src="/logo-white.png" alt="" width="38" height="32" />
            <span>PQ Wallet</span>
          </a>
          <p>The post-quantum smart account wallet built for QMS.</p>
        </div>
        <div>
          <h4>Protocol</h4>
          <a href="/" onClick={(e) => { e.preventDefault(); go("/"); }}>Overview</a>
          <a href="/how-it-works" onClick={(e) => { e.preventDefault(); go("/how-it-works"); }}>How It Works</a>
          <a href="/#architecture" onClick={(e) => { e.preventDefault(); go("/#architecture"); }}>Architecture</a>
          <a href="/docs?tab=security" onClick={(e) => { e.preventDefault(); go("/docs?tab=security"); }}>Security</a>
        </div>
        <div>
          <h4>Build</h4>
          <a href="/docs" onClick={(e) => { e.preventDefault(); go("/docs"); }}>Docs</a>
          <a href="/roadmap" onClick={(e) => { e.preventDefault(); go("/roadmap"); }}>Roadmap</a>
          <a href={GITHUB} target="_blank" rel="noopener">GitHub</a>
          <a href={RELEASE} target="_blank" rel="noopener">Extension v1.2.1</a>
        </div>
        <div>
          <h4>Community</h4>
          <a href={TELEGRAM} target="_blank" rel="noopener">Telegram Channel</a>
          <a href={TELEGRAM_CHAT} target="_blank" rel="noopener">Community Chat</a>
          <a href={EXPLORER} target="_blank" rel="noopener">Explorer</a>
        </div>
        <div>
          <h4>Legal</h4>
          <a href={LICENSE} target="_blank" rel="noopener">MIT License</a>
          <a href="/faq" onClick={(e) => { e.preventDefault(); go("/faq"); }}>FAQ</a>
          <a href={ISSUES} target="_blank" rel="noopener">Report an Issue</a>
        </div>
      </div>
      <div className="status-banner">
        <div>QMS TESTNET 2 · CHAIN ID 19480</div>
        <strong>{stats.live === false ? "LAST UPDATE" : "LIVE ON-CHAIN"} · ENTRYPOINT V0.7 · LMS POST-QUANTUM</strong>
        <p>{live}</p>
      </div>
      <div className="footer-bottom">© 2026 PQ WALLET · MIT LICENSE</div>
    </footer>
  );
}
