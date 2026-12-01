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
} from "../policy/persona-packs-store.js";
import { assertFileSource } from "./sources.js";

function toGet(row: EffectivePersonaRow): GetResult {
  const p = row.persona;
  return {
    record: {
      ...p,
      active: row.active,
      overridden: row.overridden,
    },
    detail: {
      kind: "persona-pack",
      title: p.id,
      subtitle: `${p.lane} · ${row.active ? "active" : "inactive"}${
        row.overridden ? " · overridden" : " · built-in"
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
      actions: ["set_active", "reset"],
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
      return row ? toGet(row) : null;
    },

    async patch(
      id: string,
      body: Record<string, unknown>
    ): Promise<GetResult> {
      const row = await store.patch(id, body);
      return toGet(row);
    },

    async action(
      name: string,
      id: string,
      _body: Record<string, unknown> = {}
    ): Promise<GetResult> {
      if (name === "set_active") {
        return toGet(await store.setActive(id));
      }
      if (name === "reset") {
        return toGet(await store.reset(id));
      }
      throw new Error(`Unknown action: ${name}`);
    },
  };
}
