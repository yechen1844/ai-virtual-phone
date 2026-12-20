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
  Navigation,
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
  z: number;
  ox: number;
  oy: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  seed: number;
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

interface FieldStar {
  x: number;
  y: number;
  z: number;
  size: number;
  alpha: number;
  phase: number;
  color: string;
}

interface Meteor {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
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

const SPECTRAL_COLORS = ["#CFE4FF", "#F5F8FF", "#FFF6E3", "#FFE0B0", "#FFC994"];

function createFieldStars(): FieldStar[] {
  // 520-star diagonal Milky Way with spectral tints & central dust lane
  const arr: FieldStar[] = [];
  for (let i = 0; i < 520; i += 1) {
    const inBand = i < 360;
    let u = ((i * 73 + 19) % 521) / 521;
    let v = ((i * 137 + 43) % 523) / 523;
    // Slight deterministic jitter mixed with Math.random on mount
    u = (u + Math.random()) * 0.5;
    v = (v + Math.random()) * 0.5;
    if (inBand) {
      const along = Math.random();
      let spread = (Math.random() + Math.random() + Math.random() - 1.5) * 0.24;
      if (Math.abs(spread) < 0.025 && Math.random() < 0.6) {
        spread += spread >= 0 ? 0.04 : -0.04;
      }
      u = along;
      v = 0.88 - along * 0.72 + spread;
    }
    arr.push({
      x: u,
      y: v,
      z: Math.random() * 0.9 + 0.25,
      size: inBand ? Math.random() * 1.2 + 0.2 : Math.random() * 1.6 + 0.35,
      alpha: inBand ? Math.random() * 0.72 + 0.18 : Math.random() * 0.6 + 0.15,
      phase: Math.random() * Math.PI * 2,
      color: SPECTRAL_COLORS[Math.floor(Math.random() * SPECTRAL_COLORS.length)],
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

function computeZoneCoord(
  kind: CanvasStarKind,
  index: number,
  total: number,
  id: string,
): { ox: number; oy: number; z: number } {
  const safeTotal = Math.max(1, total);
  const ratio = safeTotal === 1 ? 0.5 : index / (safeTotal - 1);
  const jitter = ((hashSeed(id) % 100) / 100 - 0.5) * 0.06;

  if (kind === "plate") {
    const angle = -Math.PI * 0.78 + ratio * Math.PI * 0.56;
    return {
      ox: Math.cos(angle) * 0.32 + jitter * 0.5,
      oy: Math.sin(angle) * 0.24 - 0.04,
      z: 0.92,
    };
  }
  if (kind === "impression") {
    const spread = (ratio - 0.5) * 0.56;
    return {
      ox: spread + jitter * 0.4,
      oy: -0.35 - Math.cos((ratio - 0.5) * Math.PI) * 0.05,
      z: 0.96,
    };
  }
  if (kind === "anchor") {
    const side = index % 2 === 0 ? -1 : 1;
    const tier = Math.floor(index / 2);
    return {
      ox: side * (0.37 + (tier % 2) * 0.05) + jitter * 0.4,
      oy: -0.2 + tier * 0.11,
      z: 0.95,
    };
  }
  if (kind === "state") {
    const spread = (ratio - 0.5) * 0.44;
    return {
      ox: spread + jitter * 0.5,
      oy: -0.22 + ((index % 2) * 0.06 - 0.03),
      z: 1.0,
    };
  }
  if (kind === "box" || kind === "orphan_node") {
    const angle = index * 2.3999632 + (hashSeed(id) % 7) * 0.12; // golden angle
    const rad = 0.08 + Math.sqrt((index + 0.5) / (safeTotal + 1)) * 0.26;
    return {
      ox: Math.max(-0.4, Math.min(0.4, Math.cos(angle) * rad * 1.15)),
      oy: Math.max(-0.32, Math.min(0.28, Math.sin(angle) * rad * 0.78 + 0.01)),
      z: 0.98 - (index % 3) * 0.08,
    };
  }
  if (kind === "worry") {
    return {
      ox: -0.3 + jitter,
      oy: 0.08 + (ratio - 0.5) * 0.26,
      z: 0.84,
    };
  }
  if (kind === "hope") {
    return {
      ox: 0.3 + jitter,
      oy: 0.08 + (ratio - 0.5) * 0.26,
      z: 0.84,
    };
  }
  // daily along lower time arc
  return {
    ox: (ratio - 0.5) * 0.54,
    oy: 0.33 + Math.sin(ratio * Math.PI) * 0.05,
    z: 0.72,
  };
}

function drawGear(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  teeth: number,
  angle: number,
  strokeCol: string,
  lineW: number,
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.beginPath();
  const innerR = radius * 0.84;
  const step = (Math.PI * 2) / teeth;
  for (let i = 0; i < teeth; i += 1) {
    const a0 = i * step;
    const a1 = a0 + step * 0.25;
    const a2 = a0 + step * 0.5;
    const a3 = a0 + step * 0.75;
    if (i === 0) ctx.moveTo(Math.cos(a0) * innerR, Math.sin(a0) * innerR);
    else ctx.lineTo(Math.cos(a0) * innerR, Math.sin(a0) * innerR);
    ctx.lineTo(Math.cos(a1) * radius, Math.sin(a1) * radius);
    ctx.lineTo(Math.cos(a2) * radius, Math.sin(a2) * radius);
    ctx.lineTo(Math.cos(a3) * innerR, Math.sin(a3) * innerR);
  }
  ctx.closePath();
  ctx.strokeStyle = strokeCol;
  ctx.lineWidth = lineW;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.62, 0, Math.PI * 2);
  ctx.stroke();
  for (let s = 0; s < 5; s += 1) {
    const sa = (s / 5) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(Math.cos(sa) * radius * 0.18, Math.sin(sa) * radius * 0.18);
    ctx.lineTo(Math.cos(sa) * radius * 0.62, Math.sin(sa) * radius * 0.62);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(0, 0, radius * 0.18, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawTiltedHorologyDial(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  R: number,
  tiltX: number,
  tiltY: number,
  rot: number,
  angleOffset: number,
  alpha: number,
) {
  const col = `rgba(156, 114, 52, ${alpha})`;
  const subCol = `rgba(38, 72, 110, ${alpha * 0.72})`;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  ctx.scale(tiltX, tiltY);

  ctx.strokeStyle = col;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.arc(0, 0, R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, R * 0.8, 0, Math.PI * 2);
  ctx.stroke();

  const romans = ["XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI"];
  ctx.save();
  ctx.rotate(angleOffset);
  ctx.font = "500 10px Georgia, serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = col;
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2 - Math.PI / 2;
    const tx = Math.cos(a) * R * 0.9;
    const ty = Math.sin(a) * R * 0.9;
    ctx.save();
    ctx.translate(tx, ty);
    ctx.rotate(a + Math.PI / 2);
    ctx.fillText(romans[i], 0, 0);
    ctx.restore();
  }
  for (let k = 0; k < 60; k += 1) {
    const a = (k / 60) * Math.PI * 2;
    const len = k % 5 === 0 ? 5 : 2.5;
    ctx.strokeStyle = subCol;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * (R * 0.8 - len), Math.sin(a) * (R * 0.8 - len));
    ctx.lineTo(Math.cos(a) * R * 0.8, Math.sin(a) * R * 0.8);
    ctx.stroke();
  }
  ctx.restore();

  drawGear(ctx, 0, 0, R * 0.56, 18, -angleOffset * 1.4, col, 1.0);
  drawGear(ctx, R * 0.38, -R * 0.25, R * 0.26, 12, angleOffset * 2.1, subCol, 0.9);

  ctx.save();
  ctx.rotate(angleOffset * 3.2);
  ctx.strokeStyle = col;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(-R * 0.14, 0);
  ctx.lineTo(R * 0.72, 0);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(R * 0.54, 0, 3, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.restore();
}

function drawSoftLightBeam(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  angle: number,
  rgb: string,
  alpha: number,
) {
  const beamLen = radius * 3.4;
  const halfW = radius * 0.52;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  const g = ctx.createRadialGradient(0, 0, radius * 0.15, 0, 0, beamLen);
  g.addColorStop(0, `rgba(${rgb}, ${alpha})`);
  g.addColorStop(0.35, `rgba(${rgb}, ${alpha * 0.42})`);
  g.addColorStop(0.7, `rgba(${rgb}, ${alpha * 0.12})`);
  g.addColorStop(1, `rgba(${rgb}, 0)`);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.ellipse(0, 0, beamLen, halfW, 0, 0, Math.PI * 2);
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

  const [flyMode, setFlyMode] = useState<boolean>(false);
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

  // Mutable animation & camera refs for 60fps loop
  const fieldStarsRef = useRef<FieldStar[] | null>(null);
  if (!fieldStarsRef.current) fieldStarsRef.current = createFieldStars();
  const meteorsRef = useRef<Meteor[]>([]);
  const camRef = useRef({ x: 0, y: 0, zoom: 1, tx: 0, ty: 0, tzoom: 1 });
  const panVelRef = useRef({ vx: 0, vy: 0, lastSx: 0, lastSy: 0, lastTime: 0 });
  const mouseRef = useRef({ x: -999, y: -999 });
  const dragNodeRef = useRef<CanvasStar | null>(null);
  const panStartRef = useRef<{ sx: number; sy: number; cx: number; cy: number } | null>(null);
  const pointersRef = useRef<Map<number, { sx: number; sy: number }>>(new Map());
  const pinchRef = useRef<{
    dist: number;
    cx: number;
    cy: number;
    startZoom: number;
    startCamX: number;
    startCamY: number;
  } | null>(null);
  const movedRef = useRef(false);
  const sizeRef = useRef({ W: 680, H: 440 });
  const timeRef = useRef(0);
  const starsRef = useRef<CanvasStar[]>([]);
  const starMapRef = useRef<Map<string, CanvasStar>>(new Map());
  const edgesRef = useRef<CanvasEdge[]>([]);
  const bgCacheRef = useRef<{
    canvas: HTMLCanvasElement;
    W: number;
    H: number;
    dpr: number;
    isDay: boolean;
  } | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const flyModeRef = useRef<boolean>(false);
  const isDayRef = useRef<boolean>(isDay);
  const showLabelsRef = useRef<boolean>(true);

  useEffect(() => {
    flyModeRef.current = flyMode;
  }, [flyMode]);

  useEffect(() => {
    isDayRef.current = isDay;
  }, [isDay]);

  useEffect(() => {
    showLabelsRef.current = showLabels;
  }, [showLabels]);

  // Build real constellation stars & edges from Memory Palace data
  const { builtStars, builtEdges } = useMemo(() => {
    const stars: CanvasStar[] = [];
    const edges: CanvasEdge[] = [];

    const visiblePlates = activeLayers.plate
      ? plates.filter((p) => p.entries.length > 0)
      : [];
    const existingImpIds = new Set(impressions.map((i) => i.id));
    const visibleImpressions = activeLayers.impression
      ? impressions
          .filter((i) => {
            if (!i.summary.trim()) return false;
            const isFolded = Boolean(i.granularity !== "year" && i.foldedIntoId && existingImpIds.has(i.foldedIntoId));
            return showArchived || !isFolded;
          })
          .slice(0, 20)
      : [];
    const visibleAnchors = activeLayers.anchor ? calendarAnchors.slice(0, 16) : [];
    const activeOrRecentStates = activeLayers.state
      ? states.filter((s) => s.status === "active").slice(0, 14)
      : [];
    const sortedBoxes = [...boxes].sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      return b.lastActiveAt.localeCompare(a.lastActiveAt);
    });
    const visibleBoxes = activeLayers.box
      ? sortedBoxes.filter((b) => showArchived || b.status !== "dormant").slice(0, 36)
      : [];
    const boxIdSet = new Set(boxes.map((b) => b.id));
    const orphanNodes = activeLayers.box
      ? nodes
          .filter((n) => {
            const isArchivedNode = n.tags.includes("核心归档") || (n.boxId ? false : true);
            if (!n.boxId || !boxIdSet.has(n.boxId)) {
              if (!showArchived && n.tags.includes("核心归档")) return false;
              return isArchivedNode;
            }
            return false;
          })
          .slice(0, showArchived ? 24 : 12)
      : [];
    const visibleTensions = activeLayers.tension
      ? tensions.filter((t) => t.status === "active").slice(0, 14)
      : [];
    const visibleDailies = activeLayers.daily ? dailies.slice(0, 8) : [];

    // 1. Plates
    visiblePlates.forEach((p, idx) => {
      const zc = computeZoneCoord("plate", idx, visiblePlates.length, p.id);
      stars.push({
        id: `plate:${p.id}`,
        layer: "plate",
        kind: "plate",
        title: ROOM_TITLES[p.room] || `铭牌 · ${p.room}`,
        subtitle: `常驻基石（${p.entries.length} 条认知）`,
        body: p.entries.map((e) => `· ${e.text}`).join("\n"),
        dateLabel: p.updatedAt?.slice(0, 10),
        r: 7.4,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(p.id) % 100) / 10,
        entities: p.entries.map((e) => e.text).slice(0, 5),
        rawPlate: p,
      });
    });

    // 1b. Time-Ladder Impressions (年度 / 半年度 / 季度 / 月度温柔印象)
    const granLabelMap: Record<PalaceImpression["granularity"], string> = {
      year: "年度印象",
      half_year: "半年度印象",
      quarter: "季度印象",
      month: "月度印象",
    };
    visibleImpressions.forEach((imp, idx) => {
      const zc = computeZoneCoord("impression", idx, visibleImpressions.length, imp.id);
      const isFolded = Boolean(imp.granularity !== "year" && imp.foldedIntoId && existingImpIds.has(imp.foldedIntoId));
      const isAnnual = imp.granularity === "year";
      const periodShort = `${imp.periodStart.slice(0, 7)}~${imp.periodEnd.slice(0, 7)}`;
      stars.push({
        id: `impression:${imp.id}`,
        layer: "impression",
        kind: "impression",
        title: `${granLabelMap[imp.granularity]} · ${imp.emotionalTone || periodShort}`,
        subtitle: `${imp.periodStart} ~ ${imp.periodEnd}（${isAnnual ? "常驻核心 · 预算豁免" : isFolded ? "已折叠底稿 · 点击点亮" : "当前直注核心"}）`,
        body:
          imp.majorSwings.length > 0
            ? `${imp.summary}\n\n情绪起伏：${imp.majorSwings.join(" · ")}`
            : imp.summary,
        dateLabel: imp.periodEnd,
        dormant: isFolded,
        isAnnual,
        r: isFolded ? 4.3 : isAnnual ? 9.2 : imp.granularity === "half_year" ? 8.0 : 7.0,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(imp.id) % 100) / 10,
        entities: imp.majorSwings,
        rawImpression: imp,
      });
    });

    // 1c. Calendar Anchors (06-15, 07-15, 生日等纪念日双星锚点)
    visibleAnchors.forEach((anch, idx) => {
      const zc = computeZoneCoord("anchor", idx, visibleAnchors.length, anch.id);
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
        r: 7.4,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(anch.id) % 100) / 10,
        entities: [anch.monthDay, anch.title],
        rawAnchor: anch,
      });
    });

    // 2. Active Temporal States
    activeOrRecentStates.forEach((s, idx) => {
      const zc = computeZoneCoord("state", idx, activeOrRecentStates.length, s.id);
      const until = s.validUntil ? `至 ${s.validUntil.slice(0, 10)}` : "长期直到解除";
      stars.push({
        id: `state:${s.id}`,
        layer: "state",
        kind: "state",
        title: `状态 · ${s.entity}`,
        subtitle: `时效约束（${STATE_STATUS_LABEL[s.status]} · ${until}）`,
        body: s.state,
        dateLabel: s.validUntil ? s.validUntil.slice(0, 10) : s.validFrom.slice(0, 10),
        r: 8.2,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(s.id) % 100) / 10,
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
      const zc = computeZoneCoord("box", idx, visibleBoxes.length, b.id);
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
        r: isDormant ? 4.5 : Math.min(10.5, 7.8 + Math.sqrt(Math.max(1, b.nodeIds.length)) * 0.7),
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(b.id) % 100) / 10,
        entities: [...b.entities, ...b.tags],
        rawBox: b,
        rawBoxNodes: childNodes,
      });
    });

    // 3b. Orphan / Archived Nodes
    orphanNodes.forEach((n, idx) => {
      const zc = computeZoneCoord("orphan_node", idx, orphanNodes.length, n.id);
      const isArchived = n.tags.includes("核心归档");
      stars.push({
        id: `node:${n.id}`,
        layer: "box",
        kind: "orphan_node",
        title: `${isArchived ? "归档" : "片段"} · ${n.entities[0] || n.tags[1] || n.date}`,
        subtitle: `${isArchived ? "已归档记忆（点击点亮）" : "独立记忆片段"} · 重要度 ${Math.round(n.importanceScore * 100)}%`,
        body: n.content,
        dateLabel: n.date,
        dormant: isArchived,
        r: isArchived ? 4.3 : 6.4,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(n.id) % 100) / 10,
        entities: [...n.entities, ...n.tags, ...n.keywords],
        rawNode: n,
      });
    });

    // 4. Tensions (Attic worries & Windowsill hopes)
    const worries = visibleTensions.filter((t) => t.kind === "attic");
    const hopes = visibleTensions.filter((t) => t.kind === "windowsill");
    worries.forEach((t, idx) => {
      const zc = computeZoneCoord("worry", idx, worries.length, t.id);
      stars.push({
        id: `tension:${t.id}`,
        layer: "tension",
        kind: "worry",
        title: `阁楼 · ${t.content.slice(0, 14)}${t.content.length > 14 ? "…" : ""}`,
        subtitle: `未落牵挂（强度 ${Math.round(t.intensity * 100)}% · ${TENSION_STATUS_LABEL[t.status]}）`,
        body: t.content,
        dateLabel: t.createdAt?.slice(0, 10),
        r: 6.5,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(t.id) % 100) / 10,
        entities: t.relatedEntities,
        rawTension: t,
      });
    });
    hopes.forEach((t, idx) => {
      const zc = computeZoneCoord("hope", idx, hopes.length, t.id);
      stars.push({
        id: `tension:${t.id}`,
        layer: "tension",
        kind: "hope",
        title: `窗台 · ${t.content.slice(0, 14)}${t.content.length > 14 ? "…" : ""}`,
        subtitle: `美好期盼（强度 ${Math.round(t.intensity * 100)}% · ${TENSION_STATUS_LABEL[t.status]}）`,
        body: t.content,
        dateLabel: t.createdAt?.slice(0, 10),
        r: 6.7,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(t.id) % 100) / 10,
        entities: t.relatedEntities,
        rawTension: t,
      });
    });

    // 5. Recent Dailies
    visibleDailies.forEach((d, idx) => {
      const zc = computeZoneCoord("daily", idx, visibleDailies.length, d.id);
      stars.push({
        id: `daily:${d.id}`,
        layer: "daily",
        kind: "daily",
        title: `日记 · ${d.date}`,
        subtitle: "每日第一人称时间弧节点",
        body: d.content,
        dateLabel: d.date,
        r: 5.5,
        z: zc.z,
        ox: zc.ox,
        oy: zc.oy,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        seed: (hashSeed(d.id) % 100) / 10,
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

    // A. Conflict & Causal edges between Active States and Plates / Boxes / Tensions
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

    // B. Explicit node links lifted up to Box-to-Box or Node-to-Box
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

    // C. Community links (boxes in same thematic community share emotional/entity link)
    for (const comm of communities) {
      const inStars = comm.boxIds
        .map((bid) => `box:${bid}`)
        .filter((sid) => starById.has(sid));
      for (let i = 0; i < inStars.length - 1; i += 1) {
        addEdge(inStars[i], inStars[i + 1], "emotional", `主题群落 · ${comm.title}`);
      }
    }

    // D. Shared entity links across stars (gentle heuristic, capped per star)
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

    // E. Recent daily links to active boxes of the same date
    for (const d of visibleDailies) {
      const dStarId = `daily:${d.id}`;
      const matchBoxIds = new Set(
        nodes.filter((n) => n.date === d.date && n.boxId).map((n) => `box:${n.boxId}`),
      );
      for (const bid of matchBoxIds) {
        if (starById.has(bid)) addEdge(bid, dStarId, "temporal", `${d.date} 纳入日记`);
      }
    }

    // F. Connect impressions sequentially & link calendar anchors to core bond plate
    const activeImpStars = stars.filter((s) => s.kind === "impression" && !s.dormant);
    for (let i = 0; i < activeImpStars.length - 1; i += 1) {
      addEdge(activeImpStars[i].id, activeImpStars[i + 1].id, "temporal", "岁月脉络");
    }
    const bondPlateStar = stars.find((s) => s.rawPlate?.room === "bond") ?? stars.find((s) => s.kind === "plate");
    if (bondPlateStar) {
      for (const aStar of stars.filter((s) => s.kind === "anchor")) {
        addEdge(aStar.id, bondPlateStar.id, "emotional", `纪念锚点 · ${aStar.dateLabel || ""}`);
      }
    }

    return { builtStars: stars, builtEdges: edges };
  }, [activeLayers, boxes, calendarAnchors, communities, dailies, impressions, nodes, plates, showArchived, states, tensions]);

  // Keep live star positions across updates where id matches
  useEffect(() => {
    const prevMap = new Map(starsRef.current.map((s) => [s.id, s]));
    const { W, H } = sizeRef.current;
    starsRef.current = builtStars.map((next) => {
      const prev = prevMap.get(next.id);
      if (prev && (prev.x !== 0 || prev.y !== 0)) {
        return {
          ...next,
          x: prev.x,
          y: prev.y,
          vx: prev.vx,
          vy: prev.vy,
        };
      }
      return {
        ...next,
        x: W * 0.5 + next.ox * W * 0.76,
        y: H * 0.49 + next.oy * H * 0.72,
      };
    });
    starMapRef.current = new Map(starsRef.current.map((s) => [s.id, s]));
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
    if (flyModeRef.current) {
      const live = starsRef.current.find((x) => x.id === star.id) || star;
      const { W, H } = sizeRef.current;
      camRef.current.tx = live.x - W * 0.5;
      camRef.current.ty = live.y - H * 0.5;
      camRef.current.tzoom = 1.48;
    }
  }, []);

  const clearFocus = useCallback(() => {
    setSelectedId(null);
    selectedIdRef.current = null;
    setIsEditing(false);
    setConfirmDelete(false);
    camRef.current.tx = 0;
    camRef.current.ty = 0;
    camRef.current.tzoom = 1;
  }, []);

  const adjustZoom = useCallback((delta: number) => {
    camRef.current.tzoom = Math.max(0.45, Math.min(3.0, camRef.current.tzoom + delta));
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

  // Main 60fps Canvas Render & Resize Loop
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
      const prevW = sizeRef.current.W;
      const prevH = sizeRef.current.H;
      sizeRef.current = { W, H };
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const m of starsRef.current) {
        if (m.x === 0 && m.y === 0) {
          m.x = W * 0.5 + m.ox * W * 0.76;
          m.y = H * 0.49 + m.oy * H * 0.72;
        } else if (prevW > 0 && prevH > 0) {
          m.x = (m.x / prevW) * W;
          m.y = (m.y / prevH) * H;
        }
      }
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const w2s = (wx: number, wy: number, z = 1) => {
      const { W, H } = sizeRef.current;
      const cam = camRef.current;
      const mouse = mouseRef.current;
      const parX = mouse.x > 0 ? (mouse.x / W - 0.5) * 16 * z : 0;
      const parY = mouse.y > 0 ? (mouse.y / H - 0.5) * 12 * z : 0;
      return {
        x: (wx - W * 0.5 - cam.x) * cam.zoom + W * 0.5 + parX,
        y: (wy - H * 0.5 - cam.y) * cam.zoom + H * 0.5 + parY,
      };
    };

    let rafId = 0;
    const draw = () => {
      timeRef.current += 0.016;
      const t = timeRef.current;
      const { W, H } = sizeRef.current;
      const cam = camRef.current;
      const mouse = mouseRef.current;
      const stars = starsRef.current;
      const edges = edgesRef.current;
      const dragNode = dragNodeRef.current;
      const selId = selectedIdRef.current;
      const dayNow = isDayRef.current;
      const fieldStars = fieldStarsRef.current || [];

      // Physics step
      if (flyModeRef.current) {
        for (const m of stars) {
          if (dragNode && dragNode.id === m.id) continue;
          const tx = W * 0.5 + m.ox * W * 0.76;
          const ty = H * 0.49 + m.oy * H * 0.72;
          m.x += (tx - m.x) * 0.08;
          m.y += (ty - m.y) * 0.08;
        }
      } else {
        const starMap = new Map(stars.map((s) => [s.id, s]));
        for (const m of stars) {
          if (dragNode && dragNode.id === m.id) continue;
          const ax = W * 0.5 + m.ox * W * 0.76;
          const ay = H * 0.49 + m.oy * H * 0.72;
          m.vx += (ax - m.x) * 0.008;
          m.vy += (ay - m.y) * 0.008;
          for (const o of stars) {
            if (o.id === m.id) continue;
            const dx = m.x - o.x;
            const dy = m.y - o.y;
            const d2 = Math.max(550, dx * dx + dy * dy);
            const f = 1400 / d2;
            const invD = 1 / Math.sqrt(d2);
            m.vx += dx * invD * f;
            m.vy += dy * invD * f;
          }
        }
        for (const e of edges) {
          const a = starMap.get(e.a);
          const b = starMap.get(e.b);
          if (!a || !b) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.max(1, Math.hypot(dx, dy));
          const f = (dist - 115) * 0.004;
          if (!(dragNode && dragNode.id === a.id)) {
            a.vx += (dx / dist) * f;
            a.vy += (dy / dist) * f;
          }
          if (!(dragNode && dragNode.id === b.id)) {
            b.vx -= (dx / dist) * f;
            b.vy -= (dy / dist) * f;
          }
        }
        for (const m of stars) {
          if (dragNode && dragNode.id === m.id) continue;
          m.vx *= 0.86;
          m.vy *= 0.86;
          m.x += m.vx;
          m.y += m.vy;
        }
      }

      // Inertial coasting after pan release & smooth lerp for programmatic fly-to
      const isPanningNow = Boolean(panStartRef.current || pinchRef.current);
      if (!isPanningNow) {
        const pv = panVelRef.current;
        if (Math.abs(pv.vx) > 0.08 || Math.abs(pv.vy) > 0.08) {
          cam.tx += pv.vx;
          cam.ty += pv.vy;
          cam.x = cam.tx;
          cam.y = cam.ty;
          pv.vx *= 0.9;
          pv.vy *= 0.9;
        } else {
          pv.vx = 0;
          pv.vy = 0;
          cam.x += (cam.tx - cam.x) * 0.16;
          cam.y += (cam.ty - cam.y) * 0.16;
        }
      }
      cam.zoom += (cam.tzoom - cam.zoom) * 0.18;

      // Offscreen static backdrop cache (massive Android WebView FPS boost)
      const curDpr = Math.min(window.devicePixelRatio || 1, 2);
      let cache = bgCacheRef.current;
      if (
        !cache ||
        cache.W !== W ||
        cache.H !== H ||
        cache.dpr !== curDpr ||
        cache.isDay !== dayNow
      ) {
        const off = cache?.canvas ?? document.createElement("canvas");
        off.width = W * curDpr;
        off.height = H * curDpr;
        const octx = off.getContext("2d");
        if (octx) {
          octx.setTransform(curDpr, 0, 0, curDpr, 0, 0);
          if (dayNow) {
            const bg = octx.createRadialGradient(
              W * 0.5,
              H * 0.48,
              25,
              W * 0.5,
              H * 0.5,
              Math.max(W, H) * 0.78,
            );
            bg.addColorStop(0, "#FFFFFF");
            bg.addColorStop(0.45, "#F9F4E9");
            bg.addColorStop(1, "#EAE0CE");
            octx.fillStyle = bg;
            octx.fillRect(0, 0, W, H);

            octx.strokeStyle = "rgba(176, 140, 82, 0.08)";
            octx.lineWidth = 0.8;
            for (let i = 0; i < 36; i += 1) {
              const a = (i / 36) * Math.PI * 2;
              octx.beginPath();
              octx.moveTo(W * 0.5 + Math.cos(a) * 28, H * 0.49 + Math.sin(a) * 28);
              octx.lineTo(
                W * 0.5 + Math.cos(a) * Math.max(W, H) * 0.6,
                H * 0.49 + Math.sin(a) * Math.max(W, H) * 0.6,
              );
              octx.stroke();
            }
          } else {
            const bg = octx.createRadialGradient(
              W * 0.52,
              H * 0.45,
              20,
              W * 0.5,
              H * 0.5,
              Math.max(W, H) * 0.82,
            );
            bg.addColorStop(0, "#101933");
            bg.addColorStop(0.55, "#070B17");
            bg.addColorStop(1, "#03050B");
            octx.fillStyle = bg;
            octx.fillRect(0, 0, W, H);

            const neb1 = octx.createRadialGradient(W * 0.62, H * 0.34, 15, W * 0.62, H * 0.34, W * 0.44);
            neb1.addColorStop(0, "rgba(222, 174, 102, 0.16)");
            neb1.addColorStop(0.45, "rgba(84, 130, 180, 0.09)");
            neb1.addColorStop(1, "rgba(0,0,0,0)");
            octx.fillStyle = neb1;
            octx.fillRect(0, 0, W, H);

            const neb2 = octx.createRadialGradient(W * 0.28, H * 0.68, 12, W * 0.28, H * 0.68, W * 0.42);
            neb2.addColorStop(0, "rgba(92, 158, 188, 0.15)");
            neb2.addColorStop(0.5, "rgba(56, 78, 136, 0.07)");
            neb2.addColorStop(1, "rgba(0,0,0,0)");
            octx.fillStyle = neb2;
            octx.fillRect(0, 0, W, H);

            // Static faint background Milky Way stars (fast crisp fillRect)
            for (let i = 110; i < fieldStars.length; i += 1) {
              const s = fieldStars[i];
              octx.globalAlpha = s.alpha * 0.78;
              octx.fillStyle = s.color;
              const d = s.size * 1.4;
              octx.fillRect(s.x * W - d * 0.5, s.y * H - d * 0.5, d, d);
            }
            octx.globalAlpha = 1;
          }
          cache = { canvas: off, W, H, dpr: curDpr, isDay: dayNow };
          bgCacheRef.current = cache;
        }
      }

      ctx.clearRect(0, 0, W, H);
      if (cache) {
        ctx.drawImage(cache.canvas, 0, 0, W, H);
      }

      if (dayNow) {
        const parX = mouse.x > 0 ? (mouse.x / W - 0.5) * 10 : 0;
        const parY = mouse.y > 0 ? (mouse.y / H - 0.5) * 8 : 0;
        drawTiltedHorologyDial(
          ctx,
          W * 0.14 + parX,
          H * 0.54 + parY,
          Math.min(W, H) * 0.4,
          0.68,
          1.0,
          -0.34,
          t * 0.08,
          0.38,
        );
        drawTiltedHorologyDial(
          ctx,
          W * 0.87 - parX,
          H * 0.46 - parY,
          Math.min(W, H) * 0.38,
          0.66,
          1.0,
          0.32,
          -t * 0.06 + 1.2,
          0.38,
        );

        for (let i = 0; i < 42 && i < fieldStars.length; i += 1) {
          const s = fieldStars[i];
          const sx = (s.x * W + Math.sin(t * 0.4 + i) * 6 + W) % W;
          const sy = (s.y * H - t * 4 * s.z + H * 20) % H;
          ctx.globalAlpha = 0.28 * (0.5 + 0.5 * Math.sin(t + i));
          ctx.fillStyle = "#C48E3A";
          const d = s.size * 1.4;
          ctx.fillRect(sx, sy, d, d);
        }
        ctx.globalAlpha = 1;
      } else {
        const c = w2s(W * 0.5, H * 0.49, 0.4);
        ctx.save();
        ctx.strokeStyle = "rgba(216, 186, 122, 0.12)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(c.x, c.y, Math.min(W, H) * 0.46 * cam.zoom, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();

        // Only 110 brighter parallax twinkling stars per frame via crisp fillRect
        const parX = mouse.x > 0 ? (mouse.x / W - 0.5) * 18 : 0;
        const parY = mouse.y > 0 ? (mouse.y / H - 0.5) * 12 : 0;
        const twLim = Math.min(110, fieldStars.length);
        for (let i = 0; i < twLim; i += 1) {
          const s = fieldStars[i];
          const sx = (s.x * W + parX * s.z - cam.x * 0.35 * s.z + W * 2) % W;
          const sy = (s.y * H + parY * s.z - cam.y * 0.35 * s.z + H * 2) % H;
          const tw = 0.55 + 0.45 * Math.sin(t * 2.1 + s.phase);
          ctx.globalAlpha = s.alpha * tw;
          ctx.fillStyle = s.color;
          const d = s.size * 1.65;
          ctx.fillRect(sx - d * 0.5, sy - d * 0.5, d, d);
        }
        ctx.globalAlpha = 1;

        const meteors = meteorsRef.current;
        if (meteors.length < 2 && Math.random() < 0.016) {
          const fromLeft = Math.random() < 0.65;
          meteors.push({
            x: W * (fromLeft ? 0.1 + Math.random() * 0.45 : 0.45 + Math.random() * 0.4),
            y: H * (0.04 + Math.random() * 0.25),
            vx: (fromLeft ? 1 : -1) * (5.2 + Math.random() * 2.5),
            vy: 2.0 + Math.random() * 1.4,
            life: 1,
          });
        }
        for (let i = meteors.length - 1; i >= 0; i -= 1) {
          const m = meteors[i];
          ctx.save();
          const mg = ctx.createLinearGradient(m.x, m.y, m.x - m.vx * 14, m.y - m.vy * 14);
          mg.addColorStop(0, `rgba(255, 246, 222, ${m.life})`);
          mg.addColorStop(0.3, `rgba(186, 220, 255, ${m.life * 0.55})`);
          mg.addColorStop(1, "rgba(186, 220, 255, 0)");
          ctx.strokeStyle = mg;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(m.x, m.y);
          ctx.lineTo(m.x - m.vx * 14, m.y - m.vy * 14);
          ctx.stroke();
          ctx.fillStyle = `rgba(255, 252, 240, ${m.life})`;
          ctx.beginPath();
          ctx.arc(m.x, m.y, 1.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
          m.x += m.vx;
          m.y += m.vy;
          m.life -= 0.022;
          if (m.life <= 0) meteors.splice(i, 1);
        }
      }

      // Edges & Connected Stars
      const connected = new Set<string>();
      if (selId) {
        connected.add(selId);
        for (const e of edges) {
          if (e.a === selId) connected.add(e.b);
          if (e.b === selId) connected.add(e.a);
        }
      }

      const starMap = starMapRef.current;
      const gold = dayNow ? "#9C6E27" : "#E6C584";
      const conflictCol = dayNow ? "#B23232" : "#E57F62";
      const silver = dayNow ? "#1D4E89" : "#90BFE3";
      const emoCol = dayNow ? "#226B5E" : "#7FC2AA";

      for (let idx = 0; idx < edges.length; idx += 1) {
        const e = edges[idx];
        const ma = starMap.get(e.a);
        const mb = starMap.get(e.b);
        if (!ma || !mb) continue;
        const pa = w2s(ma.x, ma.y, ma.z);
        const pb = w2s(mb.x, mb.y, mb.z);
        const hot = !selId || e.a === selId || e.b === selId;

        ctx.save();
        ctx.globalAlpha = hot ? (selId ? 0.9 : 0.36) : 0.07;
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
        if (e.kind === "conflict") {
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = conflictCol;
        } else if (e.kind === "entity") {
          ctx.strokeStyle = silver;
        } else if (e.kind === "emotional" || e.kind === "metaphor") {
          ctx.strokeStyle = emoCol;
        } else {
          ctx.strokeStyle = gold;
        }
        ctx.lineWidth = selId && hot ? 1.6 : 1;
        ctx.stroke();
        ctx.restore();

        if (hot && (e.kind === "causal" || e.kind === "conflict")) {
          const prog = (t * 0.45 + idx * 0.19) % 1;
          ctx.fillStyle = e.kind === "conflict" ? conflictCol : gold;
          ctx.beginPath();
          ctx.arc(pa.x + (pb.x - pa.x) * prog, pa.y + (pb.y - pa.y) * prog, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Nodes
      for (const m of stars) {
        const pos = w2s(m.x, m.y, m.z);
        const isSel = selId === m.id;
        const dim = Boolean(selId && !connected.has(m.id));
        const visualR = m.dormant ? (isSel ? 7.8 : m.r) : (isSel ? m.r * 1.12 : m.r);
        const breathe = 1 + 0.09 * Math.sin(t * 2.2 + m.seed);

        ctx.save();
        ctx.globalAlpha = dim ? 0.14 : m.dormant && !isSel ? (dayNow ? 0.45 : 0.34) : 1;

        if (m.kind === "state") {
          const beamRgb = dayNow ? "201, 42, 53" : "255, 76, 94";
          const beamAlpha = isSel ? 0.42 : 0.28;

          const mistR = visualR * (isSel ? 4.8 : 3.8) * breathe;
          const mist = ctx.createRadialGradient(pos.x, pos.y, 1, pos.x, pos.y, mistR);
          mist.addColorStop(0, `rgba(${beamRgb}, ${isSel ? 0.38 : 0.24})`);
          mist.addColorStop(0.45, `rgba(${beamRgb}, 0.09)`);
          mist.addColorStop(1, `rgba(${beamRgb}, 0)`);
          ctx.fillStyle = mist;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, mistR, 0, Math.PI * 2);
          ctx.fill();

          const rot = Math.sin(t * 0.35 + m.seed) * 0.18 + 0.25;
          drawSoftLightBeam(ctx, pos.x, pos.y, visualR * breathe, rot, beamRgb, beamAlpha);
          drawSoftLightBeam(ctx, pos.x, pos.y, visualR * breathe, rot + Math.PI * 0.5, beamRgb, beamAlpha * 0.85);
          drawSoftLightBeam(ctx, pos.x, pos.y, visualR * 0.72 * breathe, rot + Math.PI * 0.25, beamRgb, beamAlpha * 0.45);

          const cr = visualR * 0.74;
          const cg = ctx.createRadialGradient(pos.x - cr * 0.2, pos.y - cr * 0.2, 0.5, pos.x, pos.y, cr);
          cg.addColorStop(0, dayNow ? "#FF8E96" : "#FFD6DA");
          cg.addColorStop(0.45, dayNow ? "#E0434E" : "#FF5163");
          cg.addColorStop(1, dayNow ? "#A81E29" : "#D92638");
          ctx.fillStyle = cg;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, cr, 0, Math.PI * 2);
          ctx.fill();

          if (dayNow) {
            ctx.strokeStyle = "#A81E29";
            ctx.lineWidth = 1.1;
            ctx.stroke();
          }
        } else {
          let fillMain: string;
          let fillHighlight: string;
          let rimCol: string;
          let glowCol: string;

          if (dayNow) {
            if (m.dormant && !isSel) {
              fillMain = "#7A6F5E";
              fillHighlight = "#A89B86";
              rimCol = "#8D7B60";
              glowCol = "rgba(130,115,92,0.18)";
            } else if (m.dormant && isSel) {
              fillMain = "#D68924";
              fillHighlight = "#FFF4DC";
              rimCol = "#9C6E27";
              glowCol = "rgba(214,137,36,0.45)";
            } else if (m.kind === "impression") {
              fillMain = "#B85A6B";
              fillHighlight = "#E89AA7";
              rimCol = "#B68A42";
              glowCol = "rgba(184,90,107,0.26)";
            } else if (m.kind === "anchor") {
              fillMain = "#C9525E";
              fillHighlight = "#F6A2AA";
              rimCol = "#B68A42";
              glowCol = "rgba(201,82,94,0.28)";
            } else if (m.kind === "plate" || m.kind === "worry") {
              fillMain = "#1D4E89";
              fillHighlight = "#4B86C9";
              rimCol = "#B68A42";
              glowCol = "rgba(29,78,137,0.22)";
            } else if (m.kind === "daily") {
              fillMain = "#226B5E";
              fillHighlight = "#4CA393";
              rimCol = "#B68A42";
              glowCol = "rgba(34,107,94,0.22)";
            } else {
              fillMain = "#C47D27";
              fillHighlight = "#F0BA68";
              rimCol = "#8F5B1B";
              glowCol = "rgba(196,125,39,0.24)";
            }
          } else {
            if (m.dormant && !isSel) {
              fillMain = "#7E8AA6";
              fillHighlight = "#C6CFE2";
              rimCol = "#9BAFD9";
              glowCol = "rgba(155,175,215,0.24)";
            } else if (m.dormant && isSel) {
              fillMain = "#F3CD80";
              fillHighlight = "#FFFDF2";
              rimCol = "#F6D488";
              glowCol = "rgba(246,212,136,0.68)";
            } else if (m.kind === "impression") {
              fillMain = "#FDE8EC";
              fillHighlight = "#F2B5C1";
              rimCol = "#F2B5C1";
              glowCol = "rgba(242,181,193,0.62)";
            } else if (m.kind === "anchor") {
              fillMain = "#FFF3E8";
              fillHighlight = "#F7AF99";
              rimCol = "#F7AF99";
              glowCol = "rgba(247,175,153,0.64)";
            } else if (m.kind === "worry" || m.kind === "daily" || m.kind === "plate") {
              fillMain = "#F4FAFF";
              fillHighlight = "#90BFE3";
              rimCol = "#90BFE3";
              glowCol = "rgba(144,191,227,0.55)";
            } else {
              fillMain = "#FFFDF6";
              fillHighlight = "#E6C584";
              rimCol = "#E6C584";
              glowCol = "rgba(230,197,132,0.65)";
            }
          }

          const glowR = visualR * (isSel ? 4.4 : m.dormant ? 2.1 : 2.9) * breathe;
          const g = ctx.createRadialGradient(pos.x, pos.y, 1, pos.x, pos.y, glowR);
          g.addColorStop(0, glowCol);
          g.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, glowR, 0, Math.PI * 2);
          ctx.fill();

          if (m.kind === "plate") {
            const d = visualR * (isSel ? 1.55 : 1.32);
            ctx.strokeStyle = rimCol;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(pos.x, pos.y - d);
            ctx.lineTo(pos.x + d, pos.y);
            ctx.lineTo(pos.x, pos.y + d);
            ctx.lineTo(pos.x - d, pos.y);
            ctx.closePath();
            ctx.stroke();
          } else if (m.kind === "impression") {
            ctx.save();
            ctx.strokeStyle = dayNow ? "rgba(184,90,107,0.55)" : "rgba(242,181,193,0.62)";
            ctx.lineWidth = m.isAnnual ? 1.25 : 0.95;
            ctx.beginPath();
            ctx.arc(pos.x, pos.y, visualR * 1.45, 0, Math.PI * 2);
            ctx.stroke();
            if (m.isAnnual) {
              ctx.strokeStyle = dayNow ? "rgba(182,138,66,0.5)" : "rgba(230,197,132,0.55)";
              ctx.lineWidth = 0.85;
              ctx.beginPath();
              ctx.arc(pos.x, pos.y, visualR * 2.05, 0, Math.PI * 2);
              ctx.stroke();
            }
            ctx.restore();
          } else if (m.kind === "anchor") {
            const orbitAng = t * 0.7 + m.seed;
            const orbitR = visualR * 1.55;
            const ox = pos.x + Math.cos(orbitAng) * orbitR;
            const oy = pos.y + Math.sin(orbitAng) * orbitR;
            ctx.save();
            ctx.strokeStyle = dayNow ? "rgba(201,82,94,0.4)" : "rgba(247,175,153,0.45)";
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.arc(pos.x, pos.y, orbitR, 0, Math.PI * 2);
            ctx.stroke();
            ctx.fillStyle = fillHighlight;
            ctx.beginPath();
            ctx.arc(ox, oy, Math.max(2.1, visualR * 0.34), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          } else if (m.kind === "box") {
            const satCount = Math.min(4, Math.max(1, m.rawBoxNodes?.length || 2));
            for (let k = 0; k < satCount; k += 1) {
              const ang = t * 0.85 + k * ((Math.PI * 2) / satCount) + m.seed;
              ctx.fillStyle = rimCol;
              ctx.beginPath();
              ctx.arc(
                pos.x + Math.cos(ang) * visualR * 1.9,
                pos.y + Math.sin(ang) * visualR * 1.9,
                1.75,
                0,
                Math.PI * 2,
              );
              ctx.fill();
            }
          }

          const cr = isSel ? visualR * 0.86 : visualR * 0.68;
          const cg = ctx.createRadialGradient(
            pos.x - cr * 0.28,
            pos.y - cr * 0.28,
            0.5,
            pos.x,
            pos.y,
            cr,
          );
          cg.addColorStop(0, fillHighlight);
          cg.addColorStop(1, fillMain);
          ctx.fillStyle = cg;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, cr, 0, Math.PI * 2);
          ctx.fill();

          if (dayNow) {
            ctx.strokeStyle = rimCol;
            ctx.lineWidth = 1.25;
            ctx.stroke();
          } else if (isSel || (!m.dormant && visualR >= 7.2)) {
            const arm = isSel ? visualR * 2.5 : visualR * 1.75;
            ctx.strokeStyle = "rgba(255, 248, 226, 0.85)";
            ctx.lineWidth = isSel ? 1.15 : 0.75;
            ctx.beginPath();
            ctx.moveTo(pos.x - arm, pos.y);
            ctx.lineTo(pos.x + arm, pos.y);
            ctx.moveTo(pos.x, pos.y - arm);
            ctx.lineTo(pos.x, pos.y + arm);
            ctx.stroke();
          }
        }

        if (showLabelsRef.current) {
          const shortLabel = m.title.length > 15 ? `${m.title.slice(0, 15)}…` : m.title;
          ctx.font = isSel
            ? "600 12px Georgia, 'Songti SC', serif"
            : m.dormant
              ? "400 10px sans-serif"
              : "500 11px sans-serif";
          ctx.fillStyle = isSel
            ? dayNow
              ? "#181512"
              : "#FAF3E4"
            : m.dormant
              ? dayNow
                ? "rgba(60, 52, 42, 0.56)"
                : "rgba(200, 212, 232, 0.52)"
              : dayNow
                ? "rgba(28, 24, 20, 0.84)"
                : "rgba(238, 228, 208, 0.76)";
          ctx.fillText(shortLabel, pos.x + visualR + 9, pos.y + 3.5);
        }
        ctx.restore();
      }

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [isFullscreen]);

  // Pointer helpers (attached cleanly to canvas)
  const hitTest = useCallback((sx: number, sy: number): CanvasStar | null => {
    const { W, H } = sizeRef.current;
    const cam = camRef.current;
    const mouse = mouseRef.current;
    for (let i = starsRef.current.length - 1; i >= 0; i -= 1) {
      const m = starsRef.current[i];
      const parX = mouse.x > 0 ? (mouse.x / W - 0.5) * 16 * m.z : 0;
      const parY = mouse.y > 0 ? (mouse.y / H - 0.5) * 12 * m.z : 0;
      const px = (m.x - W * 0.5 - cam.x) * cam.zoom + W * 0.5 + parX;
      const py = (m.y - H * 0.5 - cam.y) * cam.zoom + H * 0.5 + parY;
      if (Math.hypot(sx - px, sy - py) < m.r + 16) return m;
    }
    return null;
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    pointersRef.current.set(e.pointerId, { sx, sy });
    e.currentTarget.setPointerCapture(e.pointerId);

    if (pointersRef.current.size >= 2) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[1].sx - pts[0].sx, pts[1].sy - pts[0].sy);
      const cx = (pts[0].sx + pts[1].sx) * 0.5;
      const cy = (pts[0].sy + pts[1].sy) * 0.5;
      dragNodeRef.current = null;
      panStartRef.current = null;
      movedRef.current = true;
      pinchRef.current = {
        dist: Math.max(10, dist),
        cx,
        cy,
        startZoom: camRef.current.zoom,
        startCamX: camRef.current.x,
        startCamY: camRef.current.y,
      };
      return;
    }

    movedRef.current = false;
    panVelRef.current = { vx: 0, vy: 0, lastSx: sx, lastSy: sy, lastTime: performance.now() };
    if (e.pointerType !== "mouse") {
      mouseRef.current = { x: -999, y: -999 };
    }
    const hit = hitTest(sx, sy);
    if (hit && !flyModeRef.current) {
      dragNodeRef.current = hit;
    } else {
      panStartRef.current = {
        sx,
        sy,
        cx: camRef.current.x,
        cy: camRef.current.y,
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (e.pointerType === "mouse" && !panStartRef.current && !dragNodeRef.current) {
      mouseRef.current = { x: sx, y: sy };
    }
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { sx, sy });
    }

    const { W, H } = sizeRef.current;
    const cam = camRef.current;

    if (pointersRef.current.size >= 2 && pinchRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const curDist = Math.hypot(pts[1].sx - pts[0].sx, pts[1].sy - pts[0].sy);
      const curCx = (pts[0].sx + pts[1].sx) * 0.5;
      const curCy = (pts[0].sy + pts[1].sy) * 0.5;
      const scale = curDist / pinchRef.current.dist;
      const nextZoom = Math.max(0.45, Math.min(3.0, pinchRef.current.startZoom * scale));
      const panDx = curCx - pinchRef.current.cx;
      const panDy = curCy - pinchRef.current.cy;
      cam.tzoom = nextZoom;
      cam.zoom = nextZoom;
      cam.tx = pinchRef.current.startCamX - panDx / nextZoom;
      cam.ty = pinchRef.current.startCamY - panDy / nextZoom;
      cam.x = cam.tx;
      cam.y = cam.ty;
      movedRef.current = true;
      return;
    }

    if (dragNodeRef.current) {
      movedRef.current = true;
      dragNodeRef.current.x = (sx - W * 0.5) / cam.zoom + W * 0.5 + cam.x;
      dragNodeRef.current.y = (sy - H * 0.5) / cam.zoom + H * 0.5 + cam.y;
      dragNodeRef.current.vx = 0;
      dragNodeRef.current.vy = 0;
    } else if (panStartRef.current) {
      const dx = sx - panStartRef.current.sx;
      const dy = sy - panStartRef.current.sy;
      if (Math.hypot(dx, dy) > 4) movedRef.current = true;
      // 1:1 direct camera tracking during drag — zero lag!
      const nx = panStartRef.current.cx - dx / cam.zoom;
      const ny = panStartRef.current.cy - dy / cam.zoom;
      const now = performance.now();
      const dt = Math.max(8, now - panVelRef.current.lastTime);
      const stepDx = sx - panVelRef.current.lastSx;
      const stepDy = sy - panVelRef.current.lastSy;
      const scaleF = 16 / dt / cam.zoom;
      panVelRef.current = {
        vx: Math.max(-24, Math.min(24, -stepDx * scaleF)),
        vy: Math.max(-24, Math.min(24, -stepDy * scaleF)),
        lastSx: sx,
        lastSy: sy,
        lastTime: now,
      };
      cam.tx = nx;
      cam.ty = ny;
      cam.x = nx;
      cam.y = ny;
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
      else clearFocus(); // Empty space click ONLY returns to overview — NEVER adds memory!
    }
    dragNodeRef.current = null;
    panStartRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    dragNodeRef.current = null;
    panStartRef.current = null;
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    adjustZoom(e.deltaY < 0 ? 0.14 : -0.14);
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
            onClick={() => {
              const next = !flyMode;
              setFlyMode(next);
              if (!next) {
                camRef.current.tx = 0;
                camRef.current.ty = 0;
                camRef.current.tzoom = 1;
              } else if (selectedStar) {
                const live = starsRef.current.find((x) => x.id === selectedStar.id);
                if (live) {
                  camRef.current.tx = live.x - sizeRef.current.W * 0.5;
                  camRef.current.ty = live.y - sizeRef.current.H * 0.5;
                  camRef.current.tzoom = 1.48;
                }
              }
            }}
            className="mp-btn"
          >
            {flyMode ? (
              <Navigation className="w-3.5 h-3.5" strokeWidth={1.35} />
            ) : (
              <Compass className="w-3.5 h-3.5" strokeWidth={1.35} />
            )}
            <span>{flyMode ? "交互：飞跃聚焦" : "交互：引力拖曳"}</span>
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

          <button type="button" onClick={() => adjustZoom(0.2)} className="mp-btn" title="放大">
            <Plus className="w-3.5 h-3.5" strokeWidth={1.35} />
          </button>
          <button type="button" onClick={() => adjustZoom(-0.2)} className="mp-btn" title="缩小">
            <Minus className="w-3.5 h-3.5" strokeWidth={1.35} />
          </button>
          <button type="button" onClick={enterFullscreenPanorama} className="mp-btn">
            <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.35} />
            <span>全景</span>
          </button>
        </div>
      </div>

      {/* Star Sea / Horology Stage (portaled to body in fullscreen to avoid shell transform/status-bar clipping) */}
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
                mouseRef.current = { x: -999, y: -999 };
                if (pointersRef.current.size === 0) {
                  dragNodeRef.current = null;
                  panStartRef.current = null;
                }
              }}
              onWheel={handleWheel}
              className="block w-full h-full select-none touch-none cursor-grab active:cursor-grabbing"
            />

            {/* Editorial Top-Left HUD */}
            <div
              className={`pointer-events-none absolute left-3.5 space-y-0.5 max-w-[46%] ${
                isFullscreen ? "mp-fs-hud-top" : "top-3"
              }`}
            >
              <div className="mp-kicker">
                {isDay ? "HOROLOGY SANCTUM · 白昼时计" : "CELESTIAL ABYSS · 黑夜星海"}
              </div>
              <div className="mp-serif text-sm" style={{ color: "var(--mp-ink)" }}>
                {isDay ? "白玉钟表殿 · 宝石时计" : "黑曜银河 · 深空星群"}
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

            {/* Fullscreen Bottom Floating Toolbar (100% clear of top bar & status island) */}
            {isFullscreen && (
              <div
                className="mp-fs-hud-bottom absolute right-3.5 left-3.5 flex flex-wrap items-center justify-end gap-2 pointer-events-none"
                style={{ zIndex: 20 }}
              >
                <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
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
          <div
            className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center pointer-events-none"
          >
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
                      每行一条常驻铭牌条目（保存时同步重写原生镜像）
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
                      关联星辰（点击飞跃查看）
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
              <div className="mp-canvas-wrap flex items-center justify-center text-xs" style={{ color: "var(--mp-muted)" }}>
                <span>正在全屏预览星海图谱…</span>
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
            ? "白昼：左右倾斜机械钟表符文 + 实心蓝宝石/红宝石/琥珀金/青瓷节点"
            : "黑夜：520 颗光谱银河斜带 + 双层深空星云 + 偶发长尾流星"}
        </span>
        <span style={{ color: "var(--mp-muted)" }}>点空白处只回全景 · 绝不误触添加</span>
      </div>
    </div>
  );
}
