import path from "node:path";
import type { OpportunityScore } from "../types.js";
import {
  envBool,
  envNumber,
  envString,
  loadAppConfig,
  type CommunityAppConfig,
} from "../app-config.js";

import type { SubredditPlaybook } from "../policy/playbook.js";

/** Allowlisted fashion/styling subs for read scout + soft-mention policy notes. */
export interface SubredditPolicy {
  name: string;
  /** When false, never enqueue (rules ban promo / self-promo risk). */
  rulesOk: boolean;
  note: string;
  /** Operational playbook (rules, plug style, megathreads, plugs/week). */
  playbook?: Partial<SubredditPlaybook>;
}

export const ALLOWLISTED_SUBREDDITS: SubredditPolicy[] = [
  {
    name: "femalefashionadvice",
    rulesOk: true,
    note: "Help-first; soft founder mention OK; avoid hard links unless disclosure + human OK.",
    playbook: {
      rulesSummary:
        "Help-first; soft founder mention OK; avoid hard links unless disclosure + human OK.",
      plugStyle: "mention",
      megathreadPolicy: "help_only",
      maxPlugsPerWeek: 1,
    },
  },
  {
    name: "malefashionadvice",
    rulesOk: true,
    note: "Advice-heavy culture; intensity 0–1 default; disclose if naming a product.",
    playbook: {
      rulesSummary:
        "Advice-heavy; intensity 0–1 default; disclose if naming a product.",
      plugStyle: "mention",
      megathreadPolicy: "skip",
      maxPlugsPerWeek: 1,
    },
  },
  {
    name: "fashion",
    rulesOk: true,
    note: "Broader audience; keep value-without-app high; no spammy hauls.",
    playbook: {
      rulesSummary: "Broader audience; value-without-app high; no spammy hauls.",
      plugStyle: "mention",
      megathreadPolicy: "skip",
      maxPlugsPerWeek: 1,
    },
  },
  {
    name: "OldFashionedFashion",
    rulesOk: true,
    note: "Niche; prefer pure advice unless clearly welcomed.",
    playbook: {
      rulesSummary: "Niche; prefer pure advice unless clearly welcomed.",
      plugStyle: "none",
      megathreadPolicy: "skip",
      maxPlugsPerWeek: 0,
    },
  },
];

export function getSubredditPolicy(name: string): SubredditPolicy | undefined {
  const n = name.replace(/^r\//i, "").toLowerCase();
  return ALLOWLISTED_SUBREDDITS.find((s) => s.name.toLowerCase() === n);
}

export function allowlistedSubNames(): string[] {
  return ALLOWLISTED_SUBREDDITS.filter((s) => s.rulesOk).map((s) => s.name);
}

/**
 * Scout input source.
 * `oauth` is an alias of `reddit`. `redditapis` = third-party read-only listings.
 */
export type ScoutSource =
  | "fixtures"
  | "reddit"
  | "oauth"
  | "redditapis"
  | "browser"
  | "json"
  | "auto";

/** Write (and preferred) transport. */
export type RedditTransport =
  | "auto"
  | "browser"
  | "oauth"
  | "json"
  | "fixtures"
  /** Apron gateway — dry-run evidence only (never posts). */
  | "computer";

/** COMMUNITY_DISCOVER=auto|force|off (true→force, false→off). */
export type DiscoverMode = "auto" | "force" | "off";

/** COMMUNITY_DISCOVER_ON_EMPTY_SCOUT=off|force. */
export type OnEmptyScoutMode = "off" | "force";

/** COMMUNITY_WARMUP=auto|force|off (true→force, false→off). */
export type WarmupMode = "auto" | "force" | "off";

/**
 * COMMUNITY_POST_MODE=manual|auto
 * - auto: Approve → execute (browser/oauth), subject to REDDIT_DRY_RUN
 * - manual: Approve → notify only; human posts on Reddit (no automated write)
 */
export type PostMode = "manual" | "auto";

/** Secrets, paths, and Reddit host toggles (from .env). */
export interface RedditSessionConfig {
  clientId?: string;
  clientSecret?: string;
  username?: string;
  password?: string;
  userAgent: string;
  /**
   * True when OAuth script-app credentials are present
   * (CLIENT_ID + SECRET + username + password).
   */
  oauthConfigured: boolean;
  /** @deprecated Alias of oauthConfigured — kept for older call sites. */
  configured: boolean;
  /** Username + password only (enough for browser login; no API app). */
  hasUserPass: boolean;
  /** When true (default), never call write APIs / live browser post. */
  dryRun: boolean;
  /** Preferred execute transport (`REDDIT_TRANSPORT`). */
  transport: RedditTransport;
  /** Playwright headless (default true). */
  browserHeadless: boolean;
  /**
   * When true, a detected interstitial opens a headed browser and pauses
   * for human Approve via Telegram/CLI.
   */
  interstitialHitl: boolean;
  /** App data root (jobs, cookies, warmup). Default `.data`. */
  dataDir: string;
  /** Cookie / storageState directory for browser session. */
  cookieDir: string;
}

/**
 * Read-only redditapis.com scout key (no Reddit session / writes).
 * @see https://docs.redditapis.com/docs/faq
 */
export interface RedditApisConfig {
  /** Bearer token from redditapis.com dashboard. */
  apiKey?: string;
  /** API origin (default https://api.redditapis.com). */
  baseUrl: string;
  /** True when apiKey is non-empty. */
  configured: boolean;
}

export interface WarmupRuntimeConfig {
  mode: WarmupMode;
  minAccountDays: number;
  minKarma: number;
  minHelpComments: number;
}

export interface DiscoverRuntimeConfig {
  mode: DiscoverMode;
  /** True when mode !== "off". */
  enabled: boolean;
  query: string;
  maxCandidates: number;
  minPostable: number;
  exploreSlot: boolean;
  goal: string;
  requeueDays: number;
  /** Empty scout after healthy discover skip → forced discover. */
  onEmptyScout: OnEmptyScoutMode;
  /** Max forced empty-scout fallbacks per engage run. */
  onEmptyScoutMax: number;
  /** Max forced empty-scout fallbacks per UTC calendar day. */
  onEmptyScoutMaxPerDay: number;
}

export interface ScoutRuntimeConfig {
  source: ScoutSource;
  delayMs: number;
  delayJitterMs: number;
  maxSubs: number;
  scrollRounds: number;
  deepReadMax: number;
  subBudgetMs: number;
  /**
   * Help / default listing hard-drop (hours) before ranking. Default 12.
   * Override: `REDDIT_SCOUT_MAX_AGE_HOURS`.
   */
  maxAgeHours: number;
  /**
   * Presence-lane hard-drop (hours). Default 8 (tighter than help).
   * Override: `REDDIT_SCOUT_MAX_AGE_HOURS_PRESENCE`.
   */
  maxAgeHoursPresence: number;
}

export interface JobsRuntimeConfig {
  maxJobs: number;
  delayMs: number;
}

export interface ProductRuntimeConfig {
  lpBaseUrl: string;
}

/** Draft / remodel lane-persona policy. */
export interface DraftRuntimeConfig {
  personaEnabled: boolean;
  archetypeOverlay: boolean;
  helpPersonaId: string;
  presencePersonaId: string;
  createPersonaId: string;
  /** Help: free-form constraint brief before draft. Default true. */
  constraintBrief: boolean;
  /** Help: post-draft constraint judge. Default true. */
  constraintJudge: boolean;
}

/** block = force intensity 0; warn = allow but surface in HITL. */
export type PromoOnExceed = "block" | "warn";

export interface PromoRuntimeConfig {
  enabled: boolean;
  /** Max share of intensity ≥1 posts in the rolling window (0–1). */
  maxRatio: number;
  windowDays: number;
  onExceed: PromoOnExceed;
}

/** Poll live-posted comments for replies/removal; queue follow-up drafts. */
export interface PostWatchRuntimeConfig {
  enabled: boolean;
  /** Hours after enroll before first look (early follow-up). */
  firstCheckAfterHours: number;
  /** @deprecated Same as firstCheckAfterHours after config merge. */
  minAgeHours: number;
  maxAgeHours: number;
  maxPerRun: number;
  followUpIntensity: 0 | 1 | 2;
}

/**
 * Daily post budgets + scheduled engage (via `@relay/scheduler`, not a second cron).
 */
export interface CadenceRuntimeConfig {
  enabled: boolean;
  maxHelpPerDay: number;
  maxPresencePerDay: number;
  maxPromoPerDay: number;
  maxCreatePerWeek: number;
  /** When false, the help `cadence` schedule stays disarmed. */
  scheduleEnabled: boolean;
  /** Cron expression for scheduled help engage fires. */
  scheduleCron: string;
  /** Fanout maxJobs for each help cadence schedule fire. */
  maxJobsPerRun: number;
  schedulePresenceEnabled: boolean;
  schedulePresenceCron: string;
  maxJobsPerRunPresence: number;
  scheduleCreateEnabled: boolean;
  scheduleCreateCron: string;
  maxJobsPerRunCreate: number;
}

/** Immediate logged-out permalink check after live execute. */
export interface VisibilityRuntimeConfig {
  enabled: boolean;
  delayMs: number;
}

/**
 * Resolved CommunityEngager runtime config (policy file + env secrets/overrides).
 * Nested to mirror `config/default.json`. Use {@link getCommunityConfig}.
 */
/** Apron gateway (sibling apron). */
export interface ComputerRuntimeConfig {
  /** Gateway origin, e.g. http://127.0.0.1:9000 */
  gatewayUrl: string;
  /** Bearer token when gateway sets COMPUTER_API_TOKEN */
  apiToken?: string;
  /**
   * After scout (before jobs HITL), open candidate thread URLs on a leased
   * desktop and screenshot evidence. Default on when REDDIT_TRANSPORT=computer.
   */
  preview: boolean;
  /** Max thread URLs to open in one preview tour (default jobs.maxJobs). */
  previewMax: number;
  /** Settle wait after each navigation (ms). */
  settleMs: number;
}

export interface CommunityRuntimeConfig {
  reddit: RedditSessionConfig;
  /** Optional third-party read-only listing API (scout). */
  redditApis: RedditApisConfig;
  /** Desktop session gateway for REDDIT_TRANSPORT=computer */
  computer: ComputerRuntimeConfig;
  /** How approved drafts leave the pipeline (manual notify vs auto execute). */
  postMode: PostMode;
  warmup: WarmupRuntimeConfig;
  promo: PromoRuntimeConfig;
  postWatch: PostWatchRuntimeConfig;
  cadence: CadenceRuntimeConfig;
  visibility: VisibilityRuntimeConfig;
  discover: DiscoverRuntimeConfig;
  scout: ScoutRuntimeConfig;
  jobs: JobsRuntimeConfig;
  product: ProductRuntimeConfig;
  draft: DraftRuntimeConfig;
}

export function parseDiscoverMode(raw: string | undefined): DiscoverMode {
  const v = (raw ?? "auto").trim().toLowerCase();
  if (v === "off" || v === "false" || v === "0" || v === "no") return "off";
  if (v === "force" || v === "true" || v === "1" || v === "yes" || v === "on") {
    return "force";
  }
  if (v === "auto") return "auto";
  // Unknown values: treat as auto (safe default — skip when healthy).
  return "auto";
}

/** Empty-scout fallback: only off|force (unknown → off). */
export function parseOnEmptyScoutMode(
  raw: string | undefined
): OnEmptyScoutMode {
  const v = (raw ?? "off").trim().toLowerCase();
  if (v === "force" || v === "true" || v === "1" || v === "yes" || v === "on") {
    return "force";
  }
  return "off";
}

export function parseWarmupMode(raw: string | undefined): WarmupMode {
  const v = (raw ?? "auto").trim().toLowerCase();
  if (v === "off" || v === "false" || v === "0" || v === "no") return "off";
  if (v === "force" || v === "true" || v === "1" || v === "yes" || v === "on") {
    return "force";
  }
  if (v === "auto") return "auto";
  return "auto";
}

/** Unknown values → auto (local HITL dogfood default). */
export function parsePostMode(raw: string | undefined): PostMode {
  const v = (raw ?? "auto").trim().toLowerCase();
  if (v === "manual" || v === "notify" || v === "notify-only") return "manual";
  return "auto";
}

export function seedPostableCount(): number {
  return ALLOWLISTED_SUBREDDITS.filter((s) => s.rulesOk).length;
}

function parseScoutSource(raw: string): ScoutSource {
  const v = raw.toLowerCase();
  if (
    v === "fixtures" ||
    v === "reddit" ||
    v === "oauth" ||
    v === "redditapis" ||
    v === "browser" ||
    v === "json"
  ) {
    return v;
  }
  return "auto";
}

function parseTransport(raw: string): RedditTransport {
  const v = raw.toLowerCase();
  if (
    v === "browser" ||
    v === "oauth" ||
    v === "json" ||
    v === "fixtures" ||
    v === "computer"
  ) {
    return v;
  }
  return "auto";
}

/** Normalize scout source aliases (`oauth` → treat like reddit OAuth path). */
export function isOauthScoutSource(source: ScoutSource): boolean {
  return source === "reddit" || source === "oauth";
}

export function isRedditApisScoutSource(source: ScoutSource): boolean {
  return source === "redditapis";
}

/**
 * Resolve which write path execute should use (ignoring dry-run).
 * `auto`: prefer browser (HITL); oauth only when no user/pass (API-app-only setup).
 */
export function resolveWriteTransport(
  cfg: CommunityRuntimeConfig
): "browser" | "oauth" | "computer" | "none" {
  const { transport, oauthConfigured, hasUserPass } = cfg.reddit;
  if (transport === "computer") return "computer";
  if (transport === "browser") return "browser";
  if (transport === "oauth") return oauthConfigured ? "oauth" : "none";
  if (transport === "json" || transport === "fixtures") return "none";
  if (hasUserPass) return "browser";
  if (oauthConfigured) return "oauth";
  return "browser";
}

/**
 * Ordered write attempts for `auto` (and explicit transports as a one-item list).
 * Used so OAuth remains an optional fast path after browser failure.
 * `computer` is not in this chain — it is evidence-only via executeApproved.
 */
export function resolveWriteTransportChain(
  cfg: CommunityRuntimeConfig
): Array<"browser" | "oauth"> {
  const { transport, oauthConfigured } = cfg.reddit;
  if (transport === "computer") return [];
  if (transport === "browser") return ["browser"];
  if (transport === "oauth") return oauthConfigured ? ["oauth"] : [];
  if (transport === "json" || transport === "fixtures") return [];
  const chain: Array<"browser" | "oauth"> = ["browser"];
  if (oauthConfigured) chain.push("oauth");
  return chain;
}

export interface GetCommunityConfigOptions {
  /** Preloaded policy file (tests). */
  appConfig?: CommunityAppConfig;
}

/**
 * Resolve runtime config: secrets/paths from env; policy from
 * config/default.json → local.json, with env overrides when set.
 */
export function getCommunityConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts: GetCommunityConfigOptions = {}
): CommunityRuntimeConfig {
  const policy = opts.appConfig ?? loadAppConfig();

  const clientId = env.REDDIT_CLIENT_ID;
  const clientSecret = env.REDDIT_CLIENT_SECRET;
  const username = env.REDDIT_USERNAME;
  const password = env.REDDIT_PASSWORD;
  const oauthConfigured = Boolean(
    clientId && clientSecret && username && password
  );
  const hasUserPass = Boolean(username && password);
  const dryRun = env.REDDIT_DRY_RUN !== "false" && env.REDDIT_DRY_RUN !== "0";

  const scoutSource = parseScoutSource(
    envString(env, "SCOUT_SOURCE", policy.scout.source)
  );
  const transport = parseTransport(env.REDDIT_TRANSPORT ?? "auto");

  const scoutDelayMs = envNumber(env, "REDDIT_SCOUT_DELAY_MS", policy.scout.delayMs);
  const scoutDelayJitterMs = envNumber(
    env,
    "REDDIT_SCOUT_DELAY_JITTER_MS",
    policy.scout.delayJitterMs
  );
  const scoutMaxSubs = envNumber(env, "REDDIT_SCOUT_MAX_SUBS", policy.scout.maxSubs);
  const scoutScrollRounds = envNumber(
    env,
    "REDDIT_SCOUT_SCROLL_ROUNDS",
    policy.scout.scrollRounds
  );
  const scoutDeepReadMax = envNumber(
    env,
    "REDDIT_SCOUT_DEEP_READ_MAX",
    policy.scout.deepReadMax
  );
  const scoutSubBudgetMs = envNumber(
    env,
    "REDDIT_SCOUT_SUB_BUDGET_MS",
    policy.scout.subBudgetMs,
    { min: 3000 }
  );
  const scoutMaxAgeHours = envNumber(
    env,
    "REDDIT_SCOUT_MAX_AGE_HOURS",
    policy.scout.maxAgeHours,
    { allowZero: false, min: 1 }
  );
  const scoutMaxAgeHoursPresence = envNumber(
    env,
    "REDDIT_SCOUT_MAX_AGE_HOURS_PRESENCE",
    policy.scout.maxAgeHoursPresence ?? 8,
    { allowZero: false, min: 1 }
  );

  const browserHeadless =
    env.REDDIT_BROWSER_HEADLESS !== "false" &&
    env.REDDIT_BROWSER_HEADLESS !== "0";
  const loginHeaded =
    env.REDDIT_LOGIN_HEADED === "true" || env.REDDIT_LOGIN_HEADED === "1";
  const hitlRaw = (env.REDDIT_INTERSTITIAL_HITL ?? "").toLowerCase();
  let interstitialHitl: boolean;
  if (hitlRaw === "false" || hitlRaw === "0") interstitialHitl = false;
  else if (hitlRaw === "true" || hitlRaw === "1") interstitialHitl = true;
  else interstitialHitl = !browserHeadless || loginHeaded;

  const dataDir = path.resolve(
    process.cwd(),
    env.REDDIT_DATA_DIR?.trim() || ".data"
  );
  const cookieDir = path.resolve(
    process.cwd(),
    env.REDDIT_COOKIE_DIR?.trim() || path.join(".data", "cookies", "reddit")
  );

  const discoverMode = parseDiscoverMode(
    env.COMMUNITY_DISCOVER !== undefined && env.COMMUNITY_DISCOVER !== ""
      ? env.COMMUNITY_DISCOVER
      : policy.discover.mode
  );
  const minPostableFallback =
    policy.discover.minPostable ?? seedPostableCount();

  const warmupMode = parseWarmupMode(
    env.COMMUNITY_WARMUP !== undefined && env.COMMUNITY_WARMUP !== ""
      ? env.COMMUNITY_WARMUP
      : policy.warmup.mode
  );

  const postMode = parsePostMode(
    env.COMMUNITY_POST_MODE !== undefined && env.COMMUNITY_POST_MODE !== ""
      ? env.COMMUNITY_POST_MODE
      : policy.post?.mode
  );

  const redditApisKey = env.REDDITAPIS_API_KEY?.trim() || undefined;
  const redditApisBase =
    env.REDDITAPIS_BASE_URL?.trim() || "https://api.redditapis.com";

  return {
    reddit: {
      clientId,
      clientSecret,
      username,
      password,
      userAgent:
        env.REDDIT_USER_AGENT ?? "relay-community-engager/0.1 by relay-os",
      oauthConfigured,
      configured: oauthConfigured,
      hasUserPass,
      dryRun,
      transport,
      browserHeadless,
      interstitialHitl,
      dataDir,
      cookieDir,
    },
    redditApis: {
      apiKey: redditApisKey,
      baseUrl: redditApisBase.replace(/\/+$/, ""),
      configured: Boolean(redditApisKey),
    },
    computer: {
      gatewayUrl:
        env.COMPUTER_GATEWAY_URL?.trim() || "http://127.0.0.1:9000",
      apiToken: env.COMPUTER_API_TOKEN?.trim() || undefined,
      preview: envBool(
        env,
        "COMPUTER_PREVIEW",
        transport === "computer"
      ),
      previewMax: envNumber(
        env,
        "COMPUTER_PREVIEW_MAX",
        envNumber(env, "COMMUNITY_MAX_JOBS", policy.jobs.maxJobs)
      ),
      settleMs: envNumber(env, "COMPUTER_SETTLE_MS", 2000),
    },
    postMode,
    warmup: {
      mode: warmupMode,
      minAccountDays: envNumber(
        env,
        "COMMUNITY_WARMUP_MIN_ACCOUNT_DAYS",
        policy.warmup.minAccountDays
      ),
      minKarma: envNumber(
        env,
        "COMMUNITY_WARMUP_MIN_KARMA",
        policy.warmup.minKarma
      ),
      minHelpComments: envNumber(
        env,
        "COMMUNITY_WARMUP_MIN_HELP_COMMENTS",
        policy.warmup.minHelpComments
      ),
    },
    promo: {
      enabled: envBool(env, "COMMUNITY_PROMO_ENABLED", policy.promo.enabled),
      maxRatio: (() => {
        const raw = env.COMMUNITY_PROMO_MAX_RATIO;
        if (raw === undefined || raw.trim() === "") return policy.promo.maxRatio;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return policy.promo.maxRatio;
        return n > 1 ? 1 : n;
      })(),
      windowDays: envNumber(
        env,
        "COMMUNITY_PROMO_WINDOW_DAYS",
        policy.promo.windowDays
      ),
      onExceed: (() => {
        const raw = env.COMMUNITY_PROMO_ON_EXCEED?.trim().toLowerCase();
        if (raw === "warn" || raw === "block") return raw;
        return policy.promo.onExceed === "warn" ? "warn" : "block";
      })(),
    },
    postWatch: (() => {
      const firstCheck = envNumber(
        env,
        "COMMUNITY_POST_WATCH_FIRST_CHECK_AFTER_HOURS",
        envNumber(
          env,
          "COMMUNITY_POST_WATCH_MIN_AGE_HOURS",
          policy.postWatch.firstCheckAfterHours ??
            policy.postWatch.minAgeHours
        )
      );
      const maxH = envNumber(
        env,
        "COMMUNITY_POST_WATCH_MAX_AGE_HOURS",
        policy.postWatch.maxAgeHours
      );
      return {
        enabled: envBool(
          env,
          "COMMUNITY_POST_WATCH_ENABLED",
          policy.postWatch.enabled
        ),
        firstCheckAfterHours: firstCheck,
        minAgeHours: firstCheck,
        maxAgeHours: Math.max(firstCheck, maxH),
        maxPerRun: envNumber(
          env,
          "COMMUNITY_POST_WATCH_MAX_PER_RUN",
          policy.postWatch.maxPerRun,
          { allowZero: false }
        ),
        followUpIntensity: (() => {
          const raw = env.COMMUNITY_POST_WATCH_FOLLOW_UP_INTENSITY;
          if (raw === undefined || raw.trim() === "") {
            return policy.postWatch.followUpIntensity;
          }
          const n = Number(raw);
          if (n === 2) return 2;
          if (n === 1) return 1;
          return 0;
        })(),
      };
    })(),
    cadence: {
      enabled: envBool(
        env,
        "COMMUNITY_CADENCE_ENABLED",
        policy.cadence.enabled
      ),
      maxHelpPerDay: envNumber(
        env,
        "COMMUNITY_CADENCE_MAX_HELP_PER_DAY",
        policy.cadence.maxHelpPerDay,
        { allowZero: true }
      ),
      maxPresencePerDay: envNumber(
        env,
        "COMMUNITY_CADENCE_MAX_PRESENCE_PER_DAY",
        policy.cadence.maxPresencePerDay,
        { allowZero: true }
      ),
      maxPromoPerDay: envNumber(
        env,
        "COMMUNITY_CADENCE_MAX_PROMO_PER_DAY",
        policy.cadence.maxPromoPerDay,
        { allowZero: true }
      ),
      maxCreatePerWeek: envNumber(
        env,
        "COMMUNITY_CADENCE_MAX_CREATE_PER_WEEK",
        policy.cadence.maxCreatePerWeek,
        { allowZero: true }
      ),
      scheduleEnabled: envBool(
        env,
        "COMMUNITY_CADENCE_SCHEDULE_ENABLED",
        policy.cadence.scheduleEnabled
      ),
      scheduleCron: envString(
        env,
        "COMMUNITY_CADENCE_SCHEDULE_CRON",
        policy.cadence.scheduleCron
      ),
      maxJobsPerRun: envNumber(
        env,
        "COMMUNITY_CADENCE_MAX_JOBS_PER_RUN",
        policy.cadence.maxJobsPerRun,
        { allowZero: false }
      ),
      schedulePresenceEnabled: envBool(
        env,
        "COMMUNITY_CADENCE_SCHEDULE_PRESENCE_ENABLED",
        policy.cadence.schedulePresenceEnabled
      ),
      schedulePresenceCron: envString(
        env,
        "COMMUNITY_CADENCE_SCHEDULE_PRESENCE_CRON",
        policy.cadence.schedulePresenceCron
      ),
      maxJobsPerRunPresence: envNumber(
        env,
        "COMMUNITY_CADENCE_MAX_JOBS_PER_RUN_PRESENCE",
        policy.cadence.maxJobsPerRunPresence,
        { allowZero: false }
      ),
      scheduleCreateEnabled: envBool(
        env,
        "COMMUNITY_CADENCE_SCHEDULE_CREATE_ENABLED",
        policy.cadence.scheduleCreateEnabled
      ),
      scheduleCreateCron: envString(
        env,
        "COMMUNITY_CADENCE_SCHEDULE_CREATE_CRON",
        policy.cadence.scheduleCreateCron
      ),
      maxJobsPerRunCreate: envNumber(
        env,
        "COMMUNITY_CADENCE_MAX_JOBS_PER_RUN_CREATE",
        policy.cadence.maxJobsPerRunCreate,
        { allowZero: false }
      ),
    },
    visibility: {
      enabled: envBool(
        env,
        "COMMUNITY_VISIBILITY_ENABLED",
        policy.visibility.enabled
      ),
      delayMs: envNumber(
        env,
        "COMMUNITY_VISIBILITY_DELAY_MS",
        policy.visibility.delayMs,
        { allowZero: true }
      ),
    },
    discover: {
      mode: discoverMode,
      enabled: discoverMode !== "off",
      query: envString(env, "COMMUNITY_DISCOVER_QUERY", policy.discover.query),
      maxCandidates: envNumber(
        env,
        "COMMUNITY_DISCOVER_MAX",
        policy.discover.maxCandidates,
        { allowZero: false }
      ),
      minPostable: envNumber(
        env,
        "COMMUNITY_DISCOVER_MIN_POSTABLE",
        minPostableFallback,
        { allowZero: false }
      ),
      exploreSlot: envBool(
        env,
        "COMMUNITY_DISCOVER_EXPLORE",
        policy.discover.exploreSlot
      ),
      goal: envString(env, "COMMUNITY_DISCOVER_GOAL", policy.discover.goal),
      requeueDays: envNumber(
        env,
        "COMMUNITY_DISCOVER_REQUEUE_DAYS",
        policy.discover.requeueDays
      ),
      onEmptyScout: parseOnEmptyScoutMode(
        env.COMMUNITY_DISCOVER_ON_EMPTY_SCOUT !== undefined &&
          env.COMMUNITY_DISCOVER_ON_EMPTY_SCOUT !== ""
          ? env.COMMUNITY_DISCOVER_ON_EMPTY_SCOUT
          : policy.discover.onEmptyScout
      ),
      onEmptyScoutMax: envNumber(
        env,
        "COMMUNITY_DISCOVER_ON_EMPTY_SCOUT_MAX",
        policy.discover.onEmptyScoutMax,
        { allowZero: false }
      ),
      onEmptyScoutMaxPerDay: envNumber(
        env,
        "COMMUNITY_DISCOVER_ON_EMPTY_SCOUT_MAX_PER_DAY",
        policy.discover.onEmptyScoutMaxPerDay,
        { allowZero: false }
      ),
    },
    scout: {
      source: scoutSource,
      delayMs: scoutDelayMs,
      delayJitterMs: scoutDelayJitterMs,
      maxSubs: scoutMaxSubs,
      scrollRounds: scoutScrollRounds,
      deepReadMax: scoutDeepReadMax,
      subBudgetMs: scoutSubBudgetMs,
      maxAgeHours: scoutMaxAgeHours,
      maxAgeHoursPresence: scoutMaxAgeHoursPresence,
    },
    jobs: {
      maxJobs: envNumber(env, "COMMUNITY_MAX_JOBS", policy.jobs.maxJobs, {
        allowZero: false,
      }),
      delayMs: envNumber(env, "COMMUNITY_JOB_DELAY_MS", policy.jobs.delayMs),
    },
    product: {
      lpBaseUrl: envString(
        env,
        "GOSTYLENS_LP_BASE_URL",
        policy.product.lpBaseUrl
      ),
    },
    draft: {
      personaEnabled: envBool(
        env,
        "COMMUNITY_PERSONA_ENABLED",
        policy.draft?.personaEnabled !== false
      ),
      archetypeOverlay: envBool(
        env,
        "COMMUNITY_PERSONA_ARCHETYPE_OVERLAY",
        policy.draft?.archetypeOverlay !== false
      ),
      helpPersonaId: envString(
        env,
        "COMMUNITY_PERSONA_HELP_ID",
        policy.draft?.helpPersonaId ?? "help.default"
      ),
      presencePersonaId: envString(
        env,
        "COMMUNITY_PERSONA_PRESENCE_ID",
        policy.draft?.presencePersonaId ?? "presence.default"
      ),
      createPersonaId: envString(
        env,
        "COMMUNITY_PERSONA_CREATE_ID",
        policy.draft?.createPersonaId ?? "create.default"
      ),
      constraintBrief: envBool(
        env,
        "COMMUNITY_CONSTRAINT_BRIEF",
        policy.draft?.constraintBrief !== false
      ),
      constraintJudge: envBool(
        env,
        "COMMUNITY_CONSTRAINT_JUDGE",
        policy.draft?.constraintJudge !== false
      ),
    },
  };
}

/** Empty score template. */
export function emptyScore(): OpportunityScore {
  return {
    problemFit: false,
    wantsHelp: false,
    rulesOk: false,
    freshnessOk: false,
    valueWithoutApp: false,
    competition: false,
    icpFit: false,
    plugNaturalness: false,
  };
}
