/**
 * Durable lane-persona overrides under `{REDDIT_DATA_DIR}/personas/packs.json`.
 */

import fsp from "node:fs/promises";
import path from "node:path";
import { type EngageKind } from "../types.js";
import {
  defaultPersonaPacksPath,
  getPersonaById,
  personaForLane,
  resolvePersonaFromPacks,
  type LanePersona,
} from "./persona.js";
import {
  emptyPersonaPacksFile,
  invalidatePersonaPacksCache,
  normalizeLanePersona,
  parsePersonaPacksFile,
  personasPacksPath,
  PERSONA_PACKS_VERSION,
  type PersonaPacksFile,
} from "./persona-packs-format.js";
import {
  listPersonaRevisions,
  personasEqual,
  PERSONA_HISTORY_MAX,
  readPersonaRevision,
  writePersonaRevision,
  type PersonaHistoryAction,
  type PersonaRevisionMeta,
} from "./persona-history.js";

export {
  emptyPersonaPacksFile,
  invalidatePersonaPacksCache,
  normalizeLanePersona,
  parsePersonaPacksFile,
  personasPacksPath,
  PERSONA_PACKS_VERSION,
  readPersonaPacksSync,
  type PersonaPacksFile,
} from "./persona-packs-format.js";

export {
  listPersonaRevisions,
  PERSONA_HISTORY_MAX,
  personasEqual,
  readPersonaRevision,
  writePersonaRevision,
  type PersonaHistoryAction,
  type PersonaRevisionMeta,
  type PersonaRevisionRecord,
} from "./persona-history.js";

export { defaultPersonaPacksPath, resolvePersonaFromPacks } from "./persona.js";

export interface EffectivePersonaRow {
  persona: LanePersona;
  active: boolean;
  overridden: boolean;
}

function findPack(
  file: PersonaPacksFile,
  id: string
): LanePersona | undefined {
  return file.packs.find((p) => p.id === id);
}

export function listEffectivePersonas(
  file: PersonaPacksFile
): EffectivePersonaRow[] {
  const lanes: EngageKind[] = ["help", "presence", "create"];
  const rows: EffectivePersonaRow[] = [];
  const listedIds = new Set<string>();

  for (const lane of lanes) {
    const activeId =
      file.activeByLane[lane]?.trim() || personaForLane(lane).id;
    const persona = resolvePersonaFromPacks(file, {
      kind: lane,
      personaId: activeId,
    });
    listedIds.add(persona.id);
    rows.push({
      persona,
      active: true,
      overridden: Boolean(findPack(file, persona.id)),
    });
  }

  for (const pack of file.packs) {
    if (listedIds.has(pack.id)) continue;
    const activeId =
      file.activeByLane[pack.lane]?.trim() || personaForLane(pack.lane).id;
    rows.push({
      persona: pack,
      active: pack.id === activeId,
      overridden: true,
    });
  }

  return rows;
}

export class PersonaPacksStore {
  readonly filePath: string;

  constructor(filePath: string = defaultPersonaPacksPath()) {
    this.filePath = filePath;
  }

  async read(): Promise<PersonaPacksFile> {
    try {
      const raw = await fsp.readFile(this.filePath, "utf8");
      return parsePersonaPacksFile(JSON.parse(raw) as unknown);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      if (code === "ENOENT") return emptyPersonaPacksFile();
      throw err;
    }
  }

  async write(file: PersonaPacksFile): Promise<void> {
    const normalized = parsePersonaPacksFile({
      ...file,
      version: PERSONA_PACKS_VERSION,
      updatedAt: new Date().toISOString(),
    });
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    await fsp.writeFile(
      tmp,
      `${JSON.stringify(normalized, null, 2)}\n`,
      "utf8"
    );
    await fsp.rename(tmp, this.filePath);
    invalidatePersonaPacksCache();
  }

  async list(): Promise<EffectivePersonaRow[]> {
    return listEffectivePersonas(await this.read());
  }

  async get(id: string): Promise<EffectivePersonaRow | null> {
    const key = id.trim();
    if (!key) return null;
    const file = await this.read();
    const rows = listEffectivePersonas(file);
    const hit = rows.find((r) => r.persona.id === key);
    if (hit) return hit;
    const builtIn = getPersonaById(key);
    if (!builtIn) return null;
    const activeId =
      file.activeByLane[builtIn.lane]?.trim() ||
      personaForLane(builtIn.lane).id;
    return {
      persona: findPack(file, builtIn.id) ?? builtIn,
      active: builtIn.id === activeId,
      overridden: Boolean(findPack(file, builtIn.id)),
    };
  }

  async patch(
    id: string,
    body: Record<string, unknown>
  ): Promise<EffectivePersonaRow> {
    const file = await this.read();
    const existing = findPack(file, id) ?? getPersonaById(id);
    if (!existing) throw new Error(`Persona pack not found: ${id}`);

    const next = normalizeLanePersona(
      {
        ...existing,
        ...body,
        id: existing.id,
        lane: existing.lane,
        stance: body.stance !== undefined ? body.stance : existing.stance,
        judgment:
          body.judgment !== undefined ? body.judgment : existing.judgment,
        rhythm: body.rhythm !== undefined ? body.rhythm : existing.rhythm,
        bans: body.bans !== undefined ? body.bans : existing.bans,
        authorizedFacts:
          body.authorizedFacts !== undefined
            ? body.authorizedFacts
            : existing.authorizedFacts,
      },
      { fallbackLane: existing.lane, fallbackId: existing.id }
    );

    if (personasEqual(existing, next)) {
      const row = await this.get(next.id);
      if (!row) throw new Error(`Persona pack missing after no-op patch: ${next.id}`);
      return row;
    }

    const note = typeof body.note === "string" ? body.note : undefined;
    await this.snapshotBeforeChange(existing, "patch", note);

    const packs = file.packs.filter((p) => p.id !== next.id);
    packs.push(next);
    await this.write({ ...file, packs });
    const row = await this.get(next.id);
    if (!row) throw new Error(`Persona pack missing after patch: ${next.id}`);
    return row;
  }

  async setActive(id: string): Promise<EffectivePersonaRow> {
    const file = await this.read();
    const pack = findPack(file, id) ?? getPersonaById(id);
    if (!pack) throw new Error(`Persona pack not found: ${id}`);
    await this.write({
      ...file,
      activeByLane: { ...file.activeByLane, [pack.lane]: pack.id },
    });
    const row = await this.get(pack.id);
    if (!row) {
      throw new Error(`Persona pack missing after set_active: ${pack.id}`);
    }
    return row;
  }

  /** Remove file override for this id; clear activeByLane if it pointed here. */
  async reset(id: string): Promise<EffectivePersonaRow> {
    const file = await this.read();
    const builtIn = getPersonaById(id);
    const overridden = findPack(file, id);
    if (overridden) {
      await this.snapshotBeforeChange(overridden, "reset");
    }
    const packs = file.packs.filter((p) => p.id !== id);
    const activeByLane = { ...file.activeByLane };
    for (const lane of Object.keys(activeByLane) as EngageKind[]) {
      if (activeByLane[lane] === id) {
        delete activeByLane[lane];
      }
    }
    await this.write({ ...file, packs, activeByLane });
    if (!builtIn) {
      throw new Error(
        `Custom persona ${id} removed; no built-in to fall back to`
      );
    }
    const row = await this.get(builtIn.id);
    if (!row) throw new Error(`Persona pack missing after reset: ${builtIn.id}`);
    return row;
  }

  async listRevisions(
    id: string,
    limit = PERSONA_HISTORY_MAX
  ): Promise<PersonaRevisionMeta[]> {
    return listPersonaRevisions(this.filePath, id, limit);
  }

  /**
   * Restore a prior revision into packs.json (snapshots current override first).
   * Restores pack body only — does not change activeByLane.
   */
  async restore(
    id: string,
    revisionId: string,
    note?: string
  ): Promise<EffectivePersonaRow> {
    const file = await this.read();
    const existing = findPack(file, id) ?? getPersonaById(id);
    if (!existing) throw new Error(`Persona pack not found: ${id}`);

    const revision = await readPersonaRevision(
      this.filePath,
      existing.id,
      revisionId
    );
    if (revision.persona.id !== existing.id) {
      throw new Error(
        `Revision pack id mismatch: ${revision.persona.id} vs ${existing.id}`
      );
    }
    if (revision.persona.lane !== existing.lane) {
      throw new Error(
        `Revision lane mismatch: ${revision.persona.lane} vs ${existing.lane}`
      );
    }

    const next = normalizeLanePersona(revision.persona, {
      fallbackLane: existing.lane,
      fallbackId: existing.id,
    });
    if (personasEqual(existing, next) && findPack(file, existing.id)) {
      const row = await this.get(existing.id);
      if (!row) throw new Error(`Persona pack missing after no-op restore`);
      return row;
    }

    await this.snapshotBeforeChange(existing, "restore", note);
    const packs = file.packs.filter((p) => p.id !== next.id);
    packs.push(next);
    await this.write({ ...file, packs });
    const row = await this.get(next.id);
    if (!row) throw new Error(`Persona pack missing after restore: ${next.id}`);
    return row;
  }

  private async snapshotBeforeChange(
    persona: LanePersona,
    action: PersonaHistoryAction,
    note?: string
  ): Promise<void> {
    await writePersonaRevision({
      packsFilePath: this.filePath,
      action,
      persona,
      ...(note?.trim() ? { note: note.trim() } : {}),
    });
  }
}
