import type {
  CollectionAdapter,
  GetResult,
  ListFilter,
  ListResult,
  SourceConfig,
} from "@relay/admin-shell";
import {
  PersonaPacksStore,
  type EffectivePersonaRow,
  type PersonaRevisionMeta,
} from "../policy/persona-packs-store.js";
import { assertFileSource } from "./sources.js";

async function toGet(
  store: PersonaPacksStore,
  row: EffectivePersonaRow
): Promise<GetResult> {
  const p = row.persona;
  let recentRevisions: PersonaRevisionMeta[] = [];
  try {
    recentRevisions = await store.listRevisions(p.id, 5);
  } catch {
    recentRevisions = [];
  }
  return {
    record: {
      ...p,
      active: row.active,
      overridden: row.overridden,
      recentRevisions,
    },
    detail: {
      kind: "persona-pack",
      title: p.id,
      subtitle: `${p.lane} · ${row.active ? "active" : "inactive"}${
        row.overridden ? " · overridden" : " · built-in"
      }${
        recentRevisions.length
          ? ` · ${recentRevisions.length} recent revision(s)`
          : ""
      }`,
      editable: ["stance", "judgment", "rhythm", "bans", "authorizedFacts"],
    },
  };
}

/**
 * Admin collection for lane draft personas.
 * Source path = packs.json (file).
 */
export function createCommunityPersonasCollection(
  source: SourceConfig
): CollectionAdapter {
  assertFileSource(source, "personas");
  const store = new PersonaPacksStore(source.path);

  return {
    id: "personas",
    label: "Personas",
    source,
    capabilities: {
      list: true,
      get: true,
      patch: true,
      actions: ["set_active", "reset", "list_revisions", "restore"],
    },

    async list(filter: ListFilter = {}): Promise<ListResult> {
      let rows = await store.list();
      if (typeof filter.lane === "string" && filter.lane.trim()) {
        const lane = filter.lane.trim().toLowerCase();
        rows = rows.filter((r) => r.persona.lane === lane);
      }
      if (typeof filter.limit === "number" && filter.limit >= 0) {
        rows = rows.slice(0, filter.limit);
      }
      return {
        columns: [
          { key: "lane", label: "Lane" },
          { key: "id", label: "Id" },
          { key: "active", label: "Active" },
          { key: "overridden", label: "Override" },
          { key: "stance", label: "Stance" },
        ],
        rows: rows.map((r) => ({
          id: r.persona.id,
          lane: r.persona.lane,
          active: r.active ? "yes" : "no",
          overridden: r.overridden ? "yes" : "no",
          stance: r.persona.stance.slice(0, 72),
        })),
      };
    },

    async get(id: string): Promise<GetResult | null> {
      const row = await store.get(id);
      return row ? toGet(store, row) : null;
    },

    async patch(
      id: string,
      body: Record<string, unknown>
    ): Promise<GetResult> {
      const row = await store.patch(id, body);
      return toGet(store, row);
    },

    async action(
      name: string,
      id: string,
      body: Record<string, unknown> = {}
    ): Promise<GetResult> {
      if (name === "set_active") {
        return toGet(store, await store.setActive(id));
      }
      if (name === "reset") {
        return toGet(store, await store.reset(id));
      }
      if (name === "list_revisions") {
        const row = await store.get(id);
        if (!row) throw new Error(`Persona pack not found: ${id}`);
        const revisions = await store.listRevisions(id);
        return {
          record: {
            id: row.persona.id,
            lane: row.persona.lane,
            revisions,
          },
          detail: {
            kind: "persona-revisions",
            title: `${row.persona.id} revisions`,
            subtitle: `${revisions.length} revision(s)`,
            editable: [],
          },
        };
      }
      if (name === "restore") {
        const revisionId =
          typeof body.revisionId === "string"
            ? body.revisionId
            : typeof body.id === "string"
              ? body.id
              : "";
        if (!revisionId.trim()) {
          throw new Error("restore requires body.revisionId");
        }
        const note = typeof body.note === "string" ? body.note : undefined;
        return toGet(
          store,
          await store.restore(id, revisionId.trim(), note)
        );
      }
      throw new Error(`Unknown action: ${name}`);
    },
  };
}
