import type { CommunityDraft } from "../../types.js";
import { getCommunityConfig, type RedditApisConfig } from "../../reddit/config.js";
import {
  DEFAULT_MAX_GALLERY_IMAGES,
  extractImageUrlsFromListingData,
  redditPostIdFromUrl,
} from "../../reddit/listing-image.js";
import { RedditApisClient } from "../../reddit/redditapis/client.js";
import {
  imageUrlsFromRedditApisPost,
  isRedditApisVideoPost,
} from "../../reddit/redditapis/map-post.js";
import type { RedditApisPost } from "../../reddit/redditapis/types.js";

const IMAGE_HOST_RE =
  /i\.redd\.it|preview\.redd\.it|i\.imgur\.com|imgur\.com\/[A-Za-z0-9]+(\.|$)/i;
const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif)(\?|$)/i;
const GALLERY_RE = /reddit\.com\/gallery\//i;
const VIDEO_RE = /v\.redd\.it|\.gifv(\?|$)/i;

const MAX_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 12_000;

export { DEFAULT_MAX_GALLERY_IMAGES };

export interface ResolveGalleryImagesOpts {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  userAgent?: string;
  maxImages?: number;
  /**
   * When configured, prefer Bearer post-by-id (gallery / CDN `link_url`).
   * www.reddit.com comments JSON is only for unkeyed dogfood, or video stills
   * when redditapis returns a hosted video with no poster.
   */
  redditApis?: RedditApisConfig;
  /** Force www comments JSON even when redditApis is configured (tests / debug). */
  forceWwwJson?: boolean;
  /** Injected post fetch (tests) — skips RedditApisClient. */
  fetchRedditApisPost?: (
    postId: string
  ) => Promise<RedditApisPost | null>;
}

export interface FetchedOpImage {
  /** `data:<mime>;base64,…` for multimodal LLM parts. */
  dataUrl: string;
  mimeType: string;
  sourceUrl: string;
  bytes: number;
}

function isDirectImageUrl(url: string): boolean {
  const u = url.trim();
  if (!u || GALLERY_RE.test(u) || VIDEO_RE.test(u)) return false;
  return IMAGE_HOST_RE.test(u) || IMAGE_EXT_RE.test(u);
}

/**
 * Prefer a scout-resolved CDN URL (`imageUrl`), then a direct `postUrl`.
 * Galleries need {@link resolveOpImageUrlsAsync}.
 */
export function resolveOpImageUrl(draft: {
  imageUrl?: string | null;
  postUrl?: string | null;
  threadUrl?: string | null;
}): string | undefined {
  return resolveOpImageUrls(draft)[0];
}

/** Sync direct URLs only (no gallery JSON). At most one without async resolve. */
export function resolveOpImageUrls(draft: {
  imageUrl?: string | null;
  postUrl?: string | null;
  threadUrl?: string | null;
}): string[] {
  const imageUrl = (draft.imageUrl ?? "").trim();
  if (imageUrl && isDirectImageUrl(imageUrl)) return [imageUrl];

  const postUrl = (draft.postUrl ?? "").trim();
  if (!postUrl) return [];
  if (GALLERY_RE.test(postUrl) || VIDEO_RE.test(postUrl)) return [];
  const permalink = (draft.threadUrl ?? "").trim();
  if (
    permalink &&
    postUrl.replace(/\/+$/, "").toLowerCase() ===
      permalink.replace(/\/+$/, "").toLowerCase()
  ) {
    return [];
  }
  if (isDirectImageUrl(postUrl)) return [postUrl];
  return [];
}

/**
 * Resolve OP image URL(s) via post-by-id (gallery slides, direct CDN
 * `link_url`, or www comments preview JSON).
 *
 * When `REDDITAPIS_API_KEY` is set, uses Bearer post-by-id first. www.reddit.com
 * comments JSON is normally only used when redditapis is unset — except for
 * **hosted video**, where redditapis has no poster field and we try www preview
 * stills as a last resort (may 403 on dogfood).
 */
export async function resolveGalleryImagesViaCommentsJson(
  draft: {
    imageUrl?: string | null;
    postUrl?: string | null;
    threadUrl?: string | null;
  },
  opts?: ResolveGalleryImagesOpts
): Promise<string[]> {
  const postId =
    redditPostIdFromUrl(draft.threadUrl ?? "") ||
    redditPostIdFromUrl(draft.postUrl ?? "");
  if (!postId) return [];

  const maxImages = opts?.maxImages ?? DEFAULT_MAX_GALLERY_IMAGES;
  const redditApis = opts?.redditApis ?? getCommunityConfig().redditApis;
  const useApis =
    !opts?.forceWwwJson && Boolean(redditApis?.configured && redditApis);

  if (useApis) {
    const fromApis = await resolveMediaViaRedditApis(postId, {
      maxImages,
      timeoutMs: opts?.timeoutMs,
      redditApis: redditApis!,
      fetchRedditApisPost: opts?.fetchRedditApisPost,
    });
    if (fromApis.urls.length > 0) return fromApis.urls;

    // Hosted video: typed API has streams but no poster — try www preview once.
    if (fromApis.videoLed) {
      console.warn(
        `[draft:image] video post=${postId} has no still via redditapis; trying www preview`
      );
      return resolveGalleryViaWwwCommentsJson(postId, {
        maxImages,
        timeoutMs: opts?.timeoutMs,
        fetchImpl: opts?.fetchImpl,
        userAgent: opts?.userAgent,
      });
    }
    return [];
  }

  return resolveGalleryViaWwwCommentsJson(postId, {
    maxImages,
    timeoutMs: opts?.timeoutMs,
    fetchImpl: opts?.fetchImpl,
    userAgent: opts?.userAgent,
  });
}

async function resolveMediaViaRedditApis(
  postId: string,
  opts: {
    maxImages: number;
    timeoutMs?: number;
    redditApis: RedditApisConfig;
    fetchRedditApisPost?: (
      postId: string
    ) => Promise<RedditApisPost | null>;
  }
): Promise<{ urls: string[]; videoLed: boolean }> {
  let post: RedditApisPost | null = null;
  try {
    if (opts.fetchRedditApisPost) {
      post = await opts.fetchRedditApisPost(postId);
    } else {
      const client = new RedditApisClient(opts.redditApis);
      const result = await client.getPost(postId, {
        timeoutMs: opts.timeoutMs,
      });
      if (result.post) {
        post = result.post;
      } else {
        console.warn(
          `[draft:image] redditapis post ${postId}: ${result.error ?? `HTTP ${result.status}`}`
        );
      }
    }
  } catch (err) {
    console.warn(
      `[draft:image] redditapis media resolve failed: ${err instanceof Error ? err.message : err}`
    );
    return { urls: [], videoLed: false };
  }

  if (!post) return { urls: [], videoLed: false };
  const urls = imageUrlsFromRedditApisPost(post, opts.maxImages);
  const videoLed = urls.length === 0 && isRedditApisVideoPost(post);
  if (urls.length === 0 && !videoLed) {
    console.warn(
      `[draft:image] unresolved via redditapis post=${postId} (no CDN / gallery_images)`
    );
  }
  return { urls, videoLed };
}

/** www.reddit.com/comments/{id}.json — only when redditapis is unset. */
async function resolveGalleryViaWwwCommentsJson(
  postId: string,
  opts: {
    maxImages: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    userAgent?: string;
  }
): Promise<string[]> {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ua =
    opts.userAgent ??
    "Mozilla/5.0 (compatible; RelayCommunityEngager/0.1; +https://gostylens.app)";
  const url = `https://www.reddit.com/comments/${encodeURIComponent(postId)}.json?raw_json=1&limit=1`;

  let res: Response;
  try {
    res = await fetchImpl(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: "application/json",
        "User-Agent": ua,
      },
    });
  } catch (err) {
    console.warn(
      `[draft:image] gallery json failed: ${err instanceof Error ? err.message : err}`
    );
    return [];
  }
  if (!res.ok) {
    console.warn(`[draft:image] gallery json HTTP ${res.status}`);
    return [];
  }

  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    console.warn("[draft:image] gallery json parse failed");
    return [];
  }

  const listing = Array.isArray(raw) ? raw[0] : raw;
  const children =
    listing &&
    typeof listing === "object" &&
    (listing as { data?: { children?: unknown } }).data?.children;
  if (!Array.isArray(children) || children.length === 0) return [];
  const child = children[0];
  const data =
    child && typeof child === "object"
      ? (child as { data?: Record<string, unknown> }).data
      : undefined;
  if (!data || typeof data !== "object") return [];
  return extractImageUrlsFromListingData(data, opts.maxImages);
}

/** @deprecated Prefer {@link resolveGalleryImagesViaCommentsJson}. */
export async function resolveGalleryImageViaCommentsJson(
  draft: Parameters<typeof resolveGalleryImagesViaCommentsJson>[0],
  opts?: Parameters<typeof resolveGalleryImagesViaCommentsJson>[1]
): Promise<string | undefined> {
  const urls = await resolveGalleryImagesViaCommentsJson(draft, opts);
  return urls[0];
}

/**
 * Sync prefer + async post-by-id fallback (gallery, bare image, video still).
 * Any draft with a comments/gallery id can re-fetch media when scout left
 * `imageUrl` empty.
 */
export async function resolveOpImageUrlsAsync(
  draft: {
    imageUrl?: string | null;
    postUrl?: string | null;
    threadUrl?: string | null;
  },
  opts?: ResolveGalleryImagesOpts
): Promise<string[]> {
  const maxImages = opts?.maxImages ?? DEFAULT_MAX_GALLERY_IMAGES;
  const direct = resolveOpImageUrls(draft);
  if (direct.length > 0) return direct.slice(0, maxImages);

  const postId =
    redditPostIdFromUrl(draft.threadUrl ?? "") ||
    redditPostIdFromUrl(draft.postUrl ?? "");
  if (!postId) return [];

  return resolveGalleryImagesViaCommentsJson(draft, opts);
}

/** @deprecated Prefer {@link resolveOpImageUrlsAsync}. */
export async function resolveOpImageUrlAsync(
  draft: Parameters<typeof resolveOpImageUrlsAsync>[0],
  opts?: Parameters<typeof resolveOpImageUrlsAsync>[1]
): Promise<string | undefined> {
  const urls = await resolveOpImageUrlsAsync(draft, opts);
  return urls[0];
}

function sniffMime(buf: Uint8Array, fallbackUrl: string): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46
  ) {
    return "image/gif";
  }
  if (/\.png(\?|$)/i.test(fallbackUrl)) return "image/png";
  if (/\.webp(\?|$)/i.test(fallbackUrl)) return "image/webp";
  if (/\.gif(\?|$)/i.test(fallbackUrl)) return "image/gif";
  return "image/jpeg";
}

/**
 * Download OP image bytes and return a data URL for vision drafts.
 * Fail-open: returns null on timeout / non-image / oversized responses.
 */
export async function fetchOpImageAsDataUrl(
  url: string,
  opts?: {
    timeoutMs?: number;
    maxBytes?: number;
    fetchImpl?: typeof fetch;
  }
): Promise<FetchedOpImage | null> {
  const timeoutMs = opts?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? MAX_BYTES;
  const fetchImpl = opts?.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await fetchImpl(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "User-Agent":
          "Mozilla/5.0 (compatible; RelayCommunityEngager/0.1; +https://gostylens.app)",
      },
    });
  } catch (err) {
    console.warn(
      `[draft:image] fetch failed: ${err instanceof Error ? err.message : err}`
    );
    return null;
  }

  if (!res.ok) {
    console.warn(`[draft:image] HTTP ${res.status} for ${url.slice(0, 120)}`);
    return null;
  }

  const contentType = (res.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  if (contentType && !contentType.startsWith("image/")) {
    console.warn(`[draft:image] non-image content-type=${contentType}`);
    return null;
  }

  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
    console.warn(
      `[draft:image] skip bytes=${buf.byteLength} (max=${maxBytes})`
    );
    return null;
  }

  const mimeType =
    contentType && contentType.startsWith("image/")
      ? contentType
      : sniffMime(buf, url);
  const dataUrl = `data:${mimeType};base64,${Buffer.from(buf).toString("base64")}`;
  return {
    dataUrl,
    mimeType,
    sourceUrl: url,
    bytes: buf.byteLength,
  };
}

export type LoadDraftOpImagesOptions = Parameters<
  typeof fetchOpImageAsDataUrl
>[1] &
  Pick<
    ResolveGalleryImagesOpts,
    | "userAgent"
    | "maxImages"
    | "redditApis"
    | "forceWwwJson"
    | "fetchRedditApisPost"
  >;

/** Resolve + fetch up to {@link DEFAULT_MAX_GALLERY_IMAGES} OP images. */
export async function loadDraftOpImages(
  draft: Pick<CommunityDraft, "postUrl" | "threadUrl" | "imageUrl">,
  opts?: LoadDraftOpImagesOptions
): Promise<FetchedOpImage[]> {
  const maxImages = opts?.maxImages ?? DEFAULT_MAX_GALLERY_IMAGES;
  const urls = await resolveOpImageUrlsAsync(draft, {
    timeoutMs: opts?.timeoutMs,
    fetchImpl: opts?.fetchImpl,
    userAgent: opts?.userAgent,
    maxImages,
    redditApis: opts?.redditApis,
    forceWwwJson: opts?.forceWwwJson,
    fetchRedditApisPost: opts?.fetchRedditApisPost,
  });
  if (urls.length === 0) return [];

  const out: FetchedOpImage[] = [];
  for (const url of urls) {
    if (out.length >= maxImages) break;
    const img = await fetchOpImageAsDataUrl(url, opts);
    if (img) out.push(img);
  }
  return out;
}

/** Resolve + fetch first usable OP image; null when none. */
export async function loadDraftOpImage(
  draft: Pick<CommunityDraft, "postUrl" | "threadUrl" | "imageUrl">,
  opts?: LoadDraftOpImagesOptions
): Promise<FetchedOpImage | null> {
  const imgs = await loadDraftOpImages(draft, {
    ...opts,
    maxImages: 1,
  });
  return imgs[0] ?? null;
}
