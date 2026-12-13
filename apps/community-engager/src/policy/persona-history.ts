/**
 * File-backed persona pack revisions under
 * `{personasDir}/history/{packId}/{revisionId}.json`.
 */

import fsp from "node:fs/promises";
import path from "node:path";
import { normalizeEngageKind, type EngageKind } from "../types.js";
import type { LanePersona } from "./persona.js";
import { normalizeLanePersona } from "./persona-packs-format.js";

export const PERSONA_HISTORY_MAX = 30;

export type PersonaHistoryAction = "patch" | "reset" | "restore";

export interface PersonaRevisionRecord {
  revisionId: string;
  savedAt: string;
  action: PersonaHistoryAction;
  packId: string;
  lane: EngageKind;
  persona: LanePersona;
  note?: string;
}

export interface PersonaRevisionMeta {
  revisionId: string;
  savedAt: string;
  action: PersonaHistoryAction;
  packId: string;
  lane: EngageKind;
  note?: string;
}

/** `…/personas/packs.json` → `…/personas/history`. */
export function personaHistoryRoot(packsFilePath: string): string {
  return path.join(path.dirname(packsFilePath), "history");
}

export function personaHistoryDir(
  packsFilePath: string,
  packId: string
): string {
  return path.join(personaHistoryRoot(packsFilePath), sanitizePackId(packId));
}

function sanitizePackId(packId: string): string {
  const id = packId.trim();
  if (!id || id.includes("..") || id.includes("/") || id.includes("\\")) {
    throw new Error(`Invalid persona pack id for history: ${packId}`);
  }
  return id;
}

/** Canonical compare so no-op patches skip a revision. */
export function personasEqual(a: LanePersona, b: LanePersona): boolean {
  return stablePersonaJson(a) === stablePersonaJson(b);
}

function stablePersonaJson(p: LanePersona): string {
  return JSON.stringify({
    id: p.id,
    lane: p.lane,
    stance: p.stance,
    judgment: p.judgment,
    rhythm: p.rhythm,
    bans: p.bans,
    authorizedFacts: p.authorizedFacts ?? [],
  });
}

function newRevisionId(now = new Date()): string {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "");
  // yyyyMMddTHHmmss + millis + short random for collide safety
  const ms = String(now.getUTCMilliseconds()).padStart(3, "0");
  const rand = Math.random().toString(36).slice(2, 6);
  return `${iso}${ms}_${rand}`;
}

export async function writePersonaRevision(input: {
  packsFilePath: string;
  action: PersonaHistoryAction;
  persona: LanePersona;
  note?: string;
  now?: Date;
}): Promise<PersonaRevisionRecord | null> {
  const packId = sanitizePackId(input.persona.id);
  const dir = personaHistoryDir(input.packsFilePath, packId);
  await fsp.mkdir(dir, { recursive: true });

  const now = input.now ?? new Date();
  let revisionId = newRevisionId(now);
  let filePath = path.join(dir, `${revisionId}.json`);
  for (let i = 0; i < 5; i++) {
    try {
      await fsp.access(filePath);
      revisionId = newRevisionId(new Date(now.getTime() + i + 1));
      filePath = path.join(dir, `${revisionId}.json`);
    } catch {
      break;
    }
  }

  const record: PersonaRevisionRecord = {
    revisionId,
    savedAt: now.toISOString(),
    action: input.action,
    packId,
    lane: input.persona.lane,
    persona: input.persona,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
  };

  const tmp = `${filePath}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  await fsp.rename(tmp, filePath);
  await prunePersonaRevisions(input.packsFilePath, packId);
  return record;
}

export async function listPersonaRevisions(
  packsFilePath: string,
  packId: string,
  limit = PERSONA_HISTORY_MAX
): Promise<PersonaRevisionMeta[]> {
  const dir = personaHistoryDir(packsFilePath, packId);
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") return [];
    throw err;
  }

  const metas: PersonaRevisionMeta[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await fsp.readFile(path.join(dir, name), "utf8");
      const rec = parseRevisionRecord(JSON.parse(raw) as unknown);
      metas.push({
        revisionId: rec.revisionId,
        savedAt: rec.savedAt,
        action: rec.action,
        packId: rec.packId,
        lane: rec.lane,
        ...(rec.note ? { note: rec.note } : {}),
      });
    } catch {
      // skip corrupt files
    }
  }

  metas.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  return metas.slice(0, Math.max(0, limit));
}

export async function readPersonaRevision(
  packsFilePath: string,
  packId: string,
  revisionId: string
): Promise<PersonaRevisionRecord> {
  const id = revisionId.trim();
  if (!id || id.includes("..") || id.includes("/") || id.includes("\\")) {
    throw new Error(`Invalid revision id: ${revisionId}`);
  }
  const filePath = path.join(
    personaHistoryDir(packsFilePath, packId),
    `${id}.json`
  );
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    return parseRevisionRecord(JSON.parse(raw) as unknown);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      throw new Error(`Persona revision not found: ${packId}/${id}`);
    }
    throw err;
  }
}

export async function prunePersonaRevisions(
  packsFilePath: string,
  packId: string,
  keep = PERSONA_HISTORY_MAX
): Promise<void> {
  const dir = personaHistoryDir(packsFilePath, packId);
  let names: string[];
  try {
    names = (await fsp.readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") return;
    throw err;
  }
  if (names.length <= keep) return;

  const dated: Array<{ name: string; savedAt: string }> = [];
  for (const name of names) {
    try {
      const raw = await fsp.readFile(path.join(dir, name), "utf8");
      const rec = parseRevisionRecord(JSON.parse(raw) as unknown);
      dated.push({ name, savedAt: rec.savedAt });
    } catch {
      dated.push({ name, savedAt: "" });
    }
  }
  dated.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  for (const drop of dated.slice(keep)) {
    await fsp.unlink(path.join(dir, drop.name)).catch(() => undefined);
  }
}

function parseRevisionRecord(raw: unknown): PersonaRevisionRecord {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("persona revision must be an object");
  }
  const o = raw as Record<string, unknown>;
  const revisionId =
    typeof o.revisionId === "string" ? o.revisionId.trim() : "";
  const savedAt = typeof o.savedAt === "string" ? o.savedAt.trim() : "";
  const action = o.action;
  if (
    action !== "patch" &&
    action !== "reset" &&
    action !== "restore"
  ) {
    throw new Error("persona revision.action invalid");
  }
  if (!revisionId || !savedAt) {
    throw new Error("persona revision missing revisionId/savedAt");
  }
  const persona = normalizeLanePersona(o.persona, {
    fallbackId: typeof o.packId === "string" ? o.packId : undefined,
  });
  const lane = normalizeEngageKind(
    typeof o.lane === "string" ? o.lane : persona.lane
  );
  const note =
    typeof o.note === "string" && o.note.trim() ? o.note.trim() : undefined;
  return {
    revisionId,
    savedAt,
    action,
    packId: persona.id,
    lane,
    persona,
    ...(note ? { note } : {}),
  };
}
