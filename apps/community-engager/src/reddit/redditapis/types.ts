/**
 * Subset of redditapis.com listing post fields we consume.
 * @see https://docs.redditapis.com/docs/listings/posts
 */
export interface RedditApisCrosspostOrigin {
  id?: string;
  name?: string;
  title?: string;
  permalink?: string;
  url?: string;
  link_url?: string | null;
  text?: string;
  subreddit?: string;
}

/** One slide from redditapis `gallery_images` (listing / post-by-id). */
export interface RedditApisGalleryImage {
  id?: string;
  /** Direct `i.redd.it` (or largest preview) when Reddit names a type. */
  url?: string;
  preview_url?: string;
  width?: number;
  height?: number;
  caption?: string | null;
}

export interface RedditApisPost {
  id?: string;
  name?: string;
  title?: string;
  author?: string;
  permalink?: string;
  url?: string;
  /** External / media destination (i.redd.it, gallery, …). Null for pure self posts. */
  link_url?: string | null;
  text?: string;
  subreddit?: string;
  comments?: number;
  /** Net score / upvotes when the API provides it. */
  score?: number;
  created_utc?: number;
  stickied?: boolean;
  locked?: boolean;
  over_18?: boolean;
  is_self?: boolean;
  is_crosspost?: boolean;
  crosspost_origin?: RedditApisCrosspostOrigin | null;
  /** True for multi-image gallery posts when the API says so. */
  is_gallery?: boolean | null;
  /** Gallery slides in display order (`null` when not a gallery). */
  gallery_images?: RedditApisGalleryImage[] | null;
}

export interface RedditApisPostsResponse {
  posts?: RedditApisPost[];
  after?: string | null;
}
