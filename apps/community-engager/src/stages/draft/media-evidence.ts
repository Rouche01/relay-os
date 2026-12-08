/**
 * Durable detect-vs-attach signals for draft run evidence / ThinkPad exports.
 */

import type { CommunityDraft } from "../../types.js";
import { resolveOpImageUrls } from "./op-image.js";
import { inferOpMedia, type OpMediaKind } from "./op-media.js";

export type ImageFailReason =
  | "no_url"
  | "gallery_unresolved"
  | "fetch_failed"
  | "too_large"
  | "skipped_gate"
  /** Hosted video with no resolvable still/poster. */
  | "video_no_still"
  /** Media-led draft aborted because the LLM call failed (pixels may still be attached). */
  | "llm_failed";

export interface DraftMediaEvidence {
  opMediaKind: OpMediaKind;
  imageAttached: boolean;
  imageCount: number;
  imageFailReason?: ImageFailReason;
}

const GALLERY_RE = /reddit\.com\/gallery\//i;

export function inferOpMediaKindForDraft(
  draft: Pick<
    CommunityDraft,
    "threadTitle" | "opText" | "postUrl" | "threadUrl" | "opMediaHint"
  >
): OpMediaKind {
  const inferred = inferOpMedia({
    title: draft.threadTitle,
    opText: draft.opText,
    postUrl: draft.postUrl,
    permalink: draft.threadUrl,
  });
  if (inferred.kind !== "none") return inferred.kind;
  // Scout may have set a hint without a CDN URL we can re-infer.
  if (draft.opMediaHint?.trim()) return "image";
  return "none";
}

/**
 * Classify attach outcome after (or without) {@link loadDraftOpImages}.
 * Fail reason is set only when media was expected / attempted and pixels are missing.
 */
export function buildDraftMediaEvidence(input: {
  draft: Pick<
    CommunityDraft,
    "threadTitle" | "opText" | "postUrl" | "threadUrl" | "imageUrl" | "opMediaHint"
  >;
  imageCount: number;
  /** True when loadDraftOpImages threw (treated as fetch failure). */
  loadThrew?: boolean;
  /**
   * When true, skip classifying a fail reason (e.g. text override / create body
   * that never attempted image load). Still reports kind + attached=false.
   */
  loadSkipped?: boolean;
  /** Explicit override (e.g. skip gate). */
  imageFailReason?: ImageFailReason;
}): DraftMediaEvidence {
  const opMediaKind = inferOpMediaKindForDraft(input.draft);
  const imageCount = Math.max(0, input.imageCount | 0);
  const imageAttached = imageCount > 0;

  // Explicit reason wins (e.g. llm_failed after pixels attached, or skipped_gate).
  if (input.imageFailReason) {
    return {
      opMediaKind,
      imageAttached,
      imageCount,
      imageFailReason: input.imageFailReason,
    };
  }

  if (imageAttached) {
    return { opMediaKind, imageAttached: true, imageCount };
  }

  if (input.loadSkipped) {
    return { opMediaKind, imageAttached: false, imageCount: 0 };
  }

  const mediaExpected = opMediaKind !== "none";
  if (!mediaExpected && !input.loadThrew) {
    return { opMediaKind, imageAttached: false, imageCount: 0 };
  }

  const postUrl = (input.draft.postUrl ?? "").trim();
  const direct = resolveOpImageUrls(input.draft);

  let imageFailReason: ImageFailReason;
  if (input.loadThrew) {
    imageFailReason = "fetch_failed";
  } else if (opMediaKind === "video") {
    imageFailReason = "video_no_still";
  } else if (GALLERY_RE.test(postUrl) || opMediaKind === "gallery") {
    imageFailReason = "gallery_unresolved";
  } else if (direct.length === 0) {
    imageFailReason = "no_url";
  } else {
    imageFailReason = "fetch_failed";
  }

  return {
    opMediaKind,
    imageAttached: false,
    imageCount: 0,
    imageFailReason,
  };
}
