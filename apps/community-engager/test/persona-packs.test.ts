import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createCommunityPersonasCollection } from "../src/admin/personas-collection.js";
import { DEFAULT_HELP_PERSONA, resolvePersona } from "../src/policy/persona.js";
import {
  PERSONA_HISTORY_MAX,
  personaHistoryDir,
} from "../src/policy/persona-history.js";
import {
  PersonaPacksStore,
  invalidatePersonaPacksCache,
} from "../src/policy/persona-packs-store.js";

describe("PersonaPacksStore", () => {
  it("patches stance, resolves override, then reset restores built-in", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-packs-"));
    const file = path.join(dir, "packs.json");
    const store = new PersonaPacksStore(file);

    const patched = await store.patch("help.default", {
      stance: "Edited peer voice for tests.",
    });
    assert.equal(patched.overridden, true);
    assert.equal(patched.persona.stance, "Edited peer voice for tests.");

    invalidatePersonaPacksCache();
    const resolved = resolvePersona({
      kind: "help",
      personaId: "help.default",
      packsPath: file,
    });
    assert.equal(resolved.stance, "Edited peer voice for tests.");

    const reset = await store.reset("help.default");
    assert.equal(reset.overridden, false);
    assert.equal(reset.persona.stance, DEFAULT_HELP_PERSONA.stance);

    invalidatePersonaPacksCache();
    assert.equal(
      resolvePersona({ kind: "help", packsPath: file }).stance,
      DEFAULT_HELP_PERSONA.stance
    );
  });

  it("rejects invalid judgment shape", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-packs-bad-"));
    const store = new PersonaPacksStore(path.join(dir, "packs.json"));
    await assert.rejects(
      () => store.patch("help.default", { judgment: "not-an-array" }),
      /judgment must be an array/
    );
  });

  it("snapshots on patch, skips identical patch, restore rolls back", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-hist-"));
    const file = path.join(dir, "packs.json");
    const store = new PersonaPacksStore(file);

    await store.patch("help.default", {
      stance: "First override stance.",
    });
    let revs = await store.listRevisions("help.default");
    assert.equal(revs.length, 1);
    assert.equal(revs[0]!.action, "patch");
    const builtInRevisionId = revs[0]!.revisionId;

    await store.patch("help.default", {
      stance: "Second override stance.",
    });
    revs = await store.listRevisions("help.default");
    assert.equal(revs.length, 2);

    const beforeNoop = revs.length;
    await store.patch("help.default", {
      stance: "Second override stance.",
    });
    revs = await store.listRevisions("help.default");
    assert.equal(revs.length, beforeNoop);

    const restored = await store.restore("help.default", builtInRevisionId);
    assert.equal(restored.persona.stance, DEFAULT_HELP_PERSONA.stance);
    assert.equal(restored.overridden, true);

    const histDir = personaHistoryDir(file, "help.default");
    const files = (await fs.readdir(histDir)).filter((n) => n.endsWith(".json"));
    assert.ok(files.length >= 3);
  });

  it("prunes history to PERSONA_HISTORY_MAX", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-prune-"));
    const file = path.join(dir, "packs.json");
    const store = new PersonaPacksStore(file);

    for (let i = 0; i < PERSONA_HISTORY_MAX + 5; i++) {
      await store.patch("help.default", {
        stance: `Stance revision ${i}`,
      });
    }
    const revs = await store.listRevisions("help.default");
    assert.equal(revs.length, PERSONA_HISTORY_MAX);
    const histDir = personaHistoryDir(file, "help.default");
    const files = (await fs.readdir(histDir)).filter((n) => n.endsWith(".json"));
    assert.equal(files.length, PERSONA_HISTORY_MAX);
  });
});

describe("personas admin collection", () => {
  it("lists lanes and supports set_active + reset", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-admin-"));
    const file = path.join(dir, "packs.json");
    const col = createCommunityPersonasCollection({
      driver: "file",
      path: file,
    });

    const listed = await col.list();
    assert.equal(listed.rows.length, 3);
    assert.ok(listed.rows.some((r) => r.id === "help.default"));

    await col.patch!("help.default", {
      stance: "Admin-tuned help stance.",
    });
    const got = await col.get("help.default");
    assert.equal((got?.record as { stance?: string }).stance, "Admin-tuned help stance.");
    const recent = (got?.record as { recentRevisions?: unknown[] }).recentRevisions;
    assert.ok(Array.isArray(recent) && recent.length >= 1);

    const activated = await col.action!("set_active", "help.default");
    assert.equal((activated.record as { active?: boolean }).active, true);

    const reset = await col.action!("reset", "help.default");
    assert.equal((reset.record as { overridden?: boolean }).overridden, false);
  });

  it("list_revisions and restore via actions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-admin-hist-"));
    const file = path.join(dir, "packs.json");
    const col = createCommunityPersonasCollection({
      driver: "file",
      path: file,
    });

    await col.patch!("help.default", { stance: "A" });
    await col.patch!("help.default", { stance: "B" });

    const listed = await col.action!("list_revisions", "help.default");
    const revisions = (listed.record as { revisions?: Array<{ revisionId: string }> })
      .revisions;
    assert.ok(revisions && revisions.length >= 2);
    // Newest revision is the pre-B snapshot (stance A).
    const previous = revisions[0]!;

    const restored = await col.action!("restore", "help.default", {
      revisionId: previous.revisionId,
    });
    assert.equal((restored.record as { stance?: string }).stance, "A");
  });
});
