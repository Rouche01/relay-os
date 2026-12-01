/**
 * packs.json schema + sync read (no import of persona defaults — avoids cycles).
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_ENGAGE_KIND,
  normalizeEngageKind,
  type EngageKind,
} from "../types.js";
import type { LanePersona } from "./persona.js";

export const PERSONA_PACKS_VERSION = 1 as const;

export interface PersonaPacksFile {
  version: typeof PERSONA_PACKS_VERSION;
  updatedAt: string;
  activeByLane: Partial<Record<EngageKind, string>>;
  packs: LanePersona[];
}

export function emptyPersonaPacksFile(
  now = new Date().toISOString()
): PersonaPacksFile {
  return {
    version: PERSONA_PACKS_VERSION,
    updatedAt: now,
    activeByLane: {},
    packs: [],
  };
}

export function personasPacksPath(dataDir: string): string {
  return path.join(dataDir, "personas", "packs.json");
}

function asStringList(v: unknown, field: string): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) {
    throw new Error(`${field} must be an array of strings`);
  }
  return v
    .map((item, i) => {
      if (typeof item !== "string") {
        throw new Error(`${field}[${i}] must be a string`);
      }
      return item.trim();
    })
    .filter(Boolean);
}

/** Validate / coerce unknown JSON into a LanePersona; throws on hard failures. */
export function normalizeLanePersona(
  raw: unknown,
  opts?: { fallbackLane?: EngageKind; fallbackId?: string }
): LanePersona {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("persona pack must be an object");
  }
  const o = raw as Record<string, unknown>;
  const lane = normalizeEngageKind(
    typeof o.lane === "string"
      ? o.lane
      : opts?.fallbackLane ?? DEFAULT_ENGAGE_KIND
  );
  const idRaw =
    typeof o.id === "string" && o.id.trim()
      ? o.id.trim()
      : opts?.fallbackId?.trim() || `${lane}.default`;
  const stance = typeof o.stance === "string" ? o.stance.trim() : "";
  if (!stance) throw new Error("persona.stance is required");
  const judgment = asStringList(o.judgment, "judgment");
  const rhythm = asStringList(o.rhythm, "rhythm");
  const bans = asStringList(o.bans, "bans");
  if (judgment.length < 1) {
    throw new Error("persona.judgment needs at least one item");
  }
  if (rhythm.length < 1) {
    throw new Error("persona.rhythm needs at least one item");
  }
  if (bans.length < 1) {
    throw new Error("persona.bans needs at least one item");
  }
  const authorizedFacts =
    o.authorizedFacts === undefined
      ? []
      : asStringList(o.authorizedFacts, "authorizedFacts");
  return {
    id: idRaw,
    lane,
    stance,
    judgment,
    rhythm,
    bans,
    authorizedFacts,
  };
}

export function parsePersonaPacksFile(raw: unknown): PersonaPacksFile {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("persona packs file must be an object");
  }
  const o = raw as Record<string, unknown>;
  const packsRaw = o.packs;
  if (packsRaw != null && !Array.isArray(packsRaw)) {
    throw new Error("packs must be an array");
  }
  const packs: LanePersona[] = [];
  const seen = new Set<string>();
  for (const item of packsRaw ?? []) {
    const p = normalizeLanePersona(item);
    if (seen.has(p.id)) {
      throw new Error(`duplicate persona pack id: ${p.id}`);
    }
    seen.add(p.id);
    packs.push(p);
  }
  const activeByLane: Partial<Record<EngageKind, string>> = {};
  const activeRaw = o.activeByLane;
  if (
    activeRaw != null &&
    typeof activeRaw === "object" &&
    !Array.isArray(activeRaw)
  ) {
    for (const lane of ["help", "presence", "create"] as const) {
      const v = (activeRaw as Record<string, unknown>)[lane];
      if (typeof v === "string" && v.trim()) {
        activeByLane[lane] = v.trim();
      }
    }
  }
  const updatedAt =
    typeof o.updatedAt === "string" && o.updatedAt.trim()
      ? o.updatedAt.trim()
      : new Date().toISOString();
  return {
    version: PERSONA_PACKS_VERSION,
    updatedAt,
    activeByLane,
    packs,
  };
}

type SyncCache = { path: string; mtimeMs: number; file: PersonaPacksFile };
let syncCache: SyncCache | null = null;

export function invalidatePersonaPacksCache(): void {
  syncCache = null;
}

/** Sync read for draft-time resolvePersona (mtime-cached). */
export function readPersonaPacksSync(filePath: string): PersonaPacksFile {
  try {
    const st = fs.statSync(filePath);
    if (
      syncCache &&
      syncCache.path === filePath &&
      syncCache.mtimeMs === st.mtimeMs
    ) {
      return syncCache.file;
    }
    const parsed = parsePersonaPacksFile(
      JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown
    );
    syncCache = { path: filePath, mtimeMs: st.mtimeMs, file: parsed };
    return parsed;
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      const empty = emptyPersonaPacksFile();
      syncCache = { path: filePath, mtimeMs: -1, file: empty };
      return empty;
    }
    console.warn(
      `[persona-packs] failed to read ${filePath}; using defaults:`,
      err instanceof Error ? err.message : err
    );
    return emptyPersonaPacksFile();
  }
}
