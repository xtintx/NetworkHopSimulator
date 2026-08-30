import React, { useState, useMemo, useRef, useEffect, useCallback } from "react";
import { Play, Pause, RotateCcw, Radio, CheckCircle2, AlertTriangle, Info } from "lucide-react";

// ---------------------------------------------------------------------------
// Design tokens -- instrument-panel / logic-analyzer palette.
// Custom colors are applied via inline style (no Tailwind JIT/arbitrary
// values available here); Tailwind classes are used only for layout.
// ---------------------------------------------------------------------------
const C = {
  bg: "#0A0D12",
  panel: "#12161D",
  panelBorder: "#1E2530",
  lane: "#0E1218",
  laneAlt: "#10141C",
  gridMinor: "#1A2029",
  gridMajor: "#262E3B",
  scanFill: "rgba(56,189,248,0.22)",
  scanStroke: "#38BDF8",
  txFill: "rgba(251,146,60,0.30)",
  txStroke: "#FB923C",
  recv: "#34D399",
  recvGlow: "rgba(52,211,153,0.45)",
  broken: "#F87171",
  brokenGlow: "rgba(248,113,113,0.35)",
  text: "#E5E9F0",
  textMuted: "#8993A4",
  textDim: "#4B5563",
  accent: "#38BDF8",
  accentDim: "#1E3A4D",
};

const MONO = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" };

// ---------------------------------------------------------------------------
// Seeded RNG (mulberry32) so results are reproducible for a given seed.
// ---------------------------------------------------------------------------
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Core chain-relay simulator (ported + fixed from the Python version).
// ---------------------------------------------------------------------------
function simulateChain({ numNodes, wakeInterval, scanWindow, txDuration, staggerOffset, jitter, seed, maxCycles, minOverlap }) {
  const rng = mulberry32(seed >>> 0);
  const drift = Array.from({ length: numNodes }, () => (rng() * 2 - 1) * jitter);
  const wakeOffset = Array.from({ length: numNodes }, (_, i) => i * staggerOffset);
  const wakeStart = (i, k) => wakeOffset[i] + drift[i] + k * wakeInterval;

  const receiveTimes = new Array(numNodes).fill(null);
  receiveTimes[0] = 0;
  const hopLog = [];
  const nodeMaxCycle = new Array(numNodes).fill(0);
  let broken = false;
  let brokenAt = null;

  for (let i = 0; i < numNodes - 1; i++) {
    const dataReady = receiveTimes[i];
    if (dataReady == null) {
      broken = true;
      brokenAt = i;
      break;
    }
    let k = 0;
    let ws = wakeStart(i, k);
    while (ws + scanWindow < dataReady - 1e-9) {
      k++;
      if (k > maxCycles) break;
      ws = wakeStart(i, k);
    }
    nodeMaxCycle[i] = Math.max(nodeMaxCycle[i], k);
    if (k > maxCycles) {
      hopLog.push({ hop: i, status: "search-bound", ok: false });
      broken = true;
      brokenAt = i;
      break;
    }
    const txStart = ws + scanWindow;
    const txEnd = txStart + txDuration;

    let found = false;
    let m = 0;
    let rws, rwe, overlapStart;
    while (m <= maxCycles) {
      rws = wakeStart(i + 1, m);
      rwe = rws + scanWindow;
      const os = Math.max(rws, txStart);
      const oe = Math.min(rwe, txEnd);
      if (oe - os >= minOverlap) {
        overlapStart = os;
        found = true;
        break;
      }
      m++;
    }
    nodeMaxCycle[i + 1] = Math.max(nodeMaxCycle[i + 1], m > maxCycles ? maxCycles : m);
    if (!found) {
      hopLog.push({ hop: i, senderCycle: k, senderTx: [txStart, txEnd], status: "no-overlap", ok: false });
      broken = true;
      brokenAt = i;
      break;
    }
    receiveTimes[i + 1] = overlapStart;
    hopLog.push({
      hop: i,
      senderCycle: k,
      senderTx: [txStart, txEnd],
      receiverCycle: m,
      receiverScan: [rws, rwe],
      receivedAt: overlapStart,
      status: "ok",
      ok: true,
    });
  }

  return { receiveTimes, hopLog, wakeStart, broken, brokenAt, nodeMaxCycle };
}

// ---------------------------------------------------------------------------
// Build per-node scan/TX window list (for chart rows), capped to a display
// cycle limit so the chart stays legible even for many-cycle broken chains.
// ---------------------------------------------------------------------------
const DISPLAY_CYCLE_CAP = 5;

function buildNodeWindows(numNodes, wakeStart, scanWindow, txDuration, receiveTimes, nodeMaxCycle) {
  const nodes = [];
  for (let i = 0; i < numNodes; i++) {
    const maxC = Math.min(nodeMaxCycle[i], DISPLAY_CYCLE_CAP);
    const windows = [];
    for (let k = 0; k <= maxC; k++) {
      const ws = wakeStart(i, k);
      const scanEnd = ws + scanWindow;
      windows.push({ type: "scan", start: ws, end: scanEnd, cycle: k });
      if (receiveTimes[i] != null && receiveTimes[i] <= scanEnd + 1e-9) {
        windows.push({ type: "tx", start: scanEnd, end: scanEnd + txDuration, cycle: k });
      }
    }
    nodes.push({ index: i, windows, received: receiveTimes[i], truncated: nodeMaxCycle[i] > DISPLAY_CYCLE_CAP });
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Compressed time-axis builder: dense activity is drawn at full resolution;
// long idle gaps between events collapse to a fixed-width "break" so a
// 50ms scan pulse and a 10s sleep gap can both be legible on one axis.
// ---------------------------------------------------------------------------
function mergeIntervals(intervals, pad) {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged = [];
  for (const iv of sorted) {
    if (merged.length === 0) {
      merged.push({ ...iv });
      continue;
    }
    const last = merged[merged.length - 1];
    if (iv.start <= last.end + pad) {
      last.end = Math.max(last.end, iv.end);
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

function buildTimeScale(allWindows, totalEnd, opts) {
  const { activePxPerMs, gapThreshold, compressedWidth, mergePad } = opts;
  const intervals = allWindows.map((w) => ({ start: w.start, end: w.end }));
  const covered = mergeIntervals(intervals, mergePad);

  const segments = [];
  let x = 0;
  let prevEnd = 0;

  const pushGap = (gStart, gEnd) => {
    const len = gEnd - gStart;
    if (len <= 0) return;
    if (len > gapThreshold) {
      segments.push({ tStart: gStart, tEnd: gEnd, xStart: x, xEnd: x + compressedWidth, compressed: true });
      x += compressedWidth;
    } else {
      const w = len * activePxPerMs;
      segments.push({ tStart: gStart, tEnd: gEnd, xStart: x, xEnd: x + w, compressed: false });
      x += w;
    }
  };

  for (const iv of covered) {
    pushGap(prevEnd, iv.start);
    const w = (iv.end - iv.start) * activePxPerMs;
    segments.push({ tStart: iv.start, tEnd: iv.end, xStart: x, xEnd: x + w, compressed: false });
    x += w;
    prevEnd = iv.end;
  }
  pushGap(prevEnd, totalEnd);

  const totalWidth = x;
  const timeToX = (t) => {
    if (segments.length === 0) return 0;
    if (t <= segments[0].tStart) return segments[0].xStart;
    for (const s of segments) {
      if (t >= s.tStart && t <= s.tEnd) {
        const frac = s.tEnd > s.tStart ? (t - s.tStart) / (s.tEnd - s.tStart) : 0;
        return s.xStart + frac * (s.xEnd - s.xStart);
      }
    }
    return segments[segments.length - 1].xEnd;
  };

  return { segments, totalWidth, timeToX };
}

function fmtMs(ms) {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms.toFixed(1)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`;
  return `${(ms / 60000).toFixed(2)} min`;
}

// ---------------------------------------------------------------------------
// Small UI atoms
// ---------------------------------------------------------------------------
function ParamRow({ label, value, unit, min, max, step, onChange }) {
  return (
    <div className="mb-3">
      <div className="flex items-baseline justify-between mb-1">
        <span className="text-xs" style={{ color: C.textMuted, letterSpacing: "0.02em" }}>
          {label}
        </span>
        <span className="text-xs" style={{ ...MONO, color: C.text }}>
          {value}
          {unit}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full"
        style={{ accentColor: C.accent }}
      />
    </div>
  );
}

function PresetButton({ children, onClick, active }) {
  return (
    <button
      onClick={onClick}
      className="px-2.5 py-1.5 rounded text-xs mr-1.5 mb-1.5 transition-colors"
      style={{
        ...MONO,
        background: active ? C.accentDim : "transparent",
        border: `1px solid ${active ? C.accent : C.panelBorder}`,
        color: active ? C.accent : C.textMuted,
      }}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
export default function BleChainVisualizer() {
  const [numNodes, setNumNodes] = useState(31);
  const [wakeInterval, setWakeInterval] = useState(10000);
  const [scanWindow, setScanWindow] = useState(50);
  const [txDuration, setTxDuration] = useState(50);
  const [staggerOffset, setStaggerOffset] = useState(0);
  const [jitter, setJitter] = useState(0);
  const [nodeSpacing, setNodeSpacing] = useState(50);
  const [seed, setSeed] = useState(1);
  const [activePreset, setActivePreset] = useState("sync");

  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const rafRef = useRef(null);
  const playStartRef = useRef(null);

  const maxCycles = 40;
  const minOverlap = 2;

  const sim = useMemo(
    () =>
      simulateChain({
        numNodes,
        wakeInterval,
        scanWindow,
        txDuration,
        staggerOffset,
        jitter,
        seed,
        maxCycles,
        minOverlap,
      }),
    [numNodes, wakeInterval, scanWindow, txDuration, staggerOffset, jitter, seed]
  );

  const nodeWindows = useMemo(
    () => buildNodeWindows(numNodes, sim.wakeStart, scanWindow, txDuration, sim.receiveTimes, sim.nodeMaxCycle),
    [numNodes, sim, scanWindow, txDuration]
  );

  const finalReceive = sim.receiveTimes[numNodes - 1];
  const hopsOk = sim.hopLog.filter((h) => h.ok).length;

  // Total end time shown on axis: reaches final receive, or a bit past the
  // break point if broken, capped so it stays a sane render size.
  const displayEnd = useMemo(() => {
    if (finalReceive != null) return finalReceive * 1.08 + 20;
    const lastOk = [...sim.hopLog].reverse().find((h) => h.ok);
    const base = lastOk ? lastOk.receivedAt : 0;
    return Math.min(base + wakeInterval * (DISPLAY_CYCLE_CAP + 1), wakeInterval * (DISPLAY_CYCLE_CAP + 1));
  }, [finalReceive, sim.hopLog, wakeInterval]);

  const allWindowsFlat = useMemo(() => nodeWindows.flatMap((n) => n.windows), [nodeWindows]);

  const scale = useMemo(
    () =>
      buildTimeScale(allWindowsFlat, displayEnd, {
        activePxPerMs: 3.2,
        gapThreshold: Math.max(scanWindow + txDuration, 150),
        compressedWidth: 64,
        mergePad: scanWindow,
      }),
    [allWindowsFlat, displayEnd, scanWindow, txDuration]
  );

  // clamp scrub time whenever displayEnd changes
  useEffect(() => {
    setCurrentTime((t) => Math.min(t, displayEnd));
  }, [displayEnd]);

  // playback animation: always ~4.5s of wall-clock regardless of sim scale
  useEffect(() => {
    if (!isPlaying) {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      return;
    }
    playStartRef.current = null;
    const DURATION_MS = 4500;
    const startTime = currentTime;
    const step = (ts) => {
      if (playStartRef.current == null) playStartRef.current = ts;
      const elapsed = ts - playStartRef.current;
      const frac = Math.min(1, elapsed / DURATION_MS);
      const t = startTime + frac * (displayEnd - startTime);
      setCurrentTime(t);
      if (frac < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        setIsPlaying(false);
      }
    };
    rafRef.current = requestAnimationFrame(step);
    return () => rafRef.current && cancelAnimationFrame(rafRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  const applyPreset = useCallback(
    (name) => {
      setActivePreset(name);
      setIsPlaying(false);
      setCurrentTime(0);
      if (name === "sync") {
        setStaggerOffset(0);
        setJitter(0);
      } else if (name === "sync-jitter") {
        setStaggerOffset(0);
        setJitter(5);
      } else if (name === "staggered") {
        setStaggerOffset(scanWindow);
        setJitter(0);
      } else if (name === "staggered-jitter") {
        setStaggerOffset(scanWindow);
        setJitter(5);
      }
    },
    [scanWindow]
  );

  const nodesReached = sim.receiveTimes.filter((t) => t != null && t <= currentTime).length;
  const distanceCovered = (nodesReached - 1) * nodeSpacing;

  const laneH = numNodes > 40 ? 12 : numNodes > 24 ? 15 : 20;
  const chartHeight = numNodes * laneH + 30;
  const chartWidth = Math.max(scale.totalWidth + 40, 600);

  const timeAxisTicks = useMemo(() => {
    const ticks = [];
    for (const s of scale.segments) {
      if (!s.compressed) continue;
      ticks.push({ x: (s.xStart + s.xEnd) / 2, label: `+${fmtMs(s.tEnd - s.tStart)}` });
    }
    return ticks;
  }, [scale]);

  return (
    <div
      className="w-full h-full min-h-screen p-4 md:p-6"
      style={{ background: C.bg, color: C.text, ...MONO }}
    >
      {/* Header / status bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-5 pb-4" style={{ borderBottom: `1px solid ${C.panelBorder}` }}>
        <div className="flex items-center gap-2">
          <Radio size={18} color={C.accent} />
          <div>
            <div className="text-sm font-semibold tracking-wide" style={{ letterSpacing: "0.04em" }}>
              XTINT BLE CHAIN RELAY — TIMING SIMULATOR
            </div>
            <div className="text-xs" style={{ color: C.textDim }}>
              {numNodes} nodes · {((numNodes - 1) * nodeSpacing).toLocaleString()} m span
            </div>
          </div>
        </div>
        <div className="flex items-center gap-5">
          <div className="text-right">
            <div className="text-xs" style={{ color: C.textDim }}>
              CHAIN STATUS
            </div>
            <div className="flex items-center gap-1.5 text-sm font-semibold">
              {finalReceive != null ? (
                <>
                  <CheckCircle2 size={14} color={C.recv} />
                  <span style={{ color: C.recv }}>ALIVE</span>
                </>
              ) : (
                <>
                  <AlertTriangle size={14} color={C.broken} />
                  <span style={{ color: C.broken }}>BROKEN</span>
                </>
              )}
            </div>
          </div>
          <div className="text-right">
            <div className="text-xs" style={{ color: C.textDim }}>
              PROPAGATION TIME
            </div>
            <div className="text-sm font-semibold" style={{ color: C.text }}>
              {fmtMs(finalReceive)}
            </div>
          </div>
          <div className="text-right">
            <div className="text-xs" style={{ color: C.textDim }}>
              HOPS OK
            </div>
            <div className="text-sm font-semibold" style={{ color: C.text }}>
              {hopsOk} / {numNodes - 1}
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-5">
        {/* Control panel */}
        <div className="rounded-lg p-4" style={{ background: C.panel, border: `1px solid ${C.panelBorder}` }}>
          <div className="text-xs mb-2" style={{ color: C.textDim, letterSpacing: "0.04em" }}>
            PRESETS
          </div>
          <div className="flex flex-wrap mb-4">
            <PresetButton onClick={() => applyPreset("sync")} active={activePreset === "sync"}>
              synchronized
            </PresetButton>
            <PresetButton onClick={() => applyPreset("sync-jitter")} active={activePreset === "sync-jitter"}>
              sync + jitter
            </PresetButton>
            <PresetButton onClick={() => applyPreset("staggered")} active={activePreset === "staggered"}>
              staggered
            </PresetButton>
            <PresetButton onClick={() => applyPreset("staggered-jitter")} active={activePreset === "staggered-jitter"}>
              staggered + jitter
            </PresetButton>
          </div>

          <div className="text-xs mb-2" style={{ color: C.textDim, letterSpacing: "0.04em" }}>
            TOPOLOGY
          </div>
          <ParamRow label="Nodes" value={numNodes} unit="" min={2} max={60} step={1} onChange={(v) => { setNumNodes(v); setActivePreset(null); }} />
          <ParamRow label="Spacing" value={nodeSpacing} unit=" m" min={5} max={200} step={5} onChange={(v) => { setNodeSpacing(v); setActivePreset(null); }} />

          <div className="text-xs mb-2 mt-4" style={{ color: C.textDim, letterSpacing: "0.04em" }}>
            RADIO TIMING
          </div>
          <ParamRow label="Wake interval" value={wakeInterval} unit=" ms" min={500} max={30000} step={500} onChange={(v) => { setWakeInterval(v); setActivePreset(null); }} />
          <ParamRow label="Scan window" value={scanWindow} unit=" ms" min={5} max={500} step={5} onChange={(v) => { setScanWindow(v); setActivePreset(null); }} />
          <ParamRow label="TX duration" value={txDuration} unit=" ms" min={5} max={500} step={5} onChange={(v) => { setTxDuration(v); setActivePreset(null); }} />

          <div className="text-xs mb-2 mt-4" style={{ color: C.textDim, letterSpacing: "0.04em" }}>
            SYNCHRONIZATION
          </div>
          <ParamRow label="Stagger offset" value={staggerOffset} unit=" ms" min={0} max={Math.max(wakeInterval / 4, 100)} step={5} onChange={(v) => { setStaggerOffset(v); setActivePreset(null); }} />
          <ParamRow label="Clock jitter (±)" value={jitter} unit=" ms" min={0} max={50} step={1} onChange={(v) => { setJitter(v); setActivePreset(null); }} />

          <div className="mt-4 p-2.5 rounded text-xs leading-relaxed" style={{ background: C.lane, color: C.textMuted, border: `1px solid ${C.panelBorder}` }}>
            <div className="flex items-start gap-1.5">
              <Info size={13} style={{ marginTop: 1, flexShrink: 0 }} color={C.textDim} />
              <span>
                Stagger ≈ scan window aligns each node's scan with its neighbor's TX. Offset 0 = fully
                synchronized wake (usually breaks the chain).
              </span>
            </div>
          </div>
        </div>

        {/* Main visualization */}
        <div className="flex flex-col gap-4 min-w-0">
          {/* Timing lane chart */}
          <div className="rounded-lg p-3" style={{ background: C.panel, border: `1px solid ${C.panelBorder}` }}>
            <div className="flex items-center justify-between mb-2 px-1">
              <div className="text-xs" style={{ color: C.textDim, letterSpacing: "0.04em" }}>
                TIMING LANES — cyan = scanning, amber = transmitting, green tick = received
              </div>
              <div className="flex items-center gap-3 text-xs" style={{ color: C.textDim }}>
                <span className="flex items-center gap-1">
                  <span style={{ width: 10, height: 10, background: C.scanFill, border: `1px solid ${C.scanStroke}`, display: "inline-block" }} />
                  scan
                </span>
                <span className="flex items-center gap-1">
                  <span style={{ width: 10, height: 10, background: C.txFill, border: `1px solid ${C.txStroke}`, display: "inline-block" }} />
                  tx
                </span>
              </div>
            </div>
            <div className="overflow-x-auto overflow-y-auto rounded" style={{ maxHeight: 480, background: C.lane, border: `1px solid ${C.gridMinor}` }}>
              <svg width={chartWidth} height={chartHeight} style={{ display: "block" }}>
                {/* alternating lane backgrounds */}
                {nodeWindows.map((n, idx) => (
                  <rect
                    key={`bg-${idx}`}
                    x={0}
                    y={idx * laneH + 20}
                    width={chartWidth}
                    height={laneH}
                    fill={idx % 2 === 0 ? C.lane : C.laneAlt}
                  />
                ))}

                {/* compressed-gap markers */}
                {scale.segments
                  .filter((s) => s.compressed)
                  .map((s, idx) => (
                    <g key={`gap-${idx}`}>
                      <rect x={s.xStart} y={16} width={s.xEnd - s.xStart} height={chartHeight - 16} fill="none" stroke={C.gridMajor} strokeDasharray="3,3" />
                      <text x={(s.xStart + s.xEnd) / 2} y={12} fontSize={9} fill={C.textDim} textAnchor="middle">
                        +{fmtMs(s.tEnd - s.tStart)}
                      </text>
                    </g>
                  ))}

                {/* node rows: windows + labels + reception marker */}
                {nodeWindows.map((n, idx) => {
                  const y = idx * laneH + 20;
                  return (
                    <g key={`row-${idx}`}>
                      <text x={4} y={y + laneH / 2 + 3} fontSize={Math.min(10, laneH - 4)} fill={n.received != null ? C.textMuted : C.textDim}>
                        N{n.index}
                      </text>
                      {n.windows.map((w, wi) => {
                        const x1 = scale.timeToX(w.start);
                        const x2 = scale.timeToX(w.end);
                        const width = Math.max(x2 - x1, 1);
                        return (
                          <rect
                            key={wi}
                            x={x1 + 26}
                            y={y + 2}
                            width={width}
                            height={laneH - 4}
                            fill={w.type === "scan" ? C.scanFill : C.txFill}
                            stroke={w.type === "scan" ? C.scanStroke : C.txStroke}
                            strokeWidth={0.75}
                          />
                        );
                      })}
                      {n.received != null && (
                        <line
                          x1={scale.timeToX(n.received) + 26}
                          x2={scale.timeToX(n.received) + 26}
                          y1={y - 1}
                          y2={y + laneH + 1}
                          stroke={C.recv}
                          strokeWidth={1.5}
                        />
                      )}
                    </g>
                  );
                })}

                {/* playhead */}
                <line
                  x1={scale.timeToX(currentTime) + 26}
                  x2={scale.timeToX(currentTime) + 26}
                  y1={0}
                  y2={chartHeight}
                  stroke={C.accent}
                  strokeWidth={1}
                  strokeDasharray="2,2"
                  opacity={0.85}
                />
              </svg>
            </div>
          </div>

          {/* Flow strip + scrubber */}
          <div className="rounded-lg p-4" style={{ background: C.panel, border: `1px solid ${C.panelBorder}` }}>
            <div className="flex items-center justify-between mb-3">
              <div className="text-xs" style={{ color: C.textDim, letterSpacing: "0.04em" }}>
                CHAIN FLOW
              </div>
              <div className="flex items-center gap-4 text-xs" style={{ color: C.textMuted }}>
                <span>
                  bytes: <span style={{ color: C.text }}>{nodesReached}</span>/{numNodes}
                </span>
                <span>
                  distance: <span style={{ color: C.text }}>{distanceCovered.toLocaleString()} m</span>
                </span>
                <span>
                  elapsed: <span style={{ color: C.text }}>{fmtMs(currentTime)}</span>
                </span>
              </div>
            </div>

            <div className="overflow-x-auto pb-2">
              <div className="flex items-center" style={{ minWidth: numNodes * 18 }}>
                {sim.receiveTimes.map((t, i) => {
                  const reached = t != null && t <= currentTime;
                  const isBreakPoint = sim.brokenAt === i && !reached;
                  return (
                    <React.Fragment key={i}>
                      {i > 0 && (
                        <div
                          style={{
                            flex: 1,
                            height: 2,
                            background: reached ? C.recv : C.gridMajor,
                            minWidth: 6,
                            transition: "background 0.2s",
                          }}
                        />
                      )}
                      <div
                        title={`Node ${i}${t != null ? ` — received at ${fmtMs(t)}` : " — never received"}`}
                        style={{
                          width: numNodes > 40 ? 8 : numNodes > 24 ? 11 : 14,
                          height: numNodes > 40 ? 8 : numNodes > 24 ? 11 : 14,
                          borderRadius: "50%",
                          flexShrink: 0,
                          background: reached ? C.recv : isBreakPoint ? C.broken : C.panelBorder,
                          boxShadow: reached ? `0 0 6px ${C.recvGlow}` : isBreakPoint ? `0 0 6px ${C.brokenGlow}` : "none",
                          border: `1px solid ${reached ? C.recv : isBreakPoint ? C.broken : C.textDim}`,
                          transition: "background 0.2s, box-shadow 0.2s",
                        }}
                      />
                    </React.Fragment>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-3 mt-3">
              <button
                onClick={() => {
                  if (currentTime >= displayEnd) setCurrentTime(0);
                  setIsPlaying((p) => !p);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs"
                style={{ background: C.accentDim, border: `1px solid ${C.accent}`, color: C.accent }}
              >
                {isPlaying ? <Pause size={12} /> : <Play size={12} />}
                {isPlaying ? "pause" : "play"}
              </button>
              <button
                onClick={() => {
                  setIsPlaying(false);
                  setCurrentTime(0);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs"
                style={{ background: "transparent", border: `1px solid ${C.panelBorder}`, color: C.textMuted }}
              >
                <RotateCcw size={12} />
                reset
              </button>
              <input
                type="range"
                min={0}
                max={displayEnd}
                step={displayEnd / 500}
                value={currentTime}
                onChange={(e) => {
                  setIsPlaying(false);
                  setCurrentTime(Number(e.target.value));
                }}
                className="flex-1"
                style={{ accentColor: C.accent }}
              />
            </div>
          </div>

          {/* Hop log */}
          <div className="rounded-lg p-3" style={{ background: C.panel, border: `1px solid ${C.panelBorder}` }}>
            <div className="text-xs mb-2 px-1" style={{ color: C.textDim, letterSpacing: "0.04em" }}>
              HOP LOG
            </div>
            <div className="overflow-y-auto" style={{ maxHeight: 220 }}>
              <table className="w-full text-xs" style={{ borderCollapse: "collapse" }}>
                <thead>
                  <tr style={{ color: C.textDim, textAlign: "left" }}>
                    <th className="py-1 px-2">hop</th>
                    <th className="py-1 px-2">sender cyc</th>
                    <th className="py-1 px-2">recv cyc</th>
                    <th className="py-1 px-2">received at</th>
                    <th className="py-1 px-2">status</th>
                  </tr>
                </thead>
                <tbody>
                  {sim.hopLog.map((h, i) => (
                    <tr key={i} style={{ borderTop: `1px solid ${C.gridMinor}` }}>
                      <td className="py-1 px-2" style={{ color: C.textMuted }}>
                        {h.hop} → {h.hop + 1}
                      </td>
                      <td className="py-1 px-2" style={{ color: C.textMuted }}>
                        {h.senderCycle ?? "—"}
                      </td>
                      <td className="py-1 px-2" style={{ color: C.textMuted }}>
                        {h.receiverCycle ?? "—"}
                      </td>
                      <td className="py-1 px-2" style={{ color: C.text }}>
                        {h.receivedAt != null ? fmtMs(h.receivedAt) : "—"}
                      </td>
                      <td className="py-1 px-2">
                        {h.ok ? (
                          <span style={{ color: C.recv }}>ok</span>
                        ) : (
                          <span style={{ color: C.broken }}>{h.status}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
