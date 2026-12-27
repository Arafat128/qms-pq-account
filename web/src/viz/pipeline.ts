import { STAGES } from "../content";

type StageListener = (index: number) => void;
export type PipelineHandle = (() => void) & {
  setStage: (idx: number) => void;
  setAutoCycle: (on: boolean) => void;
  setReduce: (next: boolean) => void;
};

export function mountPipeline(opts: {
  canvas: HTMLCanvasElement;
  stageEl: HTMLElement;
  reduce: boolean;
  onStage: StageListener;
}): PipelineHandle {
  const { canvas, stageEl, onStage } = opts;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    const noop = (() => {}) as PipelineHandle;
    noop.setStage = () => {};
    noop.setAutoCycle = () => {};
    noop.setReduce = () => {};
    return noop;
  }
  const gfx = ctx;

  let activeStage = 0;
  let autoCycle = true;
  let lastSwitch = performance.now();
  let yaw = -0.34;
  let pitch = 0.24;
  let targetYaw = -0.34;
  let targetPitch = 0.24;
  let dragging = false;
  let dragX = 0;
  let dragY = 0;
  let userOrbited = false;
  let W = 0;
  let H = 0;
  let t = 0;
  const t0 = performance.now();
  let raf = 0;
  let reduce = opts.reduce;

  const CENTERS: [number, number, number][] = [
    [-3.85, 0.15, 0.3],
    [-1.28, 0.25, -0.35],
    [1.28, 0.25, -0.35],
    [3.85, 0.15, 0.3],
  ];
  const LABELS = [
    ["01 · EXTENSION", "LMS Merkle Tree"],
    ["02 · BUNDLER", "UserOp Relay"],
    ["03 · ENTRYPOINT", "v0.7 Gateway"],
    ["04 · QMS CHAIN", "LMS Verifier"],
  ];
  const YAWS = [-0.34, -0.1, 0.14, 0.36];
  const PITCHES = [0.24, 0.2, 0.22, 0.25];

  function rotY(p: number[], a: number) {
    const c = Math.cos(a), s = Math.sin(a);
    return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
  }
  function rotX(p: number[], a: number) {
    const c = Math.cos(a), s = Math.sin(a);
    return [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
  }
  function project(p: number[]) {
    const r = rotX(rotY(p, yaw), pitch);
    const fov = Math.min(W, H) * 1.42;
    const camZ = W < 620 ? 15.4 : 9.8;
    const z = r[2] + camZ;
    const sc = fov / Math.max(1.5, z);
    return { x: W * 0.5 + r[0] * sc, y: H * 0.52 - r[1] * sc, z, sc };
  }

  type Item =
    | { kind: "line"; z: number; x1: number; y1: number; x2: number; y2: number; color: string; width: number; glow: number }
    | { kind: "dot"; z: number; x: number; y: number; r: number; fill: string; glowColor: string; glow: number };

  function addEdge(items: Item[], a: number[], b: number[], color: string, width: number, glow = 0) {
    const pa = project(a), pb = project(b);
    items.push({ kind: "line", z: (pa.z + pb.z) * 0.5, x1: pa.x, y1: pa.y, x2: pb.x, y2: pb.y, color, width, glow });
  }
  function addNode(items: Item[], p: number[], radius: number, fill: string, glowColor: string, glow: number) {
    const pp = project(p);
    items.push({ kind: "dot", z: pp.z, x: pp.x, y: pp.y, r: Math.max(1.6, radius * pp.sc * 0.011), fill, glowColor, glow });
  }

  function buildFloorGrid(items: Item[]) {
    const y = -1.55;
    for (let gx = -5.5; gx <= 5.5; gx += 1.1) addEdge(items, [gx, y, -2.6], [gx, y, 2.6], "rgba(200,245,66,0.10)", 1);
    for (let gz = -2.6; gz <= 2.6; gz += 1.04) addEdge(items, [-5.5, y, gz], [5.5, y, gz], "rgba(200,245,66,0.10)", 1);
  }

  function buildMerkleTree(items: Item[], cx: number, cy: number, cz: number, spin: number, isActive: boolean) {
    const root = [0, 0.92, 0];
    const l1 = [[-0.42, 0.28, 0], [0.42, 0.28, 0]];
    const l2 = [[-0.68, -0.3, 0.25], [-0.22, -0.3, -0.25], [0.22, -0.3, 0.25], [0.68, -0.3, -0.25]];
    const leaves: number[][] = [];
    for (let i = 0; i < 8; i++) {
      const ang = (i / 8) * Math.PI * 2;
      leaves.push([Math.cos(ang) * 0.82, -0.88, Math.sin(ang) * 0.62]);
    }
    const xf = (v: number[]) => {
      const r = rotY(v, spin);
      return [cx + r[0], cy + r[1], cz + r[2]];
    };
    const activeLeaf = Math.floor(t * 0.9) % 8;
    const activeL2 = Math.floor(activeLeaf / 2);
    const activeL1 = Math.floor(activeL2 / 2);
    const baseCol = isActive ? "rgba(242,243,240,0.48)" : "rgba(167,171,178,0.28)";
    const hiCol = isActive ? "#C8F542" : "rgba(200,245,66,0.75)";
    for (let i = 0; i < 8; i++) {
      const hi = i === activeLeaf;
      addEdge(items, xf(leaves[i]), xf(l2[Math.floor(i / 2)]), hi ? hiCol : baseCol, hi ? 2.2 : 1.1, hi ? 12 : 0);
      addNode(items, xf(leaves[i]), hi ? 5.2 : 3.0, hi ? "#C8F542" : "#A7ABB2", hi ? "#C8F542" : "#23262B", hi ? 14 : 4);
    }
    for (let j = 0; j < 4; j++) {
      const hi2 = j === activeL2;
      addEdge(items, xf(l2[j]), xf(l1[Math.floor(j / 2)]), hi2 ? hiCol : baseCol, hi2 ? 2.4 : 1.2, hi2 ? 12 : 0);
      addNode(items, xf(l2[j]), hi2 ? 5.4 : 3.4, hi2 ? "#C8F542" : "#F2F3F0", "#C8F542", hi2 ? 14 : 5);
    }
    for (let k = 0; k < 2; k++) {
      const hi3 = k === activeL1;
      addEdge(items, xf(l1[k]), xf(root), hi3 ? hiCol : baseCol, hi3 ? 2.6 : 1.3, hi3 ? 14 : 0);
      addNode(items, xf(l1[k]), hi3 ? 5.6 : 3.8, hi3 ? "#C8F542" : "#F2F3F0", "#C8F542", hi3 ? 14 : 6);
    }
    addNode(items, xf(root), isActive ? 7.2 : 5.2, "#ffffff", isActive ? "#C8F542" : "#A7ABB2", isActive ? 18 : 10);
  }

  function buildBundler(items: Item[], cx: number, cy: number, cz: number, spin: number, isActive: boolean) {
    const r = 0.78;
    const verts = [[0, r, 0], [0, -r, 0], [r, 0, 0], [-r, 0, 0], [0, 0, r], [0, 0, -r]];
    const edges = [[0, 2], [0, 3], [0, 4], [0, 5], [1, 2], [1, 3], [1, 4], [1, 5], [2, 4], [4, 3], [3, 5], [5, 2]];
    const xf = (v: number[], s: number) => {
      const p = rotX(rotY(v, s), s * 0.65);
      return [cx + p[0], cy + p[1], cz + p[2]];
    };
    const col = isActive ? "rgba(242,243,240,0.9)" : "rgba(167,171,178,0.4)";
    edges.forEach((e) => addEdge(items, xf(verts[e[0]], spin), xf(verts[e[1]], spin), col, isActive ? 2.0 : 1.2, isActive ? 12 : 0));
    verts.forEach((v) => addNode(items, xf(v, spin), isActive ? 4.4 : 2.8, isActive ? "#F2F3F0" : "#A7ABB2", "#C8F542", isActive ? 10 : 4));
    const c = 0.34;
    const cv = [[-c, -c, -c], [c, -c, -c], [c, c, -c], [-c, c, -c], [-c, -c, c], [c, -c, c], [c, c, c], [-c, c, c]];
    const ce = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
    const inCol = isActive ? "#C8F542" : "rgba(200,245,66,0.35)";
    ce.forEach((e) => addEdge(items, xf(cv[e[0]], -spin * 1.4), xf(cv[e[1]], -spin * 1.4), inCol, isActive ? 1.7 : 1.0, isActive ? 10 : 0));
  }

  function buildEntryPoint(items: Item[], cx: number, cy: number, cz: number, spin: number, isActive: boolean) {
    const R = 0.8, d = 0.3;
    const front: number[][] = [], back: number[][] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + spin * 0.45;
      front.push([Math.cos(a) * R, Math.sin(a) * R, d]);
      back.push([Math.cos(a) * R, Math.sin(a) * R, -d]);
    }
    const xf = (v: number[]) => {
      const p = rotY(v, Math.sin(spin * 0.7) * 0.45);
      return [cx + p[0], cy + p[1], cz + p[2]];
    };
    const col = isActive ? "rgba(242,243,240,0.92)" : "rgba(167,171,178,0.4)";
    for (let i = 0; i < 6; i++) {
      const n = (i + 1) % 6;
      addEdge(items, xf(front[i]), xf(front[n]), col, isActive ? 2.2 : 1.2, isActive ? 12 : 0);
      addEdge(items, xf(back[i]), xf(back[n]), col, isActive ? 1.6 : 1.0, isActive ? 8 : 0);
      addEdge(items, xf(front[i]), xf(back[i]), isActive ? "rgba(200,245,66,0.72)" : "rgba(200,245,66,0.28)", 1.2, isActive ? 8 : 0);
      addNode(items, xf(front[i]), isActive ? 4.2 : 2.6, isActive ? "#C8F542" : "#F2F3F0", "#C8F542", isActive ? 10 : 3);
    }
    const r2 = 0.44;
    for (let j = 0; j < 6; j++) {
      const a1 = (j / 6) * Math.PI * 2 - spin * 1.1;
      const a2 = ((j + 1) / 6) * Math.PI * 2 - spin * 1.1;
      addEdge(items, xf([Math.cos(a1) * r2, Math.sin(a1) * r2, 0]), xf([Math.cos(a2) * r2, Math.sin(a2) * r2, 0]), isActive ? "#C8F542" : "rgba(200,245,66,0.34)", isActive ? 2.0 : 1.0, isActive ? 12 : 0);
    }
  }

  function buildVerifier(items: Item[], cx: number, cy: number, cz: number, spin: number, isActive: boolean) {
    const top = [0, 0.96, 0], bot = [0, -0.96, 0];
    const ring: number[][] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + spin * 0.7;
      ring.push([Math.cos(a) * 0.72, 0, Math.sin(a) * 0.72]);
    }
    const xf = (v: number[]) => [cx + v[0], cy + v[1], cz + v[2]];
    const col = isActive ? "#C8F542" : "rgba(200,245,66,0.45)";
    for (let i = 0; i < 6; i++) {
      const n = (i + 1) % 6;
      addEdge(items, xf(top), xf(ring[i]), col, isActive ? 2.1 : 1.2, isActive ? 14 : 4);
      addEdge(items, xf(bot), xf(ring[i]), col, isActive ? 2.1 : 1.2, isActive ? 14 : 4);
      addEdge(items, xf(ring[i]), xf(ring[n]), isActive ? "#F2F3F0" : "rgba(167,171,178,0.4)", isActive ? 1.8 : 1.0, isActive ? 10 : 0);
      addNode(items, xf(ring[i]), isActive ? 4.4 : 2.8, isActive ? "#C8F542" : "#A7ABB2", "#C8F542", isActive ? 12 : 4);
    }
    addNode(items, xf(top), isActive ? 6.4 : 4.2, "#ffffff", "#C8F542", isActive ? 18 : 8);
    addNode(items, xf(bot), isActive ? 5.2 : 3.4, "#C8F542", "#C8F542", isActive ? 14 : 6);
    addNode(items, [cx, cy, cz], isActive ? 7.5 + Math.sin(t * 4) * 1.6 : 4.6, "#C8F542", "#C8F542", isActive ? 24 : 10);
  }

  function bezier3(a: number[], b: number[], lift: number, u: number) {
    const m = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5 + lift, (a[2] + b[2]) * 0.5];
    const mu = 1 - u;
    return [mu * mu * a[0] + 2 * mu * u * m[0] + u * u * b[0], mu * mu * a[1] + 2 * mu * u * m[1] + u * u * b[1], mu * mu * a[2] + 2 * mu * u * m[2] + u * u * b[2]];
  }

  function buildConnections(items: Item[]) {
    for (let s = 0; s < 3; s++) {
      const a = CENTERS[s], b = CENTERS[s + 1];
      const activeLink = activeStage === s || activeStage === s + 1;
      const linkCol = activeLink ? "rgba(200,245,66,0.68)" : "rgba(200,245,66,0.22)";
      for (let k = 0; k < 16; k++) addEdge(items, bezier3(a, b, 0.55, k / 16), bezier3(a, b, 0.55, (k + 1) / 16), linkCol, activeLink ? 2.0 : 1.1, activeLink ? 8 : 0);
      for (let p = 0; p < 2; p++) {
        const u = (t * 0.42 + s * 0.28 + p * 0.5) % 1;
        addNode(items, bezier3(a, b, 0.55, u), activeLink ? 5.6 : 3.6, "#F2F3F0", "#C8F542", activeLink ? 16 : 8);
      }
    }
    const fActive = activeStage === 3;
    for (let f = 0; f < 28; f++) {
      addEdge(items, bezier3(CENTERS[3], CENTERS[0], -1.15, f / 28), bezier3(CENTERS[3], CENTERS[0], -1.15, (f + 1) / 28), fActive ? "rgba(200,245,66,0.52)" : "rgba(200,245,66,0.16)", fActive ? 1.8 : 1.0, fActive ? 10 : 0);
    }
    addNode(items, bezier3(CENTERS[3], CENTERS[0], -1.15, (t * 0.32) % 1), fActive ? 6.8 : 4.4, "#C8F542", "#C8F542", fActive ? 20 : 10);
  }

  function drawLabels() {
    gfx.save();
    gfx.textAlign = "center";
    for (let i = 0; i < 4; i++) {
      if (W < 620 && i !== activeStage) continue;
      const c = CENTERS[i];
      const p = project([c[0], c[1] - 1.32, c[2]]);
      const isAct = i === activeStage;
      const w = W < 620 ? 118 : 122;
      const h = 38;
      const bx = Math.max(w / 2 + 8, Math.min(W - w / 2 - 8, p.x));
      const by = Math.max(46, Math.min(H - 28, p.y));
      gfx.fillStyle = isAct ? "rgba(14,16,19,0.94)" : "rgba(11,12,14,0.82)";
      gfx.strokeStyle = isAct ? "rgba(200,245,66,0.85)" : "rgba(35,38,43,0.95)";
      gfx.lineWidth = isAct ? 1.4 : 1;
      gfx.beginPath();
      gfx.rect(bx - w / 2, by - h / 2, w, h);
      gfx.fill();
      gfx.stroke();
      gfx.font = "600 9.5px 'JetBrains Mono', ui-monospace, monospace";
      gfx.fillStyle = isAct ? "#C8F542" : "#A7ABB2";
      gfx.fillText(LABELS[i][0], bx, by - 4);
      gfx.font = "500 11.5px 'Space Grotesk', sans-serif";
      gfx.fillStyle = isAct ? "#F2F3F0" : "#A7ABB2";
      gfx.fillText(LABELS[i][1], bx, by + 11);
    }
    gfx.restore();
  }

  function render() {
    gfx.clearRect(0, 0, W, H);
    const items: Item[] = [];
    buildFloorGrid(items);
    buildConnections(items);
    buildMerkleTree(items, CENTERS[0][0], CENTERS[0][1], CENTERS[0][2], t * 0.55, activeStage === 0);
    buildBundler(items, CENTERS[1][0], CENTERS[1][1], CENTERS[1][2], t * 0.65, activeStage === 1);
    buildEntryPoint(items, CENTERS[2][0], CENTERS[2][1], CENTERS[2][2], t * 0.72, activeStage === 2);
    buildVerifier(items, CENTERS[3][0], CENTERS[3][1], CENTERS[3][2], t * 0.62, activeStage === 3);
    items.sort((a, b) => b.z - a.z);
    for (const it of items) {
      if (it.kind === "line") {
        gfx.beginPath();
        gfx.moveTo(it.x1, it.y1);
        gfx.lineTo(it.x2, it.y2);
        gfx.strokeStyle = it.color;
        gfx.lineWidth = it.width;
        if (it.glow > 0) {
          gfx.shadowColor = it.color;
          gfx.shadowBlur = it.glow;
        }
        gfx.stroke();
        gfx.shadowBlur = 0;
      } else {
        gfx.beginPath();
        gfx.arc(it.x, it.y, it.r, 0, Math.PI * 2);
        gfx.fillStyle = it.fill;
        if (it.glow > 0) {
          gfx.shadowColor = it.glowColor;
          gfx.shadowBlur = it.glow;
        }
        gfx.fill();
        gfx.shadowBlur = 0;
      }
    }
    drawLabels();
  }

  function resize() {
    const rect = stageEl.getBoundingClientRect();
    W = Math.max(300, Math.floor(rect.width));
    H = Math.max(280, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    gfx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function setStage(idx: number, fromUser: boolean) {
    activeStage = idx;
    lastSwitch = performance.now();
    if (fromUser) userOrbited = false;
    if (!userOrbited) {
      targetYaw = YAWS[idx];
      targetPitch = PITCHES[idx];
    }
    onStage(idx);
    if (reduce) render();
  }

  function tick(now: number) {
    t = (now - t0) / 1000;
    if (autoCycle && !dragging && now - lastSwitch > 4500) setStage((activeStage + 1) % 4, false);
    const idleYaw = userOrbited ? targetYaw : targetYaw + Math.sin(t * 0.45) * 0.08;
    yaw += (idleYaw - yaw) * 0.06;
    pitch += (targetPitch - pitch) * 0.06;
    render();
    if (!reduce) raf = requestAnimationFrame(tick);
  }

  function start() {
    cancelAnimationFrame(raf);
    resize();
    if (reduce) {
      t = 2.4;
      yaw = targetYaw;
      pitch = targetPitch;
      render();
    } else raf = requestAnimationFrame(tick);
  }

  const onDown = (e: PointerEvent) => {
    dragging = true;
    userOrbited = true;
    dragX = e.clientX;
    dragY = e.clientY;
    stageEl.setPointerCapture?.(e.pointerId);
  };
  const onMove = (e: PointerEvent) => {
    if (!dragging) return;
    targetYaw += (e.clientX - dragX) * 0.0065;
    targetPitch = Math.max(-0.35, Math.min(0.85, targetPitch + (e.clientY - dragY) * 0.0055));
    dragX = e.clientX;
    dragY = e.clientY;
    if (reduce) {
      yaw = targetYaw;
      pitch = targetPitch;
      render();
    }
  };
  const endDrag = () => {
    dragging = false;
  };

  stageEl.addEventListener("pointerdown", onDown);
  stageEl.addEventListener("pointermove", onMove);
  stageEl.addEventListener("pointerup", endDrag);
  stageEl.addEventListener("pointercancel", endDrag);

  const api = {
    setStage: (idx: number) => {
      autoCycle = false;
      setStage(idx, true);
    },
    setAutoCycle: (on: boolean) => {
      autoCycle = on;
      lastSwitch = performance.now();
      if (on) userOrbited = false;
    },
    setReduce: (next: boolean) => {
      reduce = next;
      start();
    },
  };

  onStage(0);
  start();
  const onResize = () => {
    resize();
    render();
  };
  window.addEventListener("resize", onResize);

  return Object.assign(() => {
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", onResize);
    stageEl.removeEventListener("pointerdown", onDown);
    stageEl.removeEventListener("pointermove", onMove);
    stageEl.removeEventListener("pointerup", endDrag);
    stageEl.removeEventListener("pointercancel", endDrag);
  }, api);
}

export { STAGES };
