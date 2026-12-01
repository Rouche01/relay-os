import type { ActionRecord, ActionStore } from "@relay/action-store";
import type { TelegramIdleMessageContext } from "@relay/adapters-telegram";
import {
  markActionPostedAndWatch,
  normalizeCommentPermalink,
  type MarkPostedResult,
} from "../admin/mark-posted.js";
import { truncateTitle } from "../stages/execute/manual-notify.js";
import type { NotifyCardRegistry } from "./notify-card-registry.js";

export const POSTED_TELEGRAM_COMMAND = {
  command: "posted",
  description: "Mark manual post with comment URL",
} as const;

export type MarkPostedResolutionPath = "reply" | "armed" | "thread_match";

export type MarkPostedFromTelegramResult =
  | { handled: false }
  | {
      handled: true;
      ok: true;
      actionId: string;
      resolvedBy: MarkPostedResolutionPath;
      postedUrl: string;
      result: MarkPostedResult;
      reply: string;
    }
  | {
      handled: true;
      ok: false;
      reply: string;
      actionId?: string;
    };

export interface MarkPostedFromTelegramDeps {
  registry: NotifyCardRegistry;
  store: ActionStore;
  dataDir?: string;
  nowMs?: number;
}

const SLASH_POSTED_RE = /^\/posted(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i;
const BARE_REDDIT_URL_RE = /^https?:\/\/(?:[a-z0-9-]+\.)?reddit\.com\/\S+$/i;

export interface ParsedPostedInput {
  isSlashCommand: boolean;
  rawUrl: string;
}

/**
 * Detect whether idle Telegram text is a `/posted …` command or bare Reddit URL.
 * Returns `null` when the message should fall through to ops intents.
 */
export function parseMarkPostedTelegramInput(
  text: string
): ParsedPostedInput | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const slash = SLASH_POSTED_RE.exec(trimmed);
  if (slash) {
    return {
      isSlashCommand: true,
      rawUrl: (slash[1] ?? "").trim(),
    };
  }

  if (BARE_REDDIT_URL_RE.test(trimmed)) {
    return {
      isSlashCommand: false,
      rawUrl: trimmed,
    };
  }

  return null;
}

function payloadOf(record: ActionRecord): Record<string, unknown> {
  return record.payload &&
    typeof record.payload === "object" &&
    !Array.isArray(record.payload)
    ? (record.payload as Record<string, unknown>)
    : {};
}

interface ParsedRedditPath {
  normalizedPath: string;
  subreddit?: string;
  postId?: string;
}

function parseRedditUrlPath(raw: string): ParsedRedditPath | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let pathname: string;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://www.reddit.com${trimmed.startsWith("/") ? "" : "/"}${trimmed}`;
    const u = new URL(withScheme);
    if (!/(^|\.)reddit\.com$/i.test(u.hostname)) return null;
    pathname = u.pathname;
  } catch {
    return null;
  }

  const normalizedPath = pathname.replace(/\/+$/, "").toLowerCase();
  const subMatch = /^\/r\/([^/]+)\/comments\/([a-z0-9]+)(?:\/|$)/i.exec(
    normalizedPath
  );
  if (subMatch) {
    return {
      normalizedPath,
      subreddit: subMatch[1]!.toLowerCase(),
      postId: subMatch[2]!.toLowerCase(),
    };
  }
  const shortMatch = /^\/comments\/([a-z0-9]+)(?:\/|$)/i.exec(normalizedPath);
  if (shortMatch) {
    return {
      normalizedPath,
      postId: shortMatch[1]!.toLowerCase(),
    };
  }
  return { normalizedPath };
}

/**
 * True when `threadUrl` is the parent thread (prefix or same Reddit submission id)
 * of `commentPermalink`.
 */
export function threadUrlMatchesPermalink(
  threadUrl: string,
  commentPermalink: string
): boolean {
  const thread = parseRedditUrlPath(threadUrl);
  const posted = parseRedditUrlPath(commentPermalink);
  if (!thread || !posted) return false;

  if (
    thread.normalizedPath &&
    (posted.normalizedPath === thread.normalizedPath ||
      posted.normalizedPath.startsWith(`${thread.normalizedPath}/`))
  ) {
    return true;
  }

  if (thread.postId && posted.postId && thread.postId === posted.postId) {
    if (
      thread.subreddit &&
      posted.subreddit &&
      thread.subreddit !== posted.subreddit
    ) {
      return false;
    }
    return true;
  }

  return false;
}

function formatCandidateLine(record: ActionRecord): string {
  const p = payloadOf(record);
  const sub =
    typeof p.subreddit === "string" && p.subreddit.trim()
      ? `r/${p.subreddit.replace(/^r\//i, "").trim()}`
      : "";
  const title =
    typeof p.threadTitle === "string" && p.threadTitle.trim()
      ? truncateTitle(p.threadTitle, 60)
      : "";
  const bits = [record.id, sub, title].filter(Boolean);
  return `• ${bits.join(" · ")}`;
}

/**
 * Resolve an idle Telegram message into `markActionPostedAndWatch`.
 *
 * Resolution order for Reddit URLs / `/posted <url>`:
 * 1. `replyToMessageId` → card registry → `actionId`
 * 2. Else `consumeAwaiting(user)` → `actionId`
 * 3. Else `/posted <url>` → unique `approved`/`edited` action matching `threadUrl`
 */
export async function tryMarkPostedFromTelegram(
  ctx: TelegramIdleMessageContext,
  deps: MarkPostedFromTelegramDeps
): Promise<MarkPostedFromTelegramResult> {
  const parsed = parseMarkPostedTelegramInput(ctx.text);
  if (!parsed) {
    return { handled: false };
  }

  if (!parsed.rawUrl) {
    return {
      handled: true,
      ok: false,
      reply:
        "Usage: /posted <reddit-comment-url>\n" +
        'Or reply directly to a manual-post card with the comment link (or tap "Mark posted" first).',
    };
  }

  let postedUrl: string;
  try {
    postedUrl = normalizeCommentPermalink(parsed.rawUrl);
  } catch (err) {
    return {
      handled: true,
      ok: false,
      reply: err instanceof Error ? err.message : String(err),
    };
  }

  const nowMs = deps.nowMs ?? Date.now();
  const userKey = ctx.userId ?? ctx.chatId;

  let actionId: string | undefined;
  let resolvedBy: MarkPostedResolutionPath | undefined;

  // 1. Primary: reply to a recorded manual-post notify card
  if (ctx.replyToMessageId != null) {
    const card = await deps.registry.resolveByMessageId(
      ctx.chatId,
      ctx.replyToMessageId,
      { nowMs }
    );
    if (card) {
      actionId = card.actionId;
      resolvedBy = "reply";
    }
  }

  // 2. Secondary: armed via "Mark posted" inline button
  if (!actionId) {
    const armed = await deps.registry.consumeAwaiting(userKey, { nowMs });
    if (armed) {
      actionId = armed;
      resolvedBy = "armed";
    }
  }

  // 3. Escape hatch: `/posted <url>` matches unique approved/edited action by threadUrl
  if (!actionId && parsed.isSlashCommand) {
    const open = await deps.store.list({
      appId: "community-engager",
      status: ["approved", "edited"],
    });
    const matches = open.filter((rec) => {
      const p = payloadOf(rec);
      return (
        typeof p.threadUrl === "string" &&
        threadUrlMatchesPermalink(p.threadUrl, postedUrl)
      );
    });

    if (matches.length === 1) {
      actionId = matches[0]!.id;
      resolvedBy = "thread_match";
    } else if (matches.length > 1) {
      const lines = matches.slice(0, 5).map(formatCandidateLine).join("\n");
      return {
        handled: true,
        ok: false,
        reply:
          `Ambiguous: ${matches.length} approved/edited actions match that thread.\n` +
          `${lines}\n` +
          'Reply directly to the specific manual-post card or tap "Mark posted" on it.',
      };
    } else {
      const recent = open.slice(0, 5).map(formatCandidateLine).join("\n");
      return {
        handled: true,
        ok: false,
        reply:
          open.length > 0
            ? `No approved/edited action matched that thread URL.\nOpen candidates:\n${recent}\nReply directly to the card or tap "Mark posted" on it.`
            : "No approved/edited actions found to match that URL.",
      };
    }
  }

  if (!actionId || !resolvedBy) {
    return {
      handled: true,
      ok: false,
      reply:
        "Could not bind that Reddit link to a manual-post card.\n" +
        'Reply directly to the card, tap "Mark posted" on it first, or send /posted <url>.',
    };
  }

  try {
    const result = await markActionPostedAndWatch(deps.store, actionId, {
      postedUrl,
      dataDir: deps.dataDir,
      nowMs,
    });
    await deps.registry.removeByActionId(actionId, { nowMs });

    const p = payloadOf(result.record);
    const sub =
      typeof p.subreddit === "string" && p.subreddit.trim()
        ? ` · r/${p.subreddit.replace(/^r\//i, "").trim()}`
        : "";
    const headline = result.alreadyPosted
      ? `Already marked posted · ${actionId}${sub}`
      : `Marked posted · ${actionId}${sub}`;
    const reply =
      `${headline}\n` +
      `${postedUrl}\n` +
      `Post-watch enrolled: ${result.watchId} (first check ${result.checkAfter})`;

    return {
      handled: true,
      ok: true,
      actionId,
      resolvedBy,
      postedUrl,
      result,
      reply,
    };
  } catch (err) {
    return {
      handled: true,
      ok: false,
      actionId,
      reply: `Could not mark posted (${actionId}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}
