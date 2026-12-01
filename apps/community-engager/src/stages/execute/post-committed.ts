import { recordPromoLedgerPost } from "../../policy/promo-ratio.js";
import { recordHelpCommentPosted } from "../../policy/warmup.js";
import {
  normalizeEngageKind,
  type EngageKind,
  type PromoIntensity,
} from "../../types.js";

export interface PostCommittedInput {
  intensity: PromoIntensity;
  kind?: EngageKind | string | null;
  subreddit?: string;
  jobId?: string;
  windowDays: number;
  postedAt?: string;
  nowMs?: number;
}

export interface PostCommittedResult {
  /** New total help comments recorded (set only when intensity === 0 and write succeeded). */
  warmupHelpTotal?: number;
  /** Remaining entries in the promo ledger window (set when write succeeded). */
  promoWindowEntries?: number;
}

/** Coerce unknown intensity values into a valid PromoIntensity (default 0). */
export function normalizePromoIntensity(raw: unknown): PromoIntensity {
  const n = Number(raw);
  return n === 2 ? 2 : n === 1 ? 1 : 0;
}

/**
 * Shared post-commit ledger updates for both live auto-execute and manual
 * `mark_posted`:
 * - intensity 0 → advance local warmup help-comment counter
 * - always → append to the rolling promo-ratio ledger
 */
export async function recordPostCommitted(
  dataDir: string,
  input: PostCommittedInput
): Promise<PostCommittedResult> {
  const intensity = normalizePromoIntensity(input.intensity);
  const kind = normalizeEngageKind(input.kind);
  const out: PostCommittedResult = {};

  // Live / manual intensity-0 posts advance the local help-comment warmup counter.
  if (intensity === 0) {
    try {
      const total = await recordHelpCommentPosted(dataDir);
      out.warmupHelpTotal = total;
      console.log(`[warmup] help comment recorded (total=${total})`);
    } catch (err) {
      console.warn("[warmup] failed to record help comment:", err);
    }
  }

  // Every committed post (help or promo) updates the rolling promo-ratio ledger.
  try {
    const n = await recordPromoLedgerPost(dataDir, {
      intensity,
      jobId: input.jobId,
      subreddit: input.subreddit,
      kind,
      windowDays: input.windowDays,
      postedAt: input.postedAt,
      nowMs: input.nowMs,
    });
    out.promoWindowEntries = n;
    console.log(
      `[promo] ledger recorded intensity=${intensity} kind=${kind} (windowEntries=${n})`
    );
  } catch (err) {
    console.warn("[promo] failed to record ledger entry:", err);
  }

  return out;
}
