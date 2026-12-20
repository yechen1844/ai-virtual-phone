"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Compass,
  Edit3,
  Eye,
  EyeOff,
  History,
  Maximize2,
  Minimize2,
  Minus,
  Orbit,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { findAffectingActiveStates } from "@/lib/memory-palace/state-ledger";
import type {
  PalaceCalendarAnchor,
  PalaceCommunity,
  PalaceDaily,
  PalaceEventBox,
  PalaceImpression,
  PalaceLinkType,
  PalaceNode,
  PalacePlate,
  PalacePlateRoom,
  PalaceStateItem,
  PalaceStateStatus,
  PalaceTensionItem,
  PalaceTensionStatus,
} from "@/lib/memory-palace/types";

export type PalaceTheme = "night" | "day";
export type StarLayerKey = "plate" | "impression" | "anchor" | "state" | "box" | "tension" | "daily";

type CanvasStarKind =
  | "plate"
  | "impression"
  | "anchor"
  | "state"
  | "box"
  | "orphan_node"
  | "worry"
  | "hope"
  | "daily";

interface CanvasStar {
  id: string;
  layer: StarLayerKey;
  kind: CanvasStarKind;
  title: string;
  subtitle: string;
  body: string;
  dateLabel?: string;
  dormant?: boolean;
  isAnnual?: boolean;
  r: number;
  wx: number;
  wy: number;
  wz: number;
  seed: number;
  rotDrift: number;
  entities: string[];
  rawPlate?: PalacePlate;
  rawImpression?: PalaceImpression;
  rawAnchor?: PalaceCalendarAnchor;
  rawState?: PalaceStateItem;
  rawBox?: PalaceEventBox;
  rawBoxNodes?: PalaceNode[];
  rawNode?: PalaceNode;
  rawTension?: PalaceTensionItem;
  rawDaily?: PalaceDaily;
}

interface CanvasEdge {
  a: string;
  b: string;
  kind: PalaceLinkType;
  note?: string;
}

interface DustStar3D {
  x: number;
  y: number;
  z: number;
  r: number;
  a: number;
  col: string;
  phase: number;
}

interface NebulaPuff3D {
  x: number;
  y: number;
  z: number;
  r: number;
  tone: number;
}

interface Projected3D {
  sx: number;
  sy: number;
  z2: number;
  scale: number;
  depthNorm: number;
}

interface OpticalPalette {
  core: string;
  mid: string;
  outer: string;
  hex: string;
}

interface GlowingRingSpec {
  rad: number;
  companionGap: number;
  profile: "smooth" | "gear" | "sawtooth" | "segmented";
  teeth: number;
  toothH: number;
  tiltX: number;
  tiltZ: number;
  speed: number;
  steps: number;
  tone: "champagne" | "silver";
  ticks: number;
}

const ROOM_TITLES: Record<PalacePlateRoom, string> = {
  user: "铭牌 · 关于你",
  self: "铭牌 · 关于我",
  bond: "铭牌 · 我们之间",
  shared_jokes: "铭牌 · 共同梗与约定",
};

const STATE_STATUS_LABEL: Record<PalaceStateStatus, string> = {
  active: "生效中",
  expired: "已到期",
  suspended: "已暂停",
  superseded: "已被替代",
};

const TENSION_STATUS_LABEL: Record<PalaceTensionStatus, string> = {
  active: "进行中",
  resolved: "已释怀",
  fulfilled: "已实现",
  disappointed: "已落空",
  faded: "已淡去",
};

const ROMANS = ["XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI"];
const DUST_COLORS = ["#FFFFFF", "#DAE6F8", "#EFE5D4", "#E6DDF2"];

const GLOWING_RINGS: GlowingRingSpec[] = [
  // 1. Horizontal Equatorial Double-Rail Minute Ring (横着一道)
  {
    rad: 1.28,
    companionGap: 0.052,
    profile: "smooth",
    teeth: 0,
    toothH: 0,
    tiltX: 1.34,
    tiltZ: 0.0,
    speed: 0.055,
    steps: 90,
    tone: "champagne",
    ticks: 45,
  },
  // 2. Tilted Double-Lined Square-Tooth Gear Clock Ring (双线方形齿轮环)
  {
    rad: 1.12,
    companionGap: 0.048,
    profile: "gear",
    teeth: 36,
    toothH: 0.036,
    tiltX: 0.88,
    tiltZ: -0.44,
    speed: -0.075,
    steps: 216,
    tone: "silver",
    ticks: 12,
  },
  // 3. Opposite-Tilted Double-Lined Sawtooth Ratchet Ring (双线棘轮锯齿环)
  {
    rad: 1.0,
    companionGap: 0.045,
    profile: "sawtooth",
    teeth: 30,
    toothH: 0.044,
    tiltX: 0.72,
    tiltZ: 0.54,
    speed: 0.095,
    steps: 180,
    tone: "champagne",
    ticks: 0,
  },
  // 4. Steep Meridian Segmented Astrolabe Ring (子午游标细光环)
  {
    rad: 0.88,
    companionGap: 0,
    profile: "segmented",
    teeth: 0,
    toothH: 0,
    tiltX: 0.25,
    tiltZ: 1.18,
    speed: -0.11,
    steps: 84,
    tone: "silver",
    ticks: 0,
  },
];

function createDust3D(): DustStar3D[] {
  const arr: DustStar3D[] = [];
  for (let i = 0; i < 220; i += 1) {
    const arm = i % 2;
    const rad = 0.28 + Math.pow(Math.random(), 0.8) * 1.25;
    const theta = arm * Math.PI + rad * 2.2 + (Math.random() - 0.5) * 0.85;
    arr.push({
      x: Math.cos(theta) * rad,
      y: (Math.random() - 0.5) * 0.44,
      z: Math.sin(theta) * rad,
      r: 0.38 + Math.pow(Math.random(), 2.3) * 0.95,
      a: 0.18 + Math.random() * 0.52,
      col: DUST_COLORS[i % DUST_COLORS.length],
      phase: Math.random() * Math.PI * 2,
    });
  }
  return arr;
}

function createNebula3D(): NebulaPuff3D[] {
  const arr: NebulaPuff3D[] = [];
  for (let i = 0; i < 10; i += 1) {
    const a = (i / 10) * Math.PI * 2;
    const rad = 0.34 + (i % 3) * 0.22;
    arr.push({
      x: Math.cos(a) * rad,
      y: Math.sin(a * 1.5) * 0.18,
      z: Math.sin(a) * rad,
      r: 72 + (i % 3) * 24,
      tone: i % 2,
    });
  }
  return arr;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Place each star cleanly on layered 3D Fibonacci golden-angle shells (r >= 0.30 so the glowing sanctuary core at 0,0,0 breathes).
 */
function computeSphereCoord3D(
  kind: CanvasStarKind,
  index: number,
  total: number,
  id: string,
): { wx: number; wy: number; wz: number } {
  const h = hashSeed(id);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const safeTotal = Math.max(1, total);
  const u = (index + 0.5) / safeTotal;
  const jitterTheta = ((h % 100) / 100 - 0.5) * 0.35;
  const jitterR = (((h >> 7) % 100) / 100 - 0.5) * 0.06;

  if (kind === "plate") {
    const theta = (index / safeTotal) * Math.PI * 2 + 0.4;
    const shellR = 0.33 + (index % 2) * 0.05;
    return {
      wx: Math.cos(theta) * shellR,
      wy: (index % 2 === 0 ? -0.14 : 0.12) + jitterR * 0.5,
      wz: Math.sin(theta) * shellR,
    };
  }
  if (kind === "impression") {
    const theta = index * goldenAngle * 1.8 + 0.8 + jitterTheta;
    const shellR = 0.50 + (index % 3) * 0.06;
    const wy = -0.34 - (index % 2) * 0.14;
    const hr = Math.sqrt(Math.max(0.08, shellR * shellR - wy * wy));
    return { wx: Math.cos(theta) * hr, wy, wz: Math.sin(theta) * hr };
  }
  if (kind === "anchor") {
    const theta = (index / safeTotal) * Math.PI * 2 + 1.1 + jitterTheta;
    const shellR = 0.58 + (index % 2) * 0.07;
    const wy = -0.22 + (index % 3 - 1) * 0.14;
    const hr = Math.sqrt(Math.max(0.1, shellR * shellR - wy * wy));
    return { wx: Math.cos(theta) * hr, wy, wz: Math.sin(theta) * hr };
  }
  if (kind === "state") {
    const theta = index * goldenAngle * 2.1 + 2.2 + jitterTheta;
    const shellR = 0.52 + (index % 3) * 0.06;
    const yNorm = (u - 0.5) * 0.9;
    const hr = Math.sqrt(Math.max(0.05, 1 - yNorm * yNorm)) * shellR;
    return { wx: Math.cos(theta) * hr, wy: yNorm * shellR * 0.72, wz: Math.sin(theta) * hr };
  }
  if (kind === "worry" || kind === "hope") {
    const theta = index * goldenAngle * 2.4 + (kind === "worry" ? 3.1 : 0.2) + jitterTheta;
    const shellR = 0.62 + (index % 4) * 0.045;
    const yNorm = 0.65 - u * 1.3;
    const hr = Math.sqrt(Math.max(0.04, 1 - yNorm * yNorm)) * shellR;
    return { wx: Math.cos(theta) * hr, wy: yNorm * shellR * 0.76, wz: Math.sin(theta) * hr };
  }
  if (kind === "daily") {
    const theta = index * goldenAngle * 2.2 + 1.7 + jitterTheta;
    const shellR = 0.66 + (index % 4) * 0.05;
    const yNorm = 0.18 + u * 0.62; // lower southern sky hemisphere
    const hr = Math.sqrt(Math.max(0.04, 1 - yNorm * yNorm)) * shellR;
    return { wx: Math.cos(theta) * hr, wy: yNorm * shellR * 0.82, wz: Math.sin(theta) * hr };
  }
  // box & orphan_node across lush middle 3D spherical shell
  const yNorm = 1 - u * 2;
  const shellR = (kind === "box" ? 0.45 : 0.62) + ((index * 13) % 10) * 0.032 + jitterR;
  const hr = Math.sqrt(Math.max(0.03, 1 - yNorm * yNorm)) * shellR;
  const theta = index * goldenAngle * 2.3 + (kind === "orphan_node" ? 1.4 : 0) + jitterTheta;
  return {
    wx: Math.cos(theta) * hr,
    wy: yNorm * shellR * 0.8,
    wz: Math.sin(theta) * hr,
  };
}

function mechanicalRadius(
  theta: number,
  baseR: number,
  profile: "smooth" | "gear" | "sawtooth" | "segmented",
  teeth: number,
  toothH: number,
): number {
  if (profile === "gear" && teeth > 0) {
    const p = (((theta / (Math.PI * 2)) * teeth) % 1 + 1) % 1;
    let h = 0;
    if (p < 0.36) h = 1;
    else if (p < 0.46) h = 1 - (p - 0.36) / 0.1;
    else if (p < 0.9) h = 0;
    else h = (p - 0.9) / 0.1;
    return baseR * (1 + toothH * h);
  }
  if (profile === "sawtooth" && teeth > 0) {
    const p = (((theta / (Math.PI * 2)) * teeth) % 1 + 1) % 1;
    const h = p < 0.82 ? p / 0.82 : 1 - (p - 0.82) / 0.18;
    return baseR * (1 + toothH * h);
  }
  return baseR;
}

function ring3DCoord(
  theta: number,
  rad: number,
  tiltX: number,
  tiltZ: number,
  spin: number,
): { x: number; y: number; z: number } {
  const a = theta + spin;
  const x = Math.cos(a) * rad;
  const z = Math.sin(a) * rad;
  const cx = Math.cos(tiltX);
  const sx = Math.sin(tiltX);
  const y1 = -z * sx;
  const z1 = z * cx;
  const cz = Math.cos(tiltZ);
  const sz = Math.sin(tiltZ);
  return {
    x: x * cz - y1 * sz,
    y: x * sz + y1 * cz,
    z: z1,
  };
}

function draw2DWatchWheel(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  R: number,
  teeth: number,
  toothH: number,
  profile: "gear" | "sawtooth",
  angle: number,
  strokeCol: string,
  glowCol: string | null,
  lineW: number,
  spokes: number,
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  const steps = teeth * 6;

  if (glowCol) {
    ctx.shadowColor = glowCol;
    ctx.shadowBlur = 8;
  }
  ctx.strokeStyle = strokeCol;
  ctx.lineWidth = lineW;

  // Outer toothed rim (Square-tooth gear or asymmetric sawtooth ratchet)
  ctx.beginPath();
  for (let i = 0; i <= steps; i += 1) {
    const a = (i / steps) * Math.PI * 2;
    const r = mechanicalRadius(a, R, profile, teeth, toothH);
    if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
    else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  ctx.closePath();
  ctx.stroke();

  // Double concentric inner rail lines
  ctx.beginPath();
  ctx.arc(0, 0, R * 0.93, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, R * 0.86, 0, Math.PI * 2);
  ctx.stroke();

  ctx.shadowBlur = 0;
  for (let s = 0; s < spokes; s += 1) {
    const sa = (s / spokes) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(Math.cos(sa) * R * 0.18, Math.sin(sa) * R * 0.18);
    ctx.lineTo(Math.cos(sa) * R * 0.86, Math.sin(sa) * R * 0.86);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(0, 0, R * 0.18, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawFlankingClockDials(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  t: number,
  isDay: boolean,
) {
  const mainStroke = isDay ? "rgba(248, 243, 234, 0.34)" : "rgba(206, 198, 184, 0.14)";
  const subStroke = isDay ? "rgba(228, 234, 242, 0.26)" : "rgba(176, 188, 206, 0.11)";
  const dialGlow = isDay ? "rgba(255, 250, 238, 0.42)" : "rgba(235, 226, 206, 0.20)";

  // LEFT FLANK: Larger tilted Square-Tooth Gear Clock (齿轮钟表)
  const RL = Math.min(W, H) * 0.55;
  ctx.save();
  ctx.translate(W * 0.11, H * 0.55);
  ctx.rotate(-0.3);
  ctx.scale(0.68, 1.0);

  draw2DWatchWheel(ctx, 0, 0, RL, 36, 0.042, "gear", t * 0.035, mainStroke, dialGlow, 1.1, 6);

  ctx.save();
  ctx.rotate(t * 0.035);
  ctx.font = "500 11px Georgia, serif";
  ctx.fillStyle = mainStroke;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2 - Math.PI / 2;
    ctx.save();
    ctx.translate(Math.cos(a) * RL * 0.77, Math.sin(a) * RL * 0.77);
    ctx.rotate(a + Math.PI / 2);
    ctx.fillText(ROMANS[i], 0, 0);
    ctx.restore();
  }
  ctx.restore();

  draw2DWatchWheel(ctx, RL * 0.3, -RL * 0.24, RL * 0.26, 18, 0.07, "gear", -t * 0.16, subStroke, null, 0.9, 4);
  draw2DWatchWheel(ctx, -RL * 0.22, RL * 0.28, RL * 0.2, 14, 0.08, "gear", t * 0.21, mainStroke, null, 0.85, 3);

  for (const [ang, len, lw] of [
    [t * 0.08, RL * 0.55, 1.6],
    [t * 0.34, RL * 0.74, 1.1],
  ]) {
    ctx.save();
    ctx.rotate(ang);
    ctx.strokeStyle = mainStroke;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(-RL * 0.12, 0);
    ctx.lineTo(len * 0.74, 0);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(len * 0.8, 0, 3.4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(len * 0.86, 0);
    ctx.lineTo(len, 0);
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();

  // RIGHT FLANK: Smaller opposite-tilted Sawtooth Escape-Wheel Clock (锯齿棘轮钟表)
  const RR = Math.min(W, H) * 0.45;
  ctx.save();
  ctx.translate(W * 0.89, H * 0.36);
  ctx.rotate(0.34);
  ctx.scale(0.68, 1.0);

  draw2DWatchWheel(ctx, 0, 0, RR, 28, 0.058, "sawtooth", -t * 0.07, mainStroke, dialGlow, 1.05, 5);
  draw2DWatchWheel(ctx, 0, 0, RR * 0.54, 18, 0.075, "sawtooth", t * 0.19, subStroke, null, 0.9, 4);

  ctx.strokeStyle = subStroke;
  ctx.lineWidth = 0.75;
  for (let k = 0; k < 48; k += 1) {
    const a = (k / 48) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * RR * 0.72, Math.sin(a) * RR * 0.72);
    ctx.lineTo(Math.cos(a) * RR * 0.78, Math.sin(a) * RR * 0.78);
    ctx.stroke();
  }
  ctx.save();
  ctx.rotate(-t * 0.55);
  ctx.strokeStyle = mainStroke;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(-RR * 0.15, 0);
  ctx.lineTo(RR * 0.8, 0);
  ctx.stroke();
  ctx.restore();
  ctx.restore();
}

function drawOpticalNeedle(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  len: number,
  thick: number,
  angle: number,
  coreCol: string,
  midCol: string,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  const g = ctx.createLinearGradient(-len, 0, len, 0);
  g.addColorStop(0, "rgba(255,255,255,0)");
  g.addColorStop(0.28, midCol);
  g.addColorStop(0.5, coreCol);
  g.addColorStop(0.72, midCol);
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.moveTo(-len, 0);
  ctx.quadraticCurveTo(0, -thick, len, 0);
  ctx.quadraticCurveTo(0, thick, -len, 0);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function pathConcave4(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  longR: number,
  shortR: number,
  waist: number,
  rot: number,
) {
  ctx.beginPath();
  for (let i = 0; i < 4; i += 1) {
    const a = rot + i * (Math.PI / 2);
    const rTip = i % 2 === 0 ? longR : shortR;
    const nextA = rot + (i + 1) * (Math.PI / 2);
    const rNext = (i + 1) % 2 === 0 ? longR : shortR;
    const midA = a + Math.PI / 4;
    if (i === 0) ctx.moveTo(cx + Math.cos(a) * rTip, cy + Math.sin(a) * rTip);
    ctx.quadraticCurveTo(
      cx + Math.cos(midA) * waist,
      cy + Math.sin(midA) * waist,
      cx + Math.cos(nextA) * rNext,
      cy + Math.sin(nextA) * rNext,
    );
  }
  ctx.closePath();
}

function opticalStarPalette(kind: CanvasStarKind, dormant?: boolean): OpticalPalette {
  if (dormant) {
    return {
      core: "#EDF2FA",
      mid: "rgba(172,186,212,0.45)",
      outer: "rgba(128,144,176,0.12)",
      hex: "#BCCAE2",
    };
  }
  if (kind === "plate") {
    return {
      core: "#FFFFFF",
      mid: "rgba(246,222,172,0.85)",
      outer: "rgba(216,182,118,0.22)",
      hex: "#F7E2B4",
    };
  }
  if (kind === "impression") {
    return {
      core: "#FFFFFF",
      mid: "rgba(242,196,214,0.84)",
      outer: "rgba(198,142,176,0.22)",
      hex: "#F5CADB",
    };
  }
  if (kind === "anchor") {
    return {
      core: "#FFFFFF",
      mid: "rgba(252,202,182,0.85)",
      outer: "rgba(228,148,128,0.22)",
      hex: "#FFD4C2",
    };
  }
  if (kind === "state") {
    return {
      core: "#FFF6F7",
      mid: "rgba(248,108,126,0.88)",
      outer: "rgba(212,56,78,0.25)",
      hex: "#FF8596",
    };
  }
  if (kind === "box" || kind === "hope") {
    return {
      core: "#FFFFFF",
      mid: "rgba(244,214,158,0.84)",
      outer: "rgba(212,168,98,0.21)",
      hex: "#F6DAA4",
    };
  }
  return {
    core: "#FFFFFF",
    mid: "rgba(186,218,248,0.84)",
    outer: "rgba(122,168,218,0.20)",
    hex: "#CCE4FC",
  };
}

function drawRealOpticalStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  R: number,
  pal: OpticalPalette,
  depthNorm: number,
  t: number,
  seed: number,
  opts: {
    longMul?: number;
    shortMul?: number;
    veilMul?: number;
    diag?: boolean;
    rot?: number;
  } = {},
) {
  const sharpness = Math.max(0.24, 1.15 - depthNorm * 0.9);
  const bokeh = 1 + Math.max(0, depthNorm - 0.55) * 0.85;
  // Wide, velvety breathing luminescence per star (dim ember -> luminous bloom)
  const rawWave =
    0.72 * Math.sin(t * (0.95 + (seed % 0.55)) + seed) +
    0.28 * Math.sin(t * 1.65 + seed * 1.63);
  const breathWave = Math.max(0, Math.min(1, 0.5 + 0.5 * rawWave));
  const smoothBreath = breathWave * breathWave * (3 - 2 * breathWave);
  const breathGlow = 0.22 + 0.72 * smoothBreath;
  const breathSpike = 0.54 + 0.76 * smoothBreath;
  const breathCore = 0.24 + 0.62 * smoothBreath;

  ctx.save();
  ctx.globalCompositeOperation = "lighter";

  // 1. Wide Soft Optical Attenuation Veil
  const veilR = R * (opts.veilMul || 4.45) * bokeh * (0.8 + 0.34 * smoothBreath);
  const vg = ctx.createRadialGradient(x, y, 0, x, y, veilR);
  vg.addColorStop(0, pal.outer);
  vg.addColorStop(0.32, pal.outer);
  vg.addColorStop(0.65, "rgba(175, 198, 238, 0.035)");
  vg.addColorStop(1, "rgba(0,0,0,0)");
  ctx.save();
  ctx.globalAlpha *= 0.62 * breathGlow;
  ctx.fillStyle = vg;
  ctx.beginPath();
  ctx.arc(x, y, veilR, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 2. Foreground Anamorphic Horizontal Shimmer on close bright stars
  if (sharpness > 0.68 && R > 3.8) {
    ctx.save();
    ctx.globalAlpha *= 0.58 * breathGlow;
    drawOpticalNeedle(
      ctx,
      x,
      y,
      R * 5.0 * sharpness * breathSpike,
      Math.max(0.35, R * 0.058),
      0,
      "rgba(255,255,255,0.72)",
      pal.outer,
    );
    ctx.restore();
  }

  // 3. Soft Airy Inner Corona (restrained white core so additive stack stays soft)
  const corR = R * 2.15 * bokeh * (0.82 + 0.3 * smoothBreath);
  const cg = ctx.createRadialGradient(x, y, 0, x, y, corR);
  cg.addColorStop(0, "rgba(255,255,255,0.44)");
  cg.addColorStop(0.22, pal.mid);
  cg.addColorStop(0.58, pal.outer);
  cg.addColorStop(1, "rgba(0,0,0,0)");
  ctx.save();
  ctx.globalAlpha *= 0.64 * breathGlow;
  ctx.fillStyle = cg;
  ctx.beginPath();
  ctx.arc(x, y, corR, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 4. Long Gossamer-Slender Tapered Optical Diffraction Needles
  const rot = opts.rot || 0;
  if (sharpness > 0.3) {
    const longL = R * (opts.longMul || 3.75) * breathSpike * sharpness;
    const shortL = R * (opts.shortMul || 2.65) * breathSpike * sharpness;
    ctx.save();
    ctx.globalAlpha *= 0.72 * breathGlow;
    drawOpticalNeedle(ctx, x, y, longL, Math.max(0.46, R * 0.1), rot + Math.PI / 2, "rgba(255,255,255,0.78)", pal.mid);
    drawOpticalNeedle(ctx, x, y, shortL, Math.max(0.42, R * 0.085), rot, "rgba(255,255,255,0.78)", pal.mid);
    if (opts.diag || R >= 3.6) {
      const diagScale = opts.diag ? 0.66 : 0.48;
      drawOpticalNeedle(ctx, x, y, shortL * diagScale, Math.max(0.32, R * 0.06), rot + Math.PI / 4, "rgba(255,255,255,0.62)", pal.outer);
      drawOpticalNeedle(ctx, x, y, shortL * diagScale, Math.max(0.32, R * 0.06), rot - Math.PI / 4, "rgba(255,255,255,0.62)", pal.outer);
    }
    ctx.restore();
  }

  // 5. Whisper-Soft Concave Star Heart
  const sg = ctx.createRadialGradient(x, y, 0, x, y, R * 1.05);
  sg.addColorStop(0, "rgba(255,255,255,0.52)");
  sg.addColorStop(0.45, pal.hex);
  sg.addColorStop(1, "rgba(255,255,255,0)");
  ctx.save();
  ctx.globalAlpha *= 0.38 * breathCore;
  ctx.fillStyle = sg;
  pathConcave4(ctx, x, y, R * 1.05 * breathSpike, R * 0.78 * breathSpike, R * 0.14, rot);
  ctx.fill();
  ctx.restore();

  // 6. Delicate Pinpoint Micro-Core (breathing smoothly, never blinding)
  ctx.save();
  ctx.globalAlpha *= 0.58 * breathCore;
  ctx.fillStyle = "#FFFFFF";
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0.45, R * 0.095), 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.restore();
}

function drawGlowingCenterCore(
  ctx: CanvasRenderingContext2D,
  p: Projected3D,
  t: number,
  isDay: boolean,
) {
  const R = 16 * p.scale;
  const coreBreath = 0.55 + 0.45 * Math.sin(t * 1.1);
  const outerR = R * 4.2 * (0.88 + 0.18 * coreBreath);

  ctx.save();
  ctx.globalCompositeOperation = "lighter";

  const g1 = ctx.createRadialGradient(p.sx, p.sy, 0, p.sx, p.sy, outerR);
  if (isDay) {
    g1.addColorStop(0, `rgba(255, 253, 246, ${0.44 * coreBreath})`);
    g1.addColorStop(0.32, `rgba(248, 238, 216, ${0.18 * coreBreath})`);
    g1.addColorStop(1, "rgba(255, 255, 255, 0)");
  } else {
    g1.addColorStop(0, `rgba(255, 248, 232, ${0.26 * coreBreath})`);
    g1.addColorStop(0.28, `rgba(222, 208, 182, ${0.11 * coreBreath})`);
    g1.addColorStop(0.62, "rgba(162, 184, 218, 0.035)");
    g1.addColorStop(1, "rgba(0, 0, 0, 0)");
  }
  ctx.fillStyle = g1;
  ctx.beginPath();
  ctx.arc(p.sx, p.sy, outerR, 0, Math.PI * 2);
  ctx.fill();

  const ringCol = `rgba(250, 242, 226, ${0.26 + 0.24 * coreBreath})`;
  for (const [rx, ry, rot] of [
    [R * 1.45, R * 0.58, t * 0.45],
    [R * 1.25, R * 0.52, -t * 0.38 + 1.05],
  ]) {
    ctx.save();
    ctx.translate(p.sx, p.sy);
    ctx.rotate(rot);
    ctx.strokeStyle = ringCol;
    ctx.lineWidth = 0.85;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  const needleCol = `rgba(255, 250, 238, ${0.42 + 0.32 * coreBreath})`;
  drawOpticalNeedle(ctx, p.sx, p.sy, R * 3.2 * (0.82 + 0.28 * coreBreath), 1.0, 0, "rgba(255,255,255,0.75)", needleCol);
  drawOpticalNeedle(ctx, p.sx, p.sy, R * 2.1 * (0.82 + 0.28 * coreBreath), 0.85, Math.PI / 2, "rgba(255,255,255,0.75)", needleCol);

  const coreG = ctx.createRadialGradient(p.sx, p.sy, 0, p.sx, p.sy, R * 0.72);
  coreG.addColorStop(0, `rgba(255, 255, 255, ${0.55 + 0.35 * coreBreath})`);
  coreG.addColorStop(0.42, `rgba(255, 244, 220, ${0.45 * coreBreath})`);
  coreG.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = coreG;
  ctx.beginPath();
  ctx.arc(p.sx, p.sy, R * 0.72, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

export interface StarSeaCanvasProps {
  theme: PalaceTheme;
  plates: PalacePlate[];
  impressions?: PalaceImpression[];
  calendarAnchors?: PalaceCalendarAnchor[];
  states: PalaceStateItem[];
  boxes: PalaceEventBox[];
  nodes: PalaceNode[];
  tensions: PalaceTensionItem[];
  dailies: PalaceDaily[];
  communities: PalaceCommunity[];
  onSavePlate: (plate: PalacePlate) => Promise<void>;
  onSaveImpression?: (item: PalaceImpression) => Promise<void>;
  onDeleteImpression?: (id: string) => Promise<void>;
  onSaveAnchor?: (item: PalaceCalendarAnchor) => Promise<void>;
  onDeleteAnchor?: (id: string) => Promise<void>;
  onSaveState: (item: PalaceStateItem) => Promise<void>;
  onDeleteState: (id: string) => Promise<void>;
  onSaveBox: (box: PalaceEventBox) => Promise<void>;
  onDeleteBox: (id: string) => Promise<void>;
  onSaveNode: (node: PalaceNode) => Promise<void>;
  onDeleteNode: (id: string) => Promise<void>;
  onSaveTension: (item: PalaceTensionItem) => Promise<void>;
  onDeleteTension: (id: string) => Promise<void>;
  onDeleteDaily: (id: string) => Promise<void>;
  onOpenAddModal: () => void;
}

export function StarSeaCanvas({
  theme,
  plates,
  impressions = [],
  calendarAnchors = [],
  states,
  boxes,
  nodes,
  tensions,
  dailies,
  communities,
  onSavePlate,
  onSaveImpression,
  onDeleteImpression,
  onSaveAnchor,
  onDeleteAnchor,
  onSaveState,
  onDeleteState,
  onSaveBox,
  onDeleteBox,
  onSaveNode,
  onDeleteNode,
  onSaveTension,
  onDeleteTension,
  onDeleteDaily,
  onOpenAddModal,
}: StarSeaCanvasProps) {
  const isDay = theme === "day";
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const [autoSpin, setAutoSpin] = useState<boolean>(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [showLabels, setShowLabels] = useState<boolean>(true);
  const [showArchived, setShowArchived] = useState<boolean>(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeLayers, setActiveLayers] = useState<Record<StarLayerKey, boolean>>({
    plate: true,
    impression: true,
    anchor: true,
    state: true,
    box: true,
    tension: true,
    daily: true,
  });

  // Inline inspector edit & delete confirm state
  const [isEditing, setIsEditing] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);

  const [editTitle, setEditTitle] = useState<string>("");
  const [editBody, setEditBody] = useState<string>("");
  const [editEntities, setEditEntities] = useState<string>("");
  const [editAffects, setEditAffects] = useState<string>("");
  const [editKeywords, setEditKeywords] = useState<string>("");
  const [editValidUntil, setEditValidUntil] = useState<string>("");
  const [editStatus, setEditStatus] = useState<string>("");
  const [editPlateLines, setEditPlateLines] = useState<string>("");

  // Mutable 3D animation & camera refs for smooth 60fps loop
  const dustRef = useRef<DustStar3D[] | null>(null);
  if (!dustRef.current) dustRef.current = createDust3D();
  const nebulaRef = useRef<NebulaPuff3D[] | null>(null);
  if (!nebulaRef.current) nebulaRef.current = createNebula3D();

  const camRef = useRef<{
    yaw: number;
    pitch: number;
    velYaw: number;
    velPitch: number;
    targetYaw: number | null;
    targetPitch: number | null;
    zoom: number;
    targetZoom: number;
    fov: number;
    dist: number;
  }>({
    yaw: -0.28,
    pitch: 0.2,
    velYaw: 0,
    velPitch: 0,
    targetYaw: null,
    targetPitch: null,
    zoom: 1.0,
    targetZoom: 1.0,
    fov: 540,
    dist: 560,
  });

  const dragRef = useRef<{ active: boolean; lastSx: number; lastSy: number }>({
    active: false,
    lastSx: 0,
    lastSy: 0,
  });
  const pointersRef = useRef<Map<number, { sx: number; sy: number }>>(new Map());
  const pinchRef = useRef<{ dist: number; startZoom: number } | null>(null);
  const movedRef = useRef(false);
  const sizeRef = useRef({ W: 680, H: 440 });
  const timeRef = useRef(0);
  const starsRef = useRef<CanvasStar[]>([]);
  const edgesRef = useRef<CanvasEdge[]>([]);
  const bgCacheRef = useRef<{
    canvas: HTMLCanvasElement;
    W: number;
    H: number;
    dpr: number;
    isDay: boolean;
  } | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const autoSpinRef = useRef<boolean>(true);
  const isDayRef = useRef<boolean>(isDay);
  const showLabelsRef = useRef<boolean>(true);

  useEffect(() => {
    autoSpinRef.current = autoSpin;
  }, [autoSpin]);

  useEffect(() => {
    isDayRef.current = isDay;
  }, [isDay]);

  useEffect(() => {
    showLabelsRef.current = showLabels;
  }, [showLabels]);

  // Build real constellation stars & edges from Memory Palace data (supports 100+ stars smoothly!)
  const { builtStars, builtEdges } = useMemo(() => {
    const stars: CanvasStar[] = [];
    const edges: CanvasEdge[] = [];

    const visiblePlates = activeLayers.plate ? plates.filter((p) => p.entries.length > 0) : [];
    const existingImpIds = new Set(impressions.map((i) => i.id));
    const visibleImpressions = activeLayers.impression
      ? impressions
          .filter((i) => {
            if (!i.summary.trim()) return false;
            const isFolded = Boolean(
              i.granularity !== "year" && i.foldedIntoId && existingImpIds.has(i.foldedIntoId),
            );
            return showArchived || !isFolded;
          })
          .slice(0, 36)
      : [];
    const visibleAnchors = activeLayers.anchor ? calendarAnchors.slice(0, 24) : [];
    const activeOrRecentStates = activeLayers.state
      ? states.filter((s) => s.status === "active").slice(0, 24)
      : [];
    const sortedBoxes = [...boxes].sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      return b.lastActiveAt.localeCompare(a.lastActiveAt);
    });
    const visibleBoxes = activeLayers.box
      ? sortedBoxes.filter((b) => showArchived || b.status !== "dormant").slice(0, 80)
      : [];
    const boxIdSet = new Set(boxes.map((b) => b.id));
    const orphanNodes = activeLayers.box
      ? nodes
          .filter((n) => {
            const isArchivedNode = n.tags.includes("核心归档") || !n.boxId;
            if (!n.boxId || !boxIdSet.has(n.boxId)) {
              if (!showArchived && n.tags.includes("核心归档")) return false;
              return isArchivedNode;
            }
            return false;
          })
          .slice(0, showArchived ? 60 : 30)
      : [];
    const visibleTensions = activeLayers.tension
      ? tensions.filter((t) => t.status === "active").slice(0, 24)
      : [];
    const visibleDailies = activeLayers.daily ? dailies.slice(0, 30) : [];

    // 1. Plates
    visiblePlates.forEach((p, idx) => {
      const c3 = computeSphereCoord3D("plate", idx, visiblePlates.length, p.id);
      const h = hashSeed(p.id);
      stars.push({
        id: `plate:${p.id}`,
        layer: "plate",
        kind: "plate",
        title: ROOM_TITLES[p.room] || `铭牌 · ${p.room}`,
        subtitle: `常驻基石（${p.entries.length} 条认知）`,
        body: p.entries.map((e) => `· ${e.text}`).join("\n"),
        dateLabel: p.updatedAt?.slice(0, 10),
        r: 5.4,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.12,
        entities: p.entries.map((e) => e.text).slice(0, 5),
        rawPlate: p,
      });
    });

    // 1b. Time-Ladder Impressions
    const granLabelMap: Record<PalaceImpression["granularity"], string> = {
      year: "年度印象",
      half_year: "半年度印象",
      quarter: "季度印象",
      month: "月度印象",
    };
    visibleImpressions.forEach((imp, idx) => {
      const c3 = computeSphereCoord3D("impression", idx, visibleImpressions.length, imp.id);
      const h = hashSeed(imp.id);
      const isFolded = Boolean(
        imp.granularity !== "year" && imp.foldedIntoId && existingImpIds.has(imp.foldedIntoId),
      );
      const isAnnual = imp.granularity === "year";
      const periodShort = `${imp.periodStart.slice(0, 7)}~${imp.periodEnd.slice(0, 7)}`;
      stars.push({
        id: `impression:${imp.id}`,
        layer: "impression",
        kind: "impression",
        title: `${granLabelMap[imp.granularity]} · ${imp.emotionalTone || periodShort}`,
        subtitle: `${imp.periodStart} ~ ${imp.periodEnd}（${
          isAnnual
            ? "常驻核心 · 预算豁免"
            : isFolded
              ? "已折叠底稿 · 点击点亮"
              : "当前直注核心"
        }）`,
        body:
          imp.majorSwings.length > 0
            ? `${imp.summary}\n\n情绪起伏：${imp.majorSwings.join(" · ")}`
            : imp.summary,
        dateLabel: imp.periodEnd,
        dormant: isFolded,
        isAnnual,
        r: isFolded ? 2.4 : isAnnual ? 5.5 : imp.granularity === "half_year" ? 4.9 : 4.4,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.14,
        entities: imp.majorSwings,
        rawImpression: imp,
      });
    });

    // 1c. Calendar Anchors
    visibleAnchors.forEach((anch, idx) => {
      const c3 = computeSphereCoord3D("anchor", idx, visibleAnchors.length, anch.id);
      const h = hashSeed(anch.id);
      stars.push({
        id: `anchor:${anch.id}`,
        layer: "anchor",
        kind: "anchor",
        title: `纪念 · ${anch.monthDay} ${anch.title}`,
        subtitle:
          anch.stickyTurnsLeft > 0
            ? `日历锚点（对话展开保持中 · 余 ${anch.stickyTurnsLeft} 轮）`
            : "日历循环锚点（平时紧凑索引 · 临近或提及展开）",
        body: anch.summary,
        dateLabel: anch.monthDay,
        r: 4.5,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.16,
        entities: [anch.monthDay, anch.title],
        rawAnchor: anch,
      });
    });

    // 2. Active Temporal States
    activeOrRecentStates.forEach((s, idx) => {
      const c3 = computeSphereCoord3D("state", idx, activeOrRecentStates.length, s.id);
      const h = hashSeed(s.id);
      const until = s.validUntil ? `至 ${s.validUntil.slice(0, 10)}` : "长期直到解除";
      stars.push({
        id: `state:${s.id}`,
        layer: "state",
        kind: "state",
        title: `状态 · ${s.entity}`,
        subtitle: `时效约束（${STATE_STATUS_LABEL[s.status]} · ${until}）`,
        body: s.state,
        dateLabel: s.validUntil ? s.validUntil.slice(0, 10) : s.validFrom.slice(0, 10),
        r: 4.8,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.2,
        entities: [s.entity, ...s.affects, ...s.triggerKeywords],
        rawState: s,
      });
    });

    // 3. EventBoxes (+ child nodes)
    const nodesByBox = new Map<string, PalaceNode[]>();
    for (const n of nodes) {
      if (!n.boxId) continue;
      const arr = nodesByBox.get(n.boxId) || [];
      arr.push(n);
      nodesByBox.set(n.boxId, arr);
    }

    visibleBoxes.forEach((b, idx) => {
      const c3 = computeSphereCoord3D("box", idx, visibleBoxes.length, b.id);
      const h = hashSeed(b.id);
      const childNodes = (nodesByBox.get(b.id) || []).sort((a, c) =>
        c.timestamp.localeCompare(a.timestamp),
      );
      const isDormant = b.status === "dormant";
      stars.push({
        id: `box:${b.id}`,
        layer: "box",
        kind: "box",
        title: `事件盒 · ${b.title}`,
        subtitle: `主星团（${b.nodeIds.length} 片段 · ${isDormant ? "休眠归档" : "活跃"}）`,
        body: b.summary,
        dateLabel: b.lastActiveAt?.slice(0, 10),
        dormant: isDormant,
        r: isDormant ? 2.4 : Math.min(5.6, 4.4 + Math.sqrt(Math.max(1, b.nodeIds.length)) * 0.35),
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.15,
        entities: [...b.entities, ...b.tags],
        rawBox: b,
        rawBoxNodes: childNodes,
      });
    });

    // 3b. Orphan / Archived Nodes
    orphanNodes.forEach((n, idx) => {
      const c3 = computeSphereCoord3D("orphan_node", idx, orphanNodes.length, n.id);
      const h = hashSeed(n.id);
      const isArchived = n.tags.includes("核心归档");
      stars.push({
        id: `node:${n.id}`,
        layer: "box",
        kind: "orphan_node",
        title: `${isArchived ? "归档" : "片段"} · ${n.entities[0] || n.tags[1] || n.date}`,
        subtitle: `${isArchived ? "已归档记忆（点击点亮）" : "独立记忆片段"} · 重要度 ${Math.round(
          n.importanceScore * 100,
        )}%`,
        body: n.content,
        dateLabel: n.date,
        dormant: isArchived,
        r: isArchived ? 2.2 : 3.6,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.14,
        entities: [...n.entities, ...n.tags, ...n.keywords],
        rawNode: n,
      });
    });

    // 4. Tensions (Attic worries & Windowsill hopes)
    const worries = visibleTensions.filter((t) => t.kind === "attic");
    const hopes = visibleTensions.filter((t) => t.kind === "windowsill");
    worries.forEach((t, idx) => {
      const c3 = computeSphereCoord3D("worry", idx, worries.length, t.id);
      const h = hashSeed(t.id);
      stars.push({
        id: `tension:${t.id}`,
        layer: "tension",
        kind: "worry",
        title: `阁楼 · ${t.content.slice(0, 14)}${t.content.length > 14 ? "…" : ""}`,
        subtitle: `未落牵挂（强度 ${Math.round(t.intensity * 100)}% · ${TENSION_STATUS_LABEL[t.status]}）`,
        body: t.content,
        dateLabel: t.createdAt?.slice(0, 10),
        r: 3.8,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.16,
        entities: t.relatedEntities,
        rawTension: t,
      });
    });
    hopes.forEach((t, idx) => {
      const c3 = computeSphereCoord3D("hope", idx, hopes.length, t.id);
      const h = hashSeed(t.id);
      stars.push({
        id: `tension:${t.id}`,
        layer: "tension",
        kind: "hope",
        title: `窗台 · ${t.content.slice(0, 14)}${t.content.length > 14 ? "…" : ""}`,
        subtitle: `美好期盼（强度 ${Math.round(t.intensity * 100)}% · ${TENSION_STATUS_LABEL[t.status]}）`,
        body: t.content,
        dateLabel: t.createdAt?.slice(0, 10),
        r: 3.9,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.16,
        entities: t.relatedEntities,
        rawTension: t,
      });
    });

    // 5. Recent Dailies
    visibleDailies.forEach((d, idx) => {
      const c3 = computeSphereCoord3D("daily", idx, visibleDailies.length, d.id);
      const h = hashSeed(d.id);
      stars.push({
        id: `daily:${d.id}`,
        layer: "daily",
        kind: "daily",
        title: `日记 · ${d.date}`,
        subtitle: "每日第一人称时间弧节点",
        body: d.content,
        dateLabel: d.date,
        r: 3.2,
        ...c3,
        seed: (h % 100) / 10,
        rotDrift: (h % 2 === 0 ? 1 : -1) * 0.12,
        entities: [],
        rawDaily: d,
      });
    });

    // Build typed Constellation Edges (deduplicated)
    const edgeKeys = new Set<string>();
    const addEdge = (a: string, b: string, kind: PalaceLinkType, note?: string) => {
      if (a === b) return;
      const pair = a < b ? `${a}|${b}|${kind}` : `${b}|${a}|${kind}`;
      if (edgeKeys.has(pair)) return;
      edgeKeys.add(pair);
      edges.push({ a, b, kind, note });
    };

    const starById = new Map(stars.map((s) => [s.id, s]));
    const activeStates = activeOrRecentStates;

    if (activeStates.length > 0) {
      for (const st of stars) {
        if (st.kind === "state" || st.kind === "daily") continue;
        const candidateText = `${st.title} ${st.body} ${st.entities.join(" ")}`;
        const hits = findAffectingActiveStates(activeStates, candidateText);
        for (const h of hits) {
          const sStarId = `state:${h.id}`;
          if (!starById.has(sStarId)) continue;
          const isPlateOrHope = st.kind === "plate" || st.kind === "hope";
          addEdge(
            sStarId,
            st.id,
            isPlateOrHope ? "conflict" : "causal",
            isPlateOrHope ? `时效约束提醒：${h.entity}` : `触发自状态：${h.entity}`,
          );
        }
      }
    }

    const nodeIdToStarId = new Map<string, string>();
    for (const n of nodes) {
      if (n.boxId && starById.has(`box:${n.boxId}`)) {
        nodeIdToStarId.set(n.id, `box:${n.boxId}`);
      } else if (starById.has(`node:${n.id}`)) {
        nodeIdToStarId.set(n.id, `node:${n.id}`);
      }
    }
    for (const n of nodes) {
      const fromId = nodeIdToStarId.get(n.id);
      if (!fromId) continue;
      for (const lnk of n.links || []) {
        const toId = nodeIdToStarId.get(lnk.targetId);
        if (toId && fromId !== toId) {
          addEdge(fromId, toId, lnk.type, lnk.note);
        }
      }
    }

    for (const comm of communities) {
      const inStars = comm.boxIds
        .map((bid) => `box:${bid}`)
        .filter((sid) => starById.has(sid));
      for (let i = 0; i < inStars.length - 1; i += 1) {
        addEdge(inStars[i], inStars[i + 1], "emotional", `主题群落 · ${comm.title}`);
      }
    }

    const starsWithEntities = stars.filter(
      (s) => s.entities.length > 0 && s.kind !== "daily" && s.kind !== "plate",
    );
    for (let i = 0; i < starsWithEntities.length; i += 1) {
      const a = starsWithEntities[i];
      const setA = new Set(
        a.entities.map((e) => e.trim().toLowerCase()).filter((e) => e.length >= 2),
      );
      if (setA.size === 0) continue;
      let linkCount = 0;
      for (let j = i + 1; j < starsWithEntities.length && linkCount < 3; j += 1) {
        const b = starsWithEntities[j];
        const shared = b.entities.find((e) => setA.has(e.trim().toLowerCase()));
        if (shared) {
          addEdge(a.id, b.id, "entity", `共同线索 · ${shared}`);
          linkCount += 1;
        }
      }
    }

    for (const d of visibleDailies) {
      const dStarId = `daily:${d.id}`;
      const matchBoxIds = new Set(
        nodes.filter((n) => n.date === d.date && n.boxId).map((n) => `box:${n.boxId}`),
      );
      for (const bid of matchBoxIds) {
        if (starById.has(bid)) addEdge(bid, dStarId, "temporal", `${d.date} 纳入日记`);
      }
    }

    const activeImpStars = stars.filter((s) => s.kind === "impression" && !s.dormant);
    for (let i = 0; i < activeImpStars.length - 1; i += 1) {
      addEdge(activeImpStars[i].id, activeImpStars[i + 1].id, "temporal", "岁月脉络");
    }
    const bondPlateStar =
      stars.find((s) => s.rawPlate?.room === "bond") ?? stars.find((s) => s.kind === "plate");
    if (bondPlateStar) {
      for (const aStar of stars.filter((s) => s.kind === "anchor")) {
        addEdge(aStar.id, bondPlateStar.id, "emotional", `纪念锚点 · ${aStar.dateLabel || ""}`);
      }
    }

    return { builtStars: stars, builtEdges: edges };
  }, [
    activeLayers,
    boxes,
    calendarAnchors,
    communities,
    dailies,
    impressions,
    nodes,
    plates,
    showArchived,
    states,
    tensions,
  ]);

  useEffect(() => {
    starsRef.current = builtStars;
    edgesRef.current = builtEdges;
    if (selectedId && !builtStars.some((s) => s.id === selectedId)) {
      setSelectedId(null);
      selectedIdRef.current = null;
    }
  }, [builtEdges, builtStars, selectedId]);

  const selectedStar = useMemo(
    () => builtStars.find((s) => s.id === selectedId) || null,
    [builtStars, selectedId],
  );

  const connectedEdges = useMemo(() => {
    if (!selectedId) return [];
    const starMap = new Map(builtStars.map((s) => [s.id, s]));
    return builtEdges
      .filter((e) => e.a === selectedId || e.b === selectedId)
      .map((e) => {
        const peerId = e.a === selectedId ? e.b : e.a;
        const peer = starMap.get(peerId);
        return peer ? { edge: e, peer } : null;
      })
      .filter((x): x is { edge: CanvasEdge; peer: CanvasStar } => Boolean(x));
  }, [builtEdges, builtStars, selectedId]);

  const focusStar = useCallback((star: CanvasStar) => {
    setSelectedId(star.id);
    selectedIdRef.current = star.id;
    setIsEditing(false);
    setConfirmDelete(false);
    // Smoothly 3D-rotate the celestial sphere so this star glides straight to the front focal plane!
    const cam = camRef.current;
    cam.targetYaw = Math.atan2(star.wx, -star.wz);
    const horiz = Math.hypot(star.wx, star.wz);
    cam.targetPitch = Math.max(-0.88, Math.min(0.88, Math.atan2(-star.wy, horiz)));
    cam.targetZoom = Math.max(cam.targetZoom, 1.28);
  }, []);

  const clearFocus = useCallback(() => {
    setSelectedId(null);
    selectedIdRef.current = null;
    setIsEditing(false);
    setConfirmDelete(false);
    camRef.current.targetYaw = null;
    camRef.current.targetPitch = null;
    camRef.current.targetZoom = 1.0;
  }, []);

  const adjustZoom = useCallback((delta: number) => {
    camRef.current.targetZoom = Math.max(0.65, Math.min(2.4, camRef.current.targetZoom + delta));
  }, []);

  const enterFullscreenPanorama = useCallback(() => {
    clearFocus();
    setIsFullscreen(true);
  }, [clearFocus]);

  const exitFullscreenPanorama = useCallback(() => {
    setIsFullscreen(false);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    if (isFullscreen) {
      root.setAttribute("data-palace-fullscreen", "1");
    } else {
      root.removeAttribute("data-palace-fullscreen");
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && isFullscreen) exitFullscreenPanorama();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      root.removeAttribute("data-palace-fullscreen");
    };
  }, [exitFullscreenPanorama, isFullscreen]);

  // Helper: project a 3D world point (wx, wy, wz) onto 2D screen using live 3D camera
  const projectPoint = useCallback((wx: number, wy: number, wz: number): Projected3D => {
    const { W, H } = sizeRef.current;
    const S = Math.min(W * 0.36, H * 0.54);
    const cam = camRef.current;
    const X = wx * S;
    const Y = wy * S;
    const Z = wz * S;
    const cosY = Math.cos(cam.yaw);
    const sinY = Math.sin(cam.yaw);
    const cosX = Math.cos(cam.pitch);
    const sinX = Math.sin(cam.pitch);
    const x1 = X * cosY + Z * sinY;
    const z1 = -X * sinY + Z * cosY;
    const y2 = Y * cosX - z1 * sinX;
    const z2 = Y * sinX + z1 * cosX;
    const dist = cam.dist / cam.zoom + z2;
    const scale = cam.fov / Math.max(85, dist);
    const depthNorm = Math.max(0, Math.min(1, (z2 / Math.max(1, S) + 1.05) / 2.1));
    return {
      sx: W * 0.5 + x1 * scale,
      sy: H * 0.5 + y2 * scale,
      z2,
      scale,
      depthNorm,
    };
  }, []);

  // Main 60fps 3D Celestial & Glowing Horology Render Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      const W = Math.max(300, rect.width);
      const H = Math.max(300, rect.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      sizeRef.current = { W, H };
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const drawGlowing3DRings = (t: number, dayNow: boolean, pass: "back" | "front") => {
      for (const rg of GLOWING_RINGS) {
        const spin = t * rg.speed;
        const glowRgb = dayNow
          ? rg.tone === "champagne"
            ? "246, 238, 222"
            : "226, 234, 244"
          : rg.tone === "champagne"
            ? "220, 210, 192"
            : "182, 196, 214";
        const coreRgb = dayNow
          ? "255, 253, 248"
          : rg.tone === "champagne"
            ? "252, 247, 236"
            : "236, 243, 252";
        const baseAlpha = pass === "front" ? (dayNow ? 0.66 : 0.48) : dayNow ? 0.22 : 0.15;

        ctx.save();
        ctx.globalCompositeOperation = "lighter";

        const strokeSubpath = (isCompanion: boolean) => {
          for (let i = 0; i < rg.steps; i += 1) {
            if (rg.profile === "segmented" && i % 6 === 5) continue;
            const th0 = (i / rg.steps) * Math.PI * 2;
            const th1 = ((i + 1) / rg.steps) * Math.PI * 2;
            const r0 = isCompanion
              ? rg.rad - rg.companionGap
              : mechanicalRadius(th0, rg.rad, rg.profile, rg.teeth, rg.toothH);
            const r1 = isCompanion
              ? rg.rad - rg.companionGap
              : mechanicalRadius(th1, rg.rad, rg.profile, rg.teeth, rg.toothH);

            const w0 = ring3DCoord(th0, r0, rg.tiltX, rg.tiltZ, spin);
            const w1 = ring3DCoord(th1, r1, rg.tiltX, rg.tiltZ, spin);
            const p0 = projectPoint(w0.x, w0.y, w0.z);
            const p1 = projectPoint(w1.x, w1.y, w1.z);
            const midZ = (p0.z2 + p1.z2) * 0.5;
            if (pass === "back" && midZ <= 0) continue;
            if (pass === "front" && midZ > 0) continue;

            const shimmerWave = 0.82 + 0.28 * Math.sin(th0 * 2 - t * 1.6);
            const a = baseAlpha * (isCompanion ? 0.78 : 1) * shimmerWave;
            const sc = (p0.scale + p1.scale) * 0.5;

            // Wide soft bloom halo
            ctx.strokeStyle = `rgba(${glowRgb}, ${a * 0.25})`;
            ctx.lineWidth = (isCompanion ? 3.1 : 4.1) * sc;
            ctx.beginPath();
            ctx.moveTo(p0.sx, p0.sy);
            ctx.lineTo(p1.sx, p1.sy);
            ctx.stroke();

            // Crisp glowing filament core
            ctx.strokeStyle = `rgba(${coreRgb}, ${Math.min(0.95, a * 1.12)})`;
            ctx.lineWidth = (isCompanion ? 0.72 : 0.92) * sc;
            ctx.beginPath();
            ctx.moveTo(p0.sx, p0.sy);
            ctx.lineTo(p1.sx, p1.sy);
            ctx.stroke();

            if (!isCompanion && rg.ticks > 0 && i % Math.max(1, Math.round(rg.steps / rg.ticks)) === 0) {
              const wi = ring3DCoord(th0, rg.rad - rg.companionGap, rg.tiltX, rg.tiltZ, spin);
              const pi = projectPoint(wi.x, wi.y, wi.z);
              ctx.strokeStyle = `rgba(${coreRgb}, ${a * 0.72})`;
              ctx.lineWidth = 0.75 * sc;
              ctx.beginPath();
              ctx.moveTo(pi.sx, pi.sy);
              ctx.lineTo(p0.sx, p0.sy);
              ctx.stroke();
            }
          }
        };

        strokeSubpath(false);
        if (rg.companionGap > 0) strokeSubpath(true);
        ctx.restore();
      }
    };

    let rafId = 0;
    const draw = () => {
      timeRef.current += 0.016;
      const t = timeRef.current;
      const { W, H } = sizeRef.current;
      const cam = camRef.current;
      const stars = starsRef.current;
      const edges = edgesRef.current;
      const selId = selectedIdRef.current;
      const dayNow = isDayRef.current;
      const dustStars = dustRef.current || [];
      const nebulae = nebulaRef.current || [];

      // Smooth camera zoom & 3D orbit motion
      cam.zoom += (cam.targetZoom - cam.zoom) * 0.14;
      if (!dragRef.current.active && !pinchRef.current) {
        if (cam.targetYaw !== null && cam.targetPitch !== null) {
          let dy = cam.targetYaw - cam.yaw;
          while (dy > Math.PI) dy -= Math.PI * 2;
          while (dy < -Math.PI) dy += Math.PI * 2;
          const dp = cam.targetPitch - cam.pitch;
          cam.yaw += dy * 0.09;
          cam.pitch += dp * 0.09;
          if (Math.abs(dy) < 0.003 && Math.abs(dp) < 0.003) {
            cam.targetYaw = null;
            cam.targetPitch = null;
          }
        } else if (Math.abs(cam.velYaw) > 0.0002 || Math.abs(cam.velPitch) > 0.0002) {
          cam.yaw += cam.velYaw;
          cam.pitch = Math.max(-1.15, Math.min(1.15, cam.pitch + cam.velPitch));
          cam.velYaw *= 0.93;
          cam.velPitch *= 0.93;
        } else if (autoSpinRef.current) {
          cam.yaw += 0.0024;
          cam.pitch = 0.2 + Math.sin(t * 0.3) * 0.07;
        }
      }

      // Offscreen static radial gradient backdrop cache
      const curDpr = Math.min(window.devicePixelRatio || 1, 2);
      let cache = bgCacheRef.current;
      if (!cache || cache.W !== W || cache.H !== H || cache.dpr !== curDpr || cache.isDay !== dayNow) {
        const off = cache?.canvas ?? document.createElement("canvas");
        off.width = W * curDpr;
        off.height = H * curDpr;
        const octx = off.getContext("2d");
        if (octx) {
          octx.setTransform(curDpr, 0, 0, curDpr, 0, 0);
          const bg = octx.createRadialGradient(
            W * 0.5,
            H * 0.48,
            14,
            W * 0.5,
            H * 0.5,
            Math.max(W, H) * 0.88,
          );
          if (dayNow) {
            // 雾光灰玉 (Misty Smoky-Alabaster / Warm Pewter Jade)
            bg.addColorStop(0, "#6E6A63");
            bg.addColorStop(0.52, "#868178");
            bg.addColorStop(1, "#A39D93");
          } else {
            // Deep Celestial Abyss
            bg.addColorStop(0, "#101830");
            bg.addColorStop(0.54, "#070B16");
            bg.addColorStop(1, "#020409");
          }
          octx.fillStyle = bg;
          octx.fillRect(0, 0, W, H);
          cache = { canvas: off, W, H, dpr: curDpr, isDay: dayNow };
          bgCacheRef.current = cache;
        }
      }

      ctx.clearRect(0, 0, W, H);
      if (cache) ctx.drawImage(cache.canvas, 0, 0, W, H);

      // Night 3D Volumetric Nebula Clouds
      if (!dayNow) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        for (const nb of nebulae) {
          const np = projectPoint(nb.x, nb.y, nb.z);
          const nr = nb.r * np.scale * 1.3;
          const ng = ctx.createRadialGradient(np.sx, np.sy, 2, np.sx, np.sy, nr);
          ng.addColorStop(
            0,
            nb.tone === 0 ? "rgba(210,192,162,0.055)" : "rgba(110,142,196,0.06)",
          );
          ng.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = ng;
          ctx.beginPath();
          ctx.arc(np.sx, np.sy, nr, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      // Left (Square-Tooth Gear) & Right (Sawtooth Escape) Tilted Flanking Clock Dials
      drawFlankingClockDials(ctx, W, H, t, dayNow);

      // Back halves (z2 > 0) of the 4 Glowing Low-Saturation 3D Clock Rings
      drawGlowing3DRings(t, dayNow, "back");

      // 3D Deep-Space Stardust Field
      for (const d of dustStars) {
        const p = projectPoint(d.x, d.y, d.z);
        if (p.sx < -10 || p.sx > W + 10 || p.sy < -10 || p.sy > H + 10) continue;
        const tw = 0.55 + 0.45 * Math.sin(t * 2.0 + d.phase);
        ctx.globalAlpha = d.a * tw * 0.78 * (1.1 - p.depthNorm * 0.65);
        ctx.fillStyle = d.col;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, Math.max(0.35, d.r * p.scale), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      // Connected set for highlighting
      const connected = new Set<string>();
      if (selId) {
        connected.add(selId);
        for (const e of edges) {
          if (e.a === selId) connected.add(e.b);
          if (e.b === selId) connected.add(e.a);
        }
      }

      // Project all stars + central glowing core at (0, 0, 0) for accurate Z-sorting
      type QueueItem =
        | { isCore: true; z2: number; p: Projected3D }
        | { isCore: false; z2: number; s: CanvasStar; p: Projected3D };

      const projMap = new Map<string, { s: CanvasStar; p: Projected3D }>();
      const queue: QueueItem[] = [];

      const coreProj = projectPoint(0, 0, 0);
      queue.push({ isCore: true, z2: coreProj.z2, p: coreProj });

      for (const s of stars) {
        const p = projectPoint(s.wx, s.wy, s.wz);
        projMap.set(s.id, { s, p });
        queue.push({ isCore: false, z2: p.z2, s, p });
      }
      queue.sort((a, b) => b.z2 - a.z2);

      // 3D Geodesic Curved Constellation Filaments
      const dense = stars.length > 36;
      for (let idx = 0; idx < edges.length; idx += 1) {
        const e = edges[idx];
        const ia = projMap.get(e.a);
        const ib = projMap.get(e.b);
        if (!ia || !ib) continue;
        const hot = !selId || e.a === selId || e.b === selId;
        const avgD = (ia.p.depthNorm + ib.p.depthNorm) * 0.5;
        const alpha =
          (selId ? (hot ? 0.72 : 0.06) : dense ? 0.16 : 0.26) *
          Math.max(0.25, 1.1 - avgD * 0.75);

        const pm = projectPoint(
          (ia.s.wx + ib.s.wx) * 0.54,
          (ia.s.wy + ib.s.wy) * 0.54,
          (ia.s.wz + ib.s.wz) * 0.54,
        );

        ctx.save();
        if (e.kind === "conflict") {
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = `rgba(248, 128, 138, ${alpha * 1.15})`;
        } else if (e.kind === "entity") {
          ctx.strokeStyle = `rgba(176, 210, 242, ${alpha})`;
        } else if (e.kind === "emotional" || e.kind === "metaphor") {
          ctx.strokeStyle = `rgba(232, 198, 214, ${alpha})`;
        } else {
          ctx.strokeStyle = `rgba(232, 222, 204, ${alpha})`;
        }
        ctx.lineWidth = selId && hot ? 1.35 : 0.7;
        ctx.beginPath();
        ctx.moveTo(ia.p.sx, ia.p.sy);
        ctx.quadraticCurveTo(pm.sx, pm.sy, ib.p.sx, ib.p.sy);
        ctx.stroke();
        ctx.restore();
      }

      // Render Z-sorted Central Glowing Core + Real Optical Breathing Memory Stars
      for (const item of queue) {
        if (item.isCore) {
          drawGlowingCenterCore(ctx, item.p, t, dayNow);
          continue;
        }
        const { s, p } = item;
        const isSel = selId === s.id;
        const isConn = Boolean(selId && connected.has(s.id));
        const dim = Boolean(selId && !isConn);
        const pal = opticalStarPalette(s.dormant && isSel ? "plate" : s.kind, s.dormant && !isSel);
        const R = s.r * p.scale * (isSel ? 1.48 : 1);
        const gentleRot =
          Math.sin(t * 0.45 + s.seed) * 0.08 + (s.kind === "plate" ? 0 : t * s.rotDrift * 0.25);

        ctx.save();
        const depthAlpha = s.dormant && !isSel ? 0.42 : Math.max(0.28, 1.16 - p.depthNorm * 0.72);
        ctx.globalAlpha = dim ? 0.16 : Math.min(1, depthAlpha);

        if (s.kind === "box" && !s.dormant) {
          const subCount = Math.min(4, Math.max(2, s.rawBoxNodes?.length || 3));
          for (let k = 0; k < subCount; k += 1) {
            const sa = k * 2.399 + s.seed + t * 0.22;
            const sp = projectPoint(
              s.wx + Math.cos(sa) * 0.046,
              s.wy + Math.sin(sa * 1.3) * 0.028,
              s.wz + Math.sin(sa) * 0.046,
            );
            drawRealOpticalStar(ctx, sp.sx, sp.sy, R * 0.44, pal, sp.depthNorm, t, s.seed + k * 1.7, {
              longMul: 2.8,
              shortMul: 2.0,
              veilMul: 3.1,
            });
          }
          drawRealOpticalStar(ctx, p.sx, p.sy, R * 0.96, pal, p.depthNorm, t, s.seed, {
            longMul: 3.8,
            shortMul: 2.7,
            diag: true,
            rot: gentleRot,
          });
        } else if (s.kind === "anchor") {
          const ang = t * 0.85 + s.seed;
          const off = 0.038;
          const q1 = projectPoint(
            s.wx + Math.cos(ang) * off,
            s.wy + Math.sin(ang) * off * 0.4,
            s.wz + Math.sin(ang) * off * 0.85,
          );
          const q2 = projectPoint(
            s.wx - Math.cos(ang) * off,
            s.wy - Math.sin(ang) * off * 0.4,
            s.wz - Math.sin(ang) * off * 0.85,
          );
          drawRealOpticalStar(ctx, q1.sx, q1.sy, R * 0.82, pal, q1.depthNorm, t, s.seed, {
            longMul: 3.4,
            shortMul: 2.4,
          });
          drawRealOpticalStar(
            ctx,
            q2.sx,
            q2.sy,
            R * 0.58,
            opticalStarPalette("impression"),
            q2.depthNorm,
            t,
            s.seed + 2.0,
            { longMul: 3.0, shortMul: 2.1 },
          );
        } else {
          drawRealOpticalStar(ctx, p.sx, p.sy, R, pal, p.depthNorm, t, s.seed, {
            longMul: s.kind === "plate" ? 4.3 : s.dormant && !isSel ? 2.1 : 3.5,
            shortMul: s.kind === "plate" ? 3.0 : s.dormant && !isSel ? 1.5 : 2.45,
            diag: s.kind === "plate" || s.kind === "impression" || s.kind === "state",
            rot: gentleRot,
          });
        }

        // Smart depth-decluttered labels (always shows selected/connected, shows all when <= 36 stars or zoomed in)
        if (showLabelsRef.current) {
          const showThisLabel =
            isSel ||
            isConn ||
            (!dense && !s.dormant) ||
            (s.kind === "plate" && p.depthNorm < 0.62) ||
            ((s.kind === "impression" || s.kind === "anchor" || s.kind === "state") &&
              p.depthNorm < 0.4) ||
            (cam.zoom > 1.32 && p.depthNorm < 0.44 && !s.dormant);

          if (showThisLabel) {
            const shortLabel = s.title.length > 15 ? `${s.title.slice(0, 15)}…` : s.title;
            ctx.font = isSel
              ? "600 12px Georgia, 'Songti SC', serif"
              : s.dormant
                ? "400 10px sans-serif"
                : "500 11px sans-serif";
            ctx.textAlign = "center";
            const ly = p.sy + R * 2.0 + 11;
            if (dayNow) {
              ctx.strokeStyle = "rgba(68, 64, 58, 0.68)";
              ctx.lineWidth = 2.4;
              ctx.strokeText(shortLabel, p.sx, ly);
              ctx.fillStyle = "#FFFDF8";
            } else {
              ctx.fillStyle = isSel
                ? "#FFF8EB"
                : s.dormant
                  ? "rgba(200, 212, 232, 0.56)"
                  : "rgba(232, 225, 212, 0.84)";
            }
            ctx.fillText(shortLabel, p.sx, ly);
          }
        }
        ctx.restore();
      }

      // Front halves (z2 <= 0) of the 4 Glowing Low-Saturation 3D Clock Rings
      drawGlowing3DRings(t, dayNow, "front");

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [isFullscreen, projectPoint]);

  // 3D Hit-test (picks closest front-facing star)
  const hitTest = useCallback(
    (sx: number, sy: number): CanvasStar | null => {
      let best: CanvasStar | null = null;
      let bestScore = Infinity;
      for (const m of starsRef.current) {
        const p = projectPoint(m.wx, m.wy, m.wz);
        const d = Math.hypot(sx - p.sx, sy - p.sy);
        if (d < 24 && d + p.depthNorm * 6 < bestScore) {
          best = m;
          bestScore = d + p.depthNorm * 6;
        }
      }
      return best;
    },
    [projectPoint],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    pointersRef.current.set(e.pointerId, { sx, sy });
    e.currentTarget.setPointerCapture(e.pointerId);

    if (pointersRef.current.size >= 2) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[1].sx - pts[0].sx, pts[1].sy - pts[0].sy);
      dragRef.current.active = false;
      movedRef.current = true;
      pinchRef.current = {
        dist: Math.max(10, dist),
        startZoom: camRef.current.zoom,
      };
      return;
    }

    movedRef.current = false;
    camRef.current.targetYaw = null;
    camRef.current.targetPitch = null;
    dragRef.current = { active: true, lastSx: sx, lastSy: sy };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { sx, sy });
    }

    const cam = camRef.current;

    if (pointersRef.current.size >= 2 && pinchRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const curDist = Math.hypot(pts[1].sx - pts[0].sx, pts[1].sy - pts[0].sy);
      const scale = curDist / pinchRef.current.dist;
      const nextZoom = Math.max(0.65, Math.min(2.4, pinchRef.current.startZoom * scale));
      cam.targetZoom = nextZoom;
      cam.zoom = nextZoom;
      movedRef.current = true;
      return;
    }

    if (dragRef.current.active) {
      const dx = sx - dragRef.current.lastSx;
      const dy = sy - dragRef.current.lastSy;
      if (Math.hypot(dx, dy) > 3) movedRef.current = true;
      dragRef.current.lastSx = sx;
      dragRef.current.lastSy = sy;
      cam.velYaw = dx * 0.0065;
      cam.velPitch = dy * 0.0055;
      cam.yaw += cam.velYaw;
      cam.pitch = Math.max(-1.15, Math.min(1.15, cam.pitch + cam.velPitch));
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const wasPinch = pointersRef.current.size >= 2 || Boolean(pinchRef.current);
    pointersRef.current.delete(e.pointerId);

    if (pointersRef.current.size < 2) {
      pinchRef.current = null;
    }
    if (!movedRef.current && !wasPinch) {
      const hit = hitTest(sx, sy);
      if (hit) focusStar(hit);
      else clearFocus(); // Empty space click ONLY resets focus — NEVER adds memory!
    }
    dragRef.current.active = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    dragRef.current.active = false;
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? 0.16 : -0.16);
  };

  const startInlineEdit = () => {
    if (!selectedStar) return;
    setIsEditing(true);
    setConfirmDelete(false);
    if (selectedStar.rawPlate) {
      setEditPlateLines(selectedStar.rawPlate.entries.map((en) => en.text).join("\n"));
    } else if (selectedStar.rawState) {
      const s = selectedStar.rawState;
      setEditTitle(s.entity);
      setEditBody(s.state);
      setEditAffects(s.affects.join("、"));
      setEditKeywords(s.triggerKeywords.join("、"));
      setEditValidUntil(s.validUntil ? s.validUntil.slice(0, 10) : "");
      setEditStatus(s.status);
    } else if (selectedStar.rawBox) {
      const b = selectedStar.rawBox;
      setEditTitle(b.title);
      setEditBody(b.summary);
      setEditEntities(b.entities.join("、"));
      setEditStatus(b.status);
    } else if (selectedStar.rawNode) {
      const n = selectedStar.rawNode;
      setEditBody(n.content);
      setEditEntities(n.entities.join("、"));
    } else if (selectedStar.rawTension) {
      const tn = selectedStar.rawTension;
      setEditBody(tn.content);
      setEditEntities(tn.relatedEntities.join("、"));
      setEditStatus(tn.status);
    } else if (selectedStar.rawImpression) {
      const imp = selectedStar.rawImpression;
      setEditTitle(imp.emotionalTone);
      setEditBody(imp.summary);
    } else if (selectedStar.rawAnchor) {
      const anc = selectedStar.rawAnchor;
      setEditTitle(anc.title);
      setEditBody(anc.summary);
    }
  };

  const saveInlineEdit = async () => {
    if (!selectedStar || saving) return;
    setSaving(true);
    try {
      const splitList = (raw: string) =>
        raw
          .split(/[,，、\n]/u)
          .map((x) => x.trim())
          .filter(Boolean);

      if (selectedStar.rawPlate) {
        const lines = editPlateLines
          .split(/\n/u)
          .map((x) => x.trim())
          .filter(Boolean);
        const nowIso = new Date().toISOString();
        const prev = selectedStar.rawPlate;
        const usedIds = new Set<string>();
        await onSavePlate({
          ...prev,
          entries: lines.map((text, idx) => {
            const exact = prev.entries.find(
              (en) => !usedIds.has(en.id) && en.text.trim() === text,
            );
            const fallback =
              !exact && prev.entries[idx] && !usedIds.has(prev.entries[idx].id)
                ? prev.entries[idx]
                : undefined;
            const matched = exact ?? fallback;
            if (matched) usedIds.add(matched.id);
            return {
              id: matched?.id ?? `pplate_${prev.room}_${Date.now()}_${idx}`,
              text,
              firstLearnedAt: matched?.firstLearnedAt ?? nowIso,
              sourceCount: matched?.sourceCount ?? 1,
              updatedAt: nowIso,
              pinned: matched?.pinned,
              locked: matched?.locked,
            };
          }),
          updatedAt: nowIso,
        });
      } else if (selectedStar.rawState) {
        const s = selectedStar.rawState;
        await onSaveState({
          ...s,
          entity: editTitle.trim() || s.entity,
          state: editBody.trim() || s.state,
          affects: splitList(editAffects),
          triggerKeywords: splitList(editKeywords),
          validUntil: editValidUntil.trim() ? `${editValidUntil.trim()}T23:59:59.000Z` : null,
          status: (editStatus as PalaceStateStatus) || s.status,
          updatedAt: new Date().toISOString(),
        });
      } else if (selectedStar.rawBox) {
        const b = selectedStar.rawBox;
        await onSaveBox({
          ...b,
          title: editTitle.trim() || b.title,
          summary: editBody.trim() || b.summary,
          entities: splitList(editEntities),
          status: editStatus === "dormant" ? "dormant" : "active",
          updatedAt: new Date().toISOString(),
        });
      } else if (selectedStar.rawNode) {
        const n = selectedStar.rawNode;
        await onSaveNode({
          ...n,
          content: editBody.trim() || n.content,
          entities: splitList(editEntities),
        });
      } else if (selectedStar.rawTension) {
        const tn = selectedStar.rawTension;
        await onSaveTension({
          ...tn,
          content: editBody.trim() || tn.content,
          relatedEntities: splitList(editEntities),
          status: (editStatus as PalaceTensionStatus) || tn.status,
          updatedAt: new Date().toISOString(),
        });
      } else if (selectedStar.rawImpression && onSaveImpression) {
        const imp = selectedStar.rawImpression;
        await onSaveImpression({
          ...imp,
          emotionalTone: editTitle.trim() || imp.emotionalTone,
          summary: editBody.trim() || imp.summary,
          updatedAt: new Date().toISOString(),
        });
      } else if (selectedStar.rawAnchor && onSaveAnchor) {
        const anc = selectedStar.rawAnchor;
        await onSaveAnchor({
          ...anc,
          title: editTitle.trim() || anc.title,
          summary: editBody.trim() || anc.summary,
          updatedAt: new Date().toISOString(),
        });
      }
      setIsEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selectedStar || saving) return;
    setSaving(true);
    try {
      if (selectedStar.rawState) await onDeleteState(selectedStar.rawState.id);
      else if (selectedStar.rawBox) await onDeleteBox(selectedStar.rawBox.id);
      else if (selectedStar.rawNode) await onDeleteNode(selectedStar.rawNode.id);
      else if (selectedStar.rawTension) await onDeleteTension(selectedStar.rawTension.id);
      else if (selectedStar.rawDaily) await onDeleteDaily(selectedStar.rawDaily.id);
      else if (selectedStar.rawImpression && onDeleteImpression)
        await onDeleteImpression(selectedStar.rawImpression.id);
      else if (selectedStar.rawAnchor && onDeleteAnchor)
        await onDeleteAnchor(selectedStar.rawAnchor.id);
      clearFocus();
    } finally {
      setSaving(false);
    }
  };

  const toggleLayer = (key: StarLayerKey) => {
    setActiveLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="space-y-2.5 min-w-0 max-w-full">
      {/* Canvas Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ["plate", "铭牌"],
              ["impression", "岁月印象"],
              ["anchor", "纪念日"],
              ["state", "时效状态"],
              ["box", "事件盒网"],
              ["tension", "牵挂期盼"],
              ["daily", "日记弧"],
            ] as Array<[StarLayerKey, string]>
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => toggleLayer(k)}
              className={`mp-chip ${activeLayers[k] ? "is-active" : ""}`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAutoSpin((prev) => !prev)}
            className="mp-btn"
          >
            {autoSpin ? (
              <Orbit className="w-3.5 h-3.5" strokeWidth={1.35} />
            ) : (
              <Compass className="w-3.5 h-3.5" strokeWidth={1.35} />
            )}
            <span>{autoSpin ? "3D 自转：开" : "3D 自转：停"}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowArchived((prev) => !prev)}
            className={`mp-btn ${showArchived ? "mp-btn-primary" : ""}`}
            title="切换显示/隐藏已归档与休眠记忆星"
          >
            <History className="w-3.5 h-3.5" strokeWidth={1.35} />
            <span>{showArchived ? "归档星：显" : "归档星：隐"}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowLabels((prev) => !prev)}
            className="mp-btn"
          >
            {showLabels ? (
              <EyeOff className="w-3.5 h-3.5" strokeWidth={1.35} />
            ) : (
              <Eye className="w-3.5 h-3.5" strokeWidth={1.35} />
            )}
            <span>{showLabels ? "隐藏文字" : "显示文字"}</span>
          </button>

          <button type="button" onClick={() => adjustZoom(0.24)} className="mp-btn" title="放大">
            <Plus className="w-3.5 h-3.5" strokeWidth={1.35} />
          </button>
          <button type="button" onClick={() => adjustZoom(-0.24)} className="mp-btn" title="缩小">
            <Minus className="w-3.5 h-3.5" strokeWidth={1.35} />
          </button>
          <button type="button" onClick={enterFullscreenPanorama} className="mp-btn">
            <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.35} />
            <span>全景</span>
          </button>
        </div>
      </div>

      {/* 3D Star Sea / Glowing Horology Stage */}
      {(() => {
        const stage = (
          <div
            ref={wrapRef}
            data-theme={theme}
            className={isFullscreen ? "mp-root mp-canvas-wrap mp-canvas-fullscreen" : "mp-canvas-wrap"}
            style={isFullscreen ? { padding: 0, border: "none", borderRadius: 0 } : undefined}
          >
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
              onPointerLeave={() => {
                if (pointersRef.current.size === 0) {
                  dragRef.current.active = false;
                }
              }}
              onWheel={handleWheel}
              className="block w-full h-full select-none touch-none cursor-grab active:cursor-grabbing"
            />

            {/* Editorial Top-Left HUD */}
            <div
              className={`pointer-events-none absolute left-3.5 space-y-0.5 max-w-[48%] ${
                isFullscreen ? "mp-fs-hud-top" : "top-3"
              }`}
            >
              <div className="mp-kicker" style={isDay ? { color: "rgba(252,248,238,0.82)" } : undefined}>
                {isDay ? "HOROLOGY SANCTUM · 雾光灰玉时计" : "CELESTIAL ORRERY · 3D 发光星穹"}
              </div>
              <div className="mp-serif text-sm" style={{ color: isDay ? "#FFFDF8" : "var(--mp-ink)" }}>
                {isDay ? "雾光灰玉 · 发光钟表星仪" : "深空星仪 · 呼吸光学星海"}
              </div>
            </div>

            {/* Top-Right Star Count */}
            <div
              className={`pointer-events-none absolute right-3.5 flex items-center gap-1.5 ${
                isFullscreen ? "mp-fs-hud-top" : "top-3"
              }`}
            >
              <span className="mp-badge" style={{ background: "var(--mp-surface)" }}>
                {builtStars.length} 星 · {builtEdges.length} 脉
              </span>
            </div>

            {/* Fullscreen Bottom Floating Toolbar */}
            {isFullscreen && (
              <div
                className="mp-fs-hud-bottom absolute right-3.5 left-3.5 flex flex-wrap items-center justify-end gap-2 pointer-events-none"
                style={{ zIndex: 20 }}
              >
                <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAutoSpin((prev) => !prev)}
                    className="mp-btn py-1.5 px-3 text-xs"
                    style={{ background: "var(--mp-surface-solid)" }}
                  >
                    <Orbit className="w-3.5 h-3.5" strokeWidth={1.35} />
                    <span>{autoSpin ? "自转：开" : "自转：停"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowArchived((prev) => !prev)}
                    className={`mp-btn py-1.5 px-3 text-xs ${showArchived ? "mp-btn-primary" : ""}`}
                    style={!showArchived ? { background: "var(--mp-surface-solid)" } : undefined}
                  >
                    <History className="w-3.5 h-3.5" strokeWidth={1.35} />
                    <span>{showArchived ? "归档星：显" : "归档星：隐"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowLabels((prev) => !prev)}
                    className="mp-btn py-1.5 px-3 text-xs"
                    style={{ background: "var(--mp-surface-solid)" }}
                  >
                    {showLabels ? (
                      <EyeOff className="w-3.5 h-3.5" strokeWidth={1.35} />
                    ) : (
                      <Eye className="w-3.5 h-3.5" strokeWidth={1.35} />
                    )}
                    <span>{showLabels ? "隐藏文字" : "显示文字"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={clearFocus}
                    className="mp-btn py-1.5 px-3 text-xs"
                    style={{ background: "var(--mp-surface-solid)" }}
                  >
                    <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.35} />
                    <span>复位视角</span>
                  </button>
                  <button
                    type="button"
                    onClick={exitFullscreenPanorama}
                    className="mp-btn mp-btn-primary py-1.5 px-3 text-xs"
                  >
                    <Minimize2 className="w-3.5 h-3.5" strokeWidth={1.4} />
                    <span>退出全屏</span>
                  </button>
                </div>
              </div>
            )}

            {/* Empty Constellation Banner */}
            {builtStars.length === 0 && (
              <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center pointer-events-none">
                <div
                  className="mp-card max-w-sm space-y-2.5 pointer-events-auto"
                  style={{ backdropFilter: "blur(12px)" }}
                >
                  <div className="mp-serif text-sm">此座星宫尚无星辰</div>
                  <p className="text-xs leading-relaxed" style={{ color: "var(--mp-muted)" }}>
                    可通过上方「+ 记入星辰」手动种下记忆，或切换至「目录表格 → 一键迁移」梳理过往对话。
                  </p>
                  <div className="pt-1">
                    <button type="button" onClick={onOpenAddModal} className="mp-btn mp-btn-primary">
                      <Plus className="w-3.5 h-3.5" strokeWidth={1.4} />
                      <span>记入第一颗星辰</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Floating Translucent Inspector */}
            {selectedStar && (
              <div
                className="absolute bottom-3 left-3 right-3 sm:left-auto sm:w-96 max-h-[82%] overflow-y-auto mp-card space-y-2.5"
                style={{ backdropFilter: "blur(14px)", boxShadow: "0 10px 30px rgba(0,0,0,0.22)" }}
              >
                <div
                  className="flex items-start justify-between gap-2 pb-2"
                  style={{ borderBottom: "1px solid var(--mp-border)" }}
                >
                  <div className="min-w-0">
                    <div className="mp-serif text-sm truncate" style={{ color: "var(--mp-accent)" }}>
                      {selectedStar.title}
                    </div>
                    <div className="text-[11px]" style={{ color: "var(--mp-muted)" }}>
                      {selectedStar.subtitle}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {selectedStar.kind !== "daily" &&
                      (selectedStar.kind !== "impression" || Boolean(onSaveImpression)) &&
                      (selectedStar.kind !== "anchor" || Boolean(onSaveAnchor)) &&
                      !isEditing && (
                        <button
                          type="button"
                          onClick={startInlineEdit}
                          className="mp-btn py-1 px-2 text-[11px]"
                        >
                          <Edit3 className="w-3 h-3" strokeWidth={1.35} />
                          <span>修订</span>
                        </button>
                      )}
                    {selectedStar.kind !== "plate" &&
                      (selectedStar.kind !== "impression" || Boolean(onDeleteImpression)) &&
                      (selectedStar.kind !== "anchor" || Boolean(onDeleteAnchor)) &&
                      !isEditing &&
                      !confirmDelete && (
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(true)}
                          className="mp-btn mp-btn-danger py-1 px-2 text-[11px]"
                        >
                          <Trash2 className="w-3 h-3" strokeWidth={1.35} />
                        </button>
                      )}
                    <button
                      type="button"
                      onClick={clearFocus}
                      className="mp-btn py-1 px-1.5 text-[11px]"
                      title="收起"
                    >
                      <X className="w-3.5 h-3.5" strokeWidth={1.35} />
                    </button>
                  </div>
                </div>

                {confirmDelete && (
                  <div className="mp-subcard flex items-center justify-between gap-2 text-xs">
                    <span style={{ color: "var(--mp-conflict)" }}>确认从记忆宫殿移除此项？</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(false)}
                        className="mp-btn py-0.5 px-2 text-[11px]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={handleConfirmDelete}
                        disabled={saving}
                        className="mp-btn mp-btn-danger py-0.5 px-2 text-[11px]"
                      >
                        {saving ? "移除中" : "确认移除"}
                      </button>
                    </div>
                  </div>
                )}

                {isEditing ? (
                  <div className="space-y-2 text-xs">
                    {selectedStar.rawPlate && (
                      <div>
                        <div className="text-[11px] mb-1" style={{ color: "var(--mp-muted)" }}>
                          每行一条常驻铭牌条目（保存时保留锁定/置顶状态并同步镜像）
                        </div>
                        <textarea
                          rows={5}
                          className="mp-textarea"
                          value={editPlateLines}
                          onChange={(e) => setEditPlateLines(e.target.value)}
                        />
                      </div>
                    )}

                    {selectedStar.rawState && (
                      <>
                        <input
                          className="mp-input"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          placeholder="受约束对象"
                        />
                        <textarea
                          rows={3}
                          className="mp-textarea"
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                          placeholder="当前现状描述"
                        />
                        <input
                          className="mp-input"
                          value={editAffects}
                          onChange={(e) => setEditAffects(e.target.value)}
                          placeholder="影响范围（顿号分隔，如：土豆粉、晚饭推荐）"
                        />
                        <input
                          className="mp-input"
                          value={editKeywords}
                          onChange={(e) => setEditKeywords(e.target.value)}
                          placeholder="触发关键词（顿号分隔）"
                        />
                        <div className="grid grid-cols-2 gap-1.5">
                          <input
                            type="date"
                            className="mp-input"
                            value={editValidUntil}
                            onChange={(e) => setEditValidUntil(e.target.value)}
                          />
                          <select
                            className="mp-select"
                            value={editStatus}
                            onChange={(e) => setEditStatus(e.target.value)}
                          >
                            <option value="active">生效中</option>
                            <option value="suspended">已暂停</option>
                            <option value="expired">已到期</option>
                          </select>
                        </div>
                      </>
                    )}

                    {selectedStar.rawBox && (
                      <>
                        <input
                          className="mp-input"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          placeholder="事件盒标题"
                        />
                        <textarea
                          rows={4}
                          className="mp-textarea"
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                          placeholder="核心故事摘要"
                        />
                        <input
                          className="mp-input"
                          value={editEntities}
                          onChange={(e) => setEditEntities(e.target.value)}
                          placeholder="关联实体（顿号分隔）"
                        />
                        <select
                          className="mp-select"
                          value={editStatus}
                          onChange={(e) => setEditStatus(e.target.value)}
                        >
                          <option value="active">活跃星团</option>
                          <option value="dormant">休眠档案</option>
                        </select>
                      </>
                    )}

                    {(selectedStar.rawNode || selectedStar.rawTension) && (
                      <>
                        <textarea
                          rows={3}
                          className="mp-textarea"
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                        />
                        <input
                          className="mp-input"
                          value={editEntities}
                          onChange={(e) => setEditEntities(e.target.value)}
                          placeholder="关联实体（顿号分隔）"
                        />
                        {selectedStar.rawTension && (
                          <select
                            className="mp-select"
                            value={editStatus}
                            onChange={(e) => setEditStatus(e.target.value)}
                          >
                            <option value="active">进行中</option>
                            <option value="resolved">已释怀</option>
                            <option value="fulfilled">已实现</option>
                            <option value="disappointed">已落空</option>
                            <option value="faded">已淡去</option>
                          </select>
                        )}
                      </>
                    )}

                    {(selectedStar.rawImpression || selectedStar.rawAnchor) && (
                      <>
                        <input
                          className="mp-input"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          placeholder={selectedStar.rawImpression ? "情绪滤镜底色" : "纪念日名称"}
                        />
                        <textarea
                          rows={4}
                          className="mp-textarea"
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                          placeholder={selectedStar.rawImpression ? "这段时期的温柔回忆印象" : "纪念日回忆经过"}
                        />
                      </>
                    )}

                    <div className="flex justify-end gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => setIsEditing(false)}
                        className="mp-btn py-1 px-2.5"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={saveInlineEdit}
                        disabled={saving}
                        className="mp-btn mp-btn-primary py-1 px-2.5"
                      >
                        <Check className="w-3.5 h-3.5" strokeWidth={1.5} />
                        <span>{saving ? "保存中" : "保存修订"}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="text-xs leading-relaxed whitespace-pre-wrap">
                      {selectedStar.body}
                    </div>

                    {selectedStar.entities.length > 0 && selectedStar.kind !== "plate" && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {selectedStar.entities.slice(0, 8).map((ent) => (
                          <span key={ent} className="mp-badge">
                            {ent}
                          </span>
                        ))}
                      </div>
                    )}

                    {selectedStar.rawBoxNodes && selectedStar.rawBoxNodes.length > 0 && (
                      <div className="pt-1 space-y-1">
                        <div className="text-[11px]" style={{ color: "var(--mp-muted)" }}>
                          盒内片段（{selectedStar.rawBoxNodes.length}）
                        </div>
                        <div className="space-y-1 max-h-28 overflow-y-auto pr-0.5">
                          {selectedStar.rawBoxNodes.slice(0, 6).map((cn) => (
                            <div key={cn.id} className="mp-subcard text-[11px] leading-snug">
                              <span style={{ color: "var(--mp-accent)" }}>[{cn.date}] </span>
                              {cn.content}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {connectedEdges.length > 0 && (
                      <div
                        className="pt-1.5 space-y-1"
                        style={{ borderTop: "1px solid var(--mp-border)" }}
                      >
                        <div className="text-[11px]" style={{ color: "var(--mp-muted)" }}>
                          关联星辰（点击 3D 旋转聚焦）
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {connectedEdges.slice(0, 8).map(({ edge, peer }) => (
                            <button
                              key={`${edge.a}-${edge.b}-${edge.kind}`}
                              type="button"
                              onClick={() => focusStar(peer)}
                              className={`mp-badge cursor-pointer ${
                                edge.kind === "conflict"
                                  ? "mp-badge-conflict"
                                  : edge.kind === "causal"
                                    ? "mp-badge-accent"
                                    : ""
                              }`}
                            >
                              {edge.kind === "conflict"
                                ? "约束 · "
                                : edge.kind === "causal"
                                  ? "因果 · "
                                  : ""}
                              {peer.title.replace(/^[^·]+·\s*/u, "").slice(0, 12)}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        );
        if (isFullscreen && typeof document !== "undefined") {
          return (
            <>
              <div
                className="mp-canvas-wrap flex items-center justify-center text-xs"
                style={{ color: "var(--mp-muted)" }}
              >
                <span>正在全屏预览三维星海仪…</span>
              </div>
              {createPortal(stage, document.body)}
            </>
          );
        }
        return stage;
      })()}

      {/* Footer Legend Hint */}
      <div className="mp-card flex flex-wrap items-center justify-between gap-2 text-xs py-2">
        <span style={{ color: "var(--mp-ink)" }}>
          {isDay
            ? "白昼雾光灰玉：左右齿轮/锯齿双斜表盘 + 四重发光立体钟轨 + 呼吸光学星核"
            : "黑夜深空星仪：真实三维旋转景深 + 呼吸微核长芒 + 四重低饱和发光钟轨"}
        </span>
        <span style={{ color: "var(--mp-muted)" }}>拖拽 360° 旋转 · 双指缩放 · 点空白只复位</span>
      </div>
    </div>
  );
}
