import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  longPollAbortMs,
  TelegramClient,
  TELEGRAM_LONG_POLL_GRACE_MS,
} from "../src/client.js";

function jsonOk(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("longPollAbortMs", () => {
  it("adds grace to poll timeout seconds", () => {
    assert.equal(longPollAbortMs(25, 15_000), 40_000);
    assert.equal(longPollAbortMs(25), 25_000 + TELEGRAM_LONG_POLL_GRACE_MS);
  });
});

describe("TelegramClient AbortSignal", () => {
  it("aborts a hung fetch and surfaces a timeout error", async () => {
    const client = new TelegramClient("test-token", {
      httpTimeoutMs: 50,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          const fail = () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (signal?.aborted) {
            fail();
            return;
          }
          signal?.addEventListener("abort", fail, { once: true });
        }),
    });
    await assert.rejects(
      () => client.sendMessage({ chat_id: 1, text: "hi" }),
      /timed out after 50ms/
    );
  });

  it("uses long-poll abort budget for getUpdates", async () => {
    let seenSignal: AbortSignal | undefined;
    const client = new TelegramClient("test-token", {
      longPollGraceMs: 30,
      fetch: (_url, init) => {
        const signal = init?.signal ?? undefined;
        seenSignal = signal ?? undefined;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
    });
    // timeoutSec=0 → abort after grace only (30ms)
    await assert.rejects(() => client.getUpdates(0, 0), /timed out after 30ms/);
    assert.ok(seenSignal);
  });

  it("serializes concurrent getUpdates so only one fetch runs at a time", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const client = new TelegramClient("test-token", {
      longPollGraceMs: 5_000,
      fetch: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 40));
        inFlight -= 1;
        return jsonOk([]);
      },
    });
    await Promise.all([
      client.getUpdates(0, 0),
      client.getUpdates(1, 0),
      client.getUpdates(2, 0),
    ]);
    assert.equal(maxInFlight, 1);
  });

  it("returns Bot API result on success", async () => {
    const client = new TelegramClient("test-token", {
      fetch: async () =>
        jsonOk({
          message_id: 9,
          date: 1,
          chat: { id: 1, type: "private" },
          text: "ok",
        }),
    });
    const msg = await client.sendMessage({ chat_id: 1, text: "ok" });
    assert.equal(msg.message_id, 9);
    assert.equal(msg.text, "ok");
  });

  it("maps Telegram ok:false to an error", async () => {
    const client = new TelegramClient("test-token", {
      fetch: async () =>
        new Response(
          JSON.stringify({ ok: false, description: "Unauthorized" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
    });
    await assert.rejects(
      () => client.sendMessage({ chat_id: 1, text: "x" }),
      /Unauthorized/
    );
  });
});
