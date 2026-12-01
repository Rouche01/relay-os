import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createCommunityPersonasCollection } from "../src/admin/personas-collection.js";
import { DEFAULT_HELP_PERSONA, resolvePersona } from "../src/policy/persona.js";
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

    const activated = await col.action!("set_active", "help.default");
    assert.equal((activated.record as { active?: boolean }).active, true);

    const reset = await col.action!("reset", "help.default");
    assert.equal((reset.record as { overridden?: boolean }).overridden, false);
  });
});
