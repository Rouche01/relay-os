import type { RedditListingPost } from "../client.js";
import { isDirectImageUrl } from "../listing-image.js";
import type { RedditApisPost } from "./types.js";

/**
 * Direct CDN URLs from redditapis `gallery_images` (display order, capped).
 */
export function galleryUrlsFromRedditApisPost(
  post: Pick<RedditApisPost, "gallery_images">,
  maxImages = 5
): string[] {
  const imgs = post.gallery_images;
  if (!Array.isArray(imgs) || imgs.length === 0) return [];
  const cap = Math.max(1, Math.floor(maxImages) || 5);
  const out: string[] = [];
  for (const g of imgs) {
    if (out.length >= cap) break;
    if (!g || typeof g !== "object") continue;
    const raw = String(g.url ?? g.preview_url ?? "").trim();
    if (raw && isDirectImageUrl(raw)) out.push(raw);
  }
  return out;
}

/**
 * Any fetchable OP image URLs from a redditapis post (gallery slides, then
 * direct `link_url` / crosspost origin). Does not invent video posters —
 * hosted video has no still in the typed API shape.
 */
export function imageUrlsFromRedditApisPost(
  post: RedditApisPost,
  maxImages = 5
): string[] {
  const cap = Math.max(1, Math.floor(maxImages) || 5);
  const gallery = galleryUrlsFromRedditApisPost(post, cap);
  if (gallery.length > 0) return gallery;

  const mediaUrl = resolveRedditApisMediaUrl(post);
  if (mediaUrl && isDirectImageUrl(mediaUrl)) return [mediaUrl];

  return [];
}

/** True when the post is Reddit-hosted video (API flag or v.redd.it link). */
export function isRedditApisVideoPost(post: RedditApisPost): boolean {
  if (post.is_video === true) return true;
  const mediaUrl = resolveRedditApisMediaUrl(post);
  return /v\.redd\.it|\.gifv(\?|$)/i.test(mediaUrl);
}

/** Normalize permalink to a full reddit.com URL. */
export function normalizeRedditPermalink(
  permalink: string,
  fallbackUrl?: string
): string {
  const raw = (permalink || fallbackUrl || "").trim();
  if (!raw) return "";
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  const path = raw.startsWith("/") ? raw : `/${raw}`;
  return `https://www.reddit.com${path}`;
}

/**
 * Prefer the media/external destination Reddit attached to the post.
 * Crossposts often leave `link_url` null on the wrapper — fall back to origin.
 */
export function resolveRedditApisMediaUrl(post: RedditApisPost): string {
  const direct = String(post.link_url ?? "").trim();
  if (direct) return direct;
  const origin = post.crosspost_origin;
  if (origin && typeof origin === "object") {
    const fromOrigin = String(origin.link_url ?? "").trim();
    if (fromOrigin) return fromOrigin;
  }
  return "";
}

/**
 * Map a redditapis listing post → shared {@link RedditListingPost}
 * (`text` → selftext, `comments` → numComments, `link_url` → media `url`).
 * Direct CDN `link_url` also fills {@link RedditListingPost.imageUrl} so draft
 * multimodal fetch does not depend on www listing preview JSON.
 */
export function mapRedditApisPost(post: RedditApisPost): RedditListingPost | null {
  const id = String(post.id ?? "").trim();
  if (!id) return null;

  const name = String(post.name ?? "").trim() || `t3_${id}`;
  const subreddit = String(post.subreddit ?? "")
    .replace(/^r\//i, "")
    .trim();
  const permalink = normalizeRedditPermalink(
    String(post.permalink ?? ""),
    String(post.url ?? "")
  );
  const mediaUrl = resolveRedditApisMediaUrl(post);
  const linkOrPermalink = mediaUrl || permalink;
  const imageUrl = imageUrlsFromRedditApisPost(post, 1)[0];
  const numComments = Number(post.comments);
  const score = Number(post.score);
  const createdUtc = Number(post.created_utc);
  const isSelf =
    typeof post.is_self === "boolean"
      ? post.is_self
      : mediaUrl
        ? false
        : undefined;

  return {
    id,
    name,
    subreddit,
    title: String(post.title ?? ""),
    selftext: String(post.text ?? ""),
    url: linkOrPermalink,
    permalink: permalink || linkOrPermalink,
    createdUtc: Number.isFinite(createdUtc) ? createdUtc : 0,
    author: String(post.author ?? ""),
    numComments: Number.isFinite(numComments) ? numComments : undefined,
    score: Number.isFinite(score) ? score : undefined,
    ...(isSelf !== undefined ? { isSelf } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
}

export function mapRedditApisPosts(posts: RedditApisPost[]): RedditListingPost[] {
  const out: RedditListingPost[] = [];
  for (const p of posts) {
    const mapped = mapRedditApisPost(p);
    if (mapped) out.push(mapped);
  }
  return out;
}
