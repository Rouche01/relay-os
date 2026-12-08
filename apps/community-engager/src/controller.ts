import path from "node:path";
import {
  createActionRecord,
  type ActionStore,
} from "@relay/action-store";
import type { ContextEngine } from "@relay/context-engine";
import type { ComputerEngine } from "@useapron/client";
import {
  isAbortResponse,
  isEditResponse,
  type AgentContext,
  type ExecutionEngine,
  type FeedbackContext,
  type FeedbackPoint,
  type FeedbackResponse,
  type Spec,
  type StageDefinition,
} from "@relay/protocol";
import type { AppController } from "@relay/runtime";
import type { FeedbackAdapter } from "@relay/feedback-broker";
import { runComputerDesktopPreview } from "./reddit/write/computer-preview.js";
import {
  pollComputerChallengeOnce,
  prepareComputerChallenge,
  type ComputerChallengeHitlContext,
} from "./reddit/write/computer-challenge.js";
import {
  clearComputerChallengeSession,
  getComputerChallengeSession,
} from "./reddit/write/computer-challenge-session.js";
import type { ComputerRunSession } from "./reddit/write/computer-run-session.js";
import { draftToFeedbackContext } from "./decide/feedback-map.js";
import {
  applyWarmupClamp,
  draftReply,
  formatDraftSkipError,
  isDraftSkipped,
  type DraftSkipReason,
} from "./stages/draft/drafter.js";
import {
  buildDraftMediaEvidence,
  type DraftMediaEvidence,
} from "./stages/draft/media-evidence.js";
import { loadDraftOpImages } from "./stages/draft/op-image.js";
import {
  formatPromoRatioLog,
  readPromoLedger,
  resolvePromoRatioStatus,
  type PromoRatioStatus,
} from "./policy/promo-ratio.js";
import {
  formatWarmupLog,
  resolveWarmupStatus,
  type WarmupStatus,
} from "./policy/warmup.js";
import { recordPostCommitted } from "./stages/execute/post-committed.js";
import {
  countPlugsThisWeek,
  formatPlaybookSummary,
  shouldBlockPlugForWeek,
} from "./policy/playbook.js";
import {
  enrollPostWatch,
  formatPostWatchLog,
  processDuePostWatches,
} from "./stages/post-watch/post-watch.js";
import {
  cadenceBlocksLanePost,
  formatCadenceLog,
  resolveCadenceStatus,
  trimOpportunitiesForCadence,
  type CadenceStatus,
} from "./policy/cadence.js";
import {
  checkCommentVisibility,
  formatVisibilityLog,
  type VisibilityCheckResult,
} from "./stages/execute/visibility.js";
import {
  OUTCOME_REMEMBER_TOKENS,
  writeOutcomeTag,
  writeOutcomeTagHints,
} from "./stages/learn/outcome-tags.js";
import {
  DISCOVER_SKIP_OPTION,
  discoveryChoiceOptions,
  parseDiscoveryChoices,
  runDiscovery,
} from "./stages/discover/discover.js";
import { shouldTriggerEmptyScoutFallback } from "./stages/discover/empty-scout-fallback.js";
import {
  incrementEmptyScoutFallbackDailyCount,
  readEmptyScoutFallbackDailyCount,
} from "./stages/discover/empty-scout-fallback-ledger.js";
import {
  executeApproved,
  type ExecuteResult,
} from "./stages/execute/executor.js";
import { formatManualPostNotify } from "./stages/execute/manual-notify.js";
import { executeJobId } from "./reddit/scout/scout-live.js";
import { assertEngagePreExecuteEvidence } from "./spec/evidence-pack.js";
import { bindingsFromSpec } from "./spec/runtime-bind.js";
import { getAllowlistStore, resolvePlaybook } from "./policy/allowlist-store.js";
import { CommunityMemory, communityFactDomain } from "./memory.js";
import {
  fillAndSubmitRedditLogin,
  loginRedditBrowser,
  openRedditLoginForm,
  waitUntilRedditLoggedIn,
} from "./reddit/session/browser-login.js";
import { createRedditBrowserEngine } from "./reddit/session/browser-session.js";
import { getCommunityConfig, type CommunityRuntimeConfig } from "./reddit/config.js";
import type { DiscoveryCandidate } from "./reddit/scout/discover-subs.js";
import {
  isLoginCredentialPoint,
  isOtpCredentialPoint,
  parseCredentialValue,
} from "./reddit/session/credentials.js";
import { hasStorageState, storageStatePath } from "./reddit/session/cookies.js";
import { detectInterstitial } from "./reddit/interstitial/interstitial.js";
import {
  clearInterstitialSession,
  getInterstitialSession,
  saveInterstitialCookies,
  setInterstitialSession,
} from "./reddit/interstitial/interstitial-session.js";
import { scoutOpportunities } from "./stages/scout/scout.js";
import type { CommunityDraft, EngageKind } from "./types.js";
import {
  ACTIONABLE_SCORE_MIN,
  draftScoreSummary,
  engageKindOf,
  isDraftActionable,
  normalizeEngageKind,
  SCORE_MAX,
  scoreTotal,
} from "./types.js";
import { engageKindForEntrypoint } from "./manifest.js";
import {
  draftPreview,
  type DiscoverEvidence,
  type DraftEvidence,
  type DraftProvider,
  type ExecuteEvidence,
  type HitlEvidence,
  type MemoryWriteEvidence,
  type SessionEvidence,
} from "./metrics/run-evidence.js";

const APP_ID = "community-engager";

/** Lane kind for this run (set on context by CommunityEngagerApp). */
function resolveEngageKindFromContext(ctx: AgentContext): EngageKind {
  const engageKind = ctx["engageKind"];
  if (typeof engageKind === "string" && engageKind.trim()) {
    return normalizeEngageKind(engageKind);
  }
  const entrypoint = ctx["entrypoint"];
  if (typeof entrypoint === "string") {
    const ep = entrypoint.trim().toLowerCase();
    if (
      ep === "engage" ||
      ep === "engage_help" ||
      ep === "engage_presence" ||
      ep === "create" ||
      ep === "post_watch"
    ) {
      return engageKindForEntrypoint(
        ep as
          | "engage"
          | "engage_help"
          | "engage_presence"
          | "create"
          | "post_watch"
      );
    }
  }
  return "help";
}

export interface CommunityControllerOptions {
  store: ActionStore;
  memory: ContextEngine;
  getContext: () => AgentContext;
  /**
   * Single opportunity this controller is responsible for (job runtimes).
   * Omit for the run-level runtime, which scouts the queue instead.
   */
  opportunity?: CommunityDraft;
  /** HITL adapter — used for one-way CAPTCHA notices during login. */
  adapter?: FeedbackAdapter;
  /**
   * Bound ComputerEngine from createCommunityEngines (parent engage runtime).
   * Used for post-scout desktop preview when COMPUTER_PREVIEW is on.
   */
  computerEngine?: ComputerEngine;
  /**
   * Run-scoped desktop shared across preview → HITL → job execute.
   * Soft-parks between phases; App.run recycles at teardown.
   */
  computerRun?: ComputerRunSession;
}

type EnsureSessionResult = {
  ok: boolean;
  source?: "jar" | "env" | "hitl" | "deferred" | "computer";
  storagePath?: string;
  error?: string;
  challenged?: boolean;
  vncUrl?: string;
};

/**
 * Stage logic (engage): ensure_session → discover → scout → jobs…
 * Stage logic (post_watch entrypoint): post_watch → jobs…
 * Job stages: draft → HITL → execute → learn.
 */
export class CommunityEngagerController implements AppController {
  constructor(private readonly options: CommunityControllerOptions) {}

  async onStageStart(stage: StageDefinition, engine?: ExecutionEngine): Promise<void> {
    const ctx = this.options.getContext();

    switch (stage.name) {
      case "ensure_session":
        await this.runEnsureSessionStart(ctx);
        break;
      case "discover":
        await this.runDiscover(ctx);
        break;
      case "scout":
        await this.runScout(ctx);
        break;
      case "create":
        await this.runCreate(ctx);
        break;
      case "post_watch":
        await this.runPostWatch(ctx);
        break;
      case "draft":
        await this.runDraft(ctx, engine);
        break;
      case "await_approval":
        break;
      case "jobs":
        // Fanout handled by AgentRuntime; optional desktop preview first.
        await this.runComputerDesktopPreview(ctx);
        break;
      case "execute":
        await this.runExecute(ctx);
        break;
      case "learn":
        await this.runLearn(ctx, engine);
        break;
      default:
        console.warn(`[community] unknown stage: ${stage.name}`);
    }
  }

  async onFeedbackApplied(
    stage: StageDefinition,
    feedback: FeedbackResponse,
    _engine?: ExecutionEngine
  ): Promise<void | boolean> {
    if (stage.name === "ensure_session") {
      await this.applyEnsureSessionFeedback(feedback);
      return;
    }

    if (stage.name === "discover") {
      const ctx = this.options.getContext();
      const challenge = ctx.discoverChallenge as
        | { reason?: string }
        | undefined;
      let result: void | boolean;
      if (ctx.computerDiscoverChallenge) {
        // Computer VNC: confirmation owns login + CAPTCHA.
        result = await this.applyDiscoverCaptchaFeedback(feedback);
      } else if (challenge?.reason === "login_wall") {
        result = await this.applyDiscoverLoginFeedback(feedback);
      } else if (challenge) {
        result = await this.applyDiscoverCaptchaFeedback(feedback);
      } else {
        result = await this.applyDiscoverFeedback(feedback);
      }
      this.finishDiscoverHitlWait(feedback);
      return result;
    }

    if (stage.name === "scout") {
      const ctx = this.options.getContext();
      if (ctx.emptyScoutFallbackActive) {
        return this.applyEmptyScoutFallbackHitl(feedback);
      }
      if (ctx.computerScoutChallenge) {
        const out = await this.applyInterstitialFeedback(feedback);
        this.finishScoutHitlWait();
        return out;
      }
      const challenge = ctx.interstitialChallenge as
        | { reason?: string }
        | undefined;
      if (
        challenge?.reason === "login_wall" ||
        challenge?.reason === "login_pending"
      ) {
        const creds = parseCredentialValue(feedback.value);
        if (creds || isAbortResponse(feedback)) {
          const out = await this.applyLoginWallCredentialFeedback(feedback);
          this.finishScoutHitlWait();
          return out;
        }
      }
      const out = await this.applyInterstitialFeedback(feedback);
      this.finishScoutHitlWait();
      return out;
    }

    if (stage.name !== "await_approval") return;

    const ctx = this.options.getContext();
    const draft = ctx.currentDraft as CommunityDraft | undefined;
    if (!draft) {
      throw new Error("No currentDraft to apply feedback to");
    }

    if (isAbortResponse(feedback)) {
      draft.status = "aborted";
      await this.options.store.updateStatus(draft.id, "aborted", {
        payload: { status: "aborted" },
      });
      ctx.currentDraft = draft;
      ctx.hitlOutcome = "aborted";
      // Abort skips the learn stage — write memory here.
      await this.writeHitlMemory(draft, "aborted");
      this.recordJobHitl(ctx, "aborted");
      return;
    }

    if (isEditResponse(feedback)) {
      draft.draftText = String(feedback.value);
      draft.status = "edited";
      const warmup = ctx.warmupStatus as WarmupStatus | undefined;
      const promo = ctx.promoRatioStatus as PromoRatioStatus | undefined;
      const cadence = ctx.cadenceStatus as CadenceStatus | undefined;
      const forceIntensity0 = Boolean(
        warmup?.active || promo?.blockPromo || cadence?.promoExhausted
      );
      const clamped = applyWarmupClamp(draft, forceIntensity0, {
        title: draft.threadTitle,
        subreddit: draft.subreddit,
        opText: draft.opText,
        memoryHint: true,
      });
      Object.assign(draft, clamped);
      await this.options.store.updateStatus(draft.id, "edited", {
        payload: {
          draftText: draft.draftText,
          intensity: draft.intensity,
          status: "edited",
        },
      });
      ctx.currentDraft = draft;
      ctx.feedbackContext = draftToFeedbackContext(draft, {
        warmup,
        promo,
        cadence,
        postMode: getCommunityConfig().postMode,
      });
      ctx.hitlOutcome = "edited";
      this.recordJobHitl(ctx, "edited");
      return;
    }

    draft.status = "approved";
    await this.options.store.updateStatus(draft.id, "approved", {
      payload: { status: "approved" },
    });
    ctx.currentDraft = draft;
    ctx.hitlOutcome = "approved";
    this.recordJobHitl(ctx, "approved");
  }

  async buildFeedbackContext(
    stage: StageDefinition,
    fp: FeedbackPoint,
    context: AgentContext
  ): Promise<FeedbackContext | undefined> {
    // Any blocking feedback we build starts the HITL wait clock once.
    const markWait = () => this.markHitlWaitStart(context);

    if (stage.name === "ensure_session") {
      markWait();
      const computerChallenge = context.computerEnsureChallenge as
        | ComputerChallengeHitlContext
        | undefined;
      if (fp.type === "confirmation" && computerChallenge) {
        return {
          title: "Reddit session (computer desktop)",
          url: computerChallenge.vncUrl ?? "https://www.reddit.com/login/",
          body: computerChallenge.description,
          details: [
            { label: "Stage", value: "ensure_session" },
            { label: "Transport", value: "computer" },
            { label: "Page", value: computerChallenge.decision.pageClass },
            {
              label: "Hint",
              value:
                "Finish login / CAPTCHA in VNC, then Approve. We never auto-solve.",
            },
          ],
          meta: {
            ...computerChallenge.meta,
            kind: computerChallenge.meta.kind,
            transport: "computer",
            vncUrl: computerChallenge.vncUrl,
            evidencePath: computerChallenge.meta.evidencePath,
          },
        };
      }
      return {
        title: "Reddit session",
        url: "https://www.reddit.com/login/",
        details: [
          { label: "Stage", value: "ensure_session" },
          {
            label: "Hint",
            value: isOtpCredentialPoint(fp.description)
              ? "Paste the one-time code only"
              : "Line 1: username · Line 2: password",
          },
        ],
        meta: { kind: isOtpCredentialPoint(fp.description) ? "otp" : "login" },
      };
    }
    if (stage.name === "discover" && fp.type === "credential") {
      markWait();
      const challenge = context.discoverChallenge as
        | { url?: string; reason?: string }
        | undefined;
      return {
        title: "Reddit login required (discover)",
        url: challenge?.url ?? "https://www.reddit.com/login/",
        details: [
          { label: "Stage", value: "discover" },
          { label: "Reason", value: challenge?.reason ?? "login_wall" },
          {
            label: "Hint",
            value:
              "Login form is open in the headed browser. Reply with username then password — we fill and submit for you.",
          },
        ],
        meta: { kind: "login" },
      };
    }
    if (stage.name === "discover" && fp.type === "confirmation") {
      markWait();
      const computerHitl = context.computerDiscoverChallenge as
        | ComputerChallengeHitlContext
        | undefined;
      const challenge = context.discoverChallenge as
        | { url?: string; reason?: string; vncUrl?: string }
        | undefined;
      if (computerHitl) {
        return {
          title: "Discover blocked — computer desktop",
          url: computerHitl.vncUrl ?? challenge?.url,
          body: computerHitl.description,
          details: [
            { label: "Stage", value: "discover" },
            { label: "Transport", value: "computer" },
            { label: "Reason", value: challenge?.reason ?? "captcha" },
            {
              label: "Hint",
              value:
                "Solve login/CAPTCHA in VNC, then Approve. Abort skips discovery.",
            },
          ],
          meta: { ...computerHitl.meta },
        };
      }
      return {
        title: "Discover blocked — solve CAPTCHA",
        url: challenge?.url,
        details: [
          { label: "Stage", value: "discover" },
          { label: "Reason", value: challenge?.reason ?? "captcha" },
          {
            label: "Hint",
            value:
              "Solve the CAPTCHA in the headed browser — we auto-continue when it clears (or Approve). Abort skips discovery and continues to scout.",
          },
        ],
        meta: { kind: "interstitial" },
      };
    }
    if (stage.name === "discover" && fp.type === "choice") {
      markWait();
      const candidates = (context.discoveryCandidates ?? []) as DiscoveryCandidate[];
      return {
        title: "Promote discovered subreddit(s)?",
        body: candidates
          .map(
            (c) =>
              `r/${c.name} · fit ${c.fitScore}/10 · ${c.subscribers} subs\n${c.note}`
          )
          .join("\n\n"),
        details: [
          { label: "Candidates", value: String(candidates.length) },
          {
            label: "Hint",
            value:
              "Reply with one or more (e.g. r/a, r/b), or none (skip). Abort also skips.",
          },
        ],
        meta: { kind: "discover" },
      };
    }
    if (stage.name === "scout" && (fp.type === "credential" || fp.type === "confirmation")) {
      markWait();
    }
    if (stage.name === "await_approval") {
      markWait();
    }
    if (stage.name === "scout" && fp.type === "credential") {
      const challenge = context.interstitialChallenge as
        | { url?: string; subreddit?: string; blockedSubs?: string[] }
        | undefined;
      return {
        title: "Reddit login required",
        url: challenge?.url ?? "https://www.reddit.com/login/",
        details: [
          { label: "Subreddit", value: challenge?.subreddit ?? "?" },
          {
            label: "Blocked",
            value: (challenge?.blockedSubs ?? []).map((s) => `r/${s}`).join(", "),
          },
          {
            label: "Hint",
            value:
              "Login form is open in the headed browser. Reply username (line 1) + password (line 2). We fill, submit, and save cookies.",
          },
        ],
        meta: { kind: "login" },
      };
    }
    if (stage.name === "scout" && fp.type === "confirmation") {
      const computerHitl = context.computerScoutChallenge as
        | ComputerChallengeHitlContext
        | undefined;
      const challenge = context.interstitialChallenge as
        | {
            url?: string;
            subreddit?: string;
            blockedSubs?: string[];
            reason?: string;
            vncUrl?: string;
          }
        | undefined;
      if (computerHitl) {
        return {
          title: "Scout blocked — computer desktop",
          url: computerHitl.vncUrl ?? challenge?.url,
          body: computerHitl.description,
          details: [
            { label: "Subreddit", value: challenge?.subreddit ?? "?" },
            { label: "Transport", value: "computer" },
            { label: "Reason", value: challenge?.reason ?? "captcha" },
            {
              label: "Hint",
              value:
                "Solve login/CAPTCHA in VNC, then Approve. Abort skips jar save.",
            },
          ],
          meta: { ...computerHitl.meta },
        };
      }
      return {
        title:
          challenge?.reason === "login_pending"
            ? "Finish Reddit login (2FA / CAPTCHA)"
            : "Reddit anti-bot challenge",
        url: challenge?.url,
        details: [
          { label: "Subreddit", value: challenge?.subreddit ?? "?" },
          {
            label: "Blocked",
            value: (challenge?.blockedSubs ?? []).map((s) => `r/${s}`).join(", "),
          },
          {
            label: "Hint",
            value:
              challenge?.reason === "login_pending"
                ? "Complete 2FA/CAPTCHA in the headed browser — we auto-continue when logged in (or Approve)."
                : "Solve the CAPTCHA in the open browser. We auto-continue when it clears (or Approve in Telegram). Abort skips.",
          },
        ],
        meta: {
          kind:
            challenge?.reason === "login_pending" ? "login" : "interstitial",
        },
      };
    }
    if (stage.name !== "await_approval") return undefined;
    const draft = context.currentDraft as CommunityDraft | undefined;
    if (!draft) return undefined;
    const warmup = context.warmupStatus as WarmupStatus | undefined;
    const promo = context.promoRatioStatus as PromoRatioStatus | undefined;
    const cadence = context.cadenceStatus as CadenceStatus | undefined;
    const postMode = getCommunityConfig().postMode;
    return draftToFeedbackContext(draft, { warmup, promo, cadence, postMode });
  }

  async shouldSkipFeedbackPoint(
    stage: StageDefinition,
    fp: FeedbackPoint,
    context: AgentContext
  ): Promise<boolean> {
    if (stage.name === "ensure_session") {
      return this.shouldSkipEnsureSessionFeedback(fp, context);
    }
    if (stage.name === "discover") {
      // Gated skip / failed research — no discover HITL.
      if (context.discoverRan === false) return true;
      const computerDiscover = context.computerDiscoverChallenge as
        | ComputerChallengeHitlContext
        | undefined;
      if (fp.type === "credential") {
        // Computer VNC path: confirmation owns login + CAPTCHA.
        if (computerDiscover) return true;
        const challenge = context.discoverChallenge as
          | { reason?: string }
          | undefined;
        return challenge?.reason !== "login_wall";
      }
      if (fp.type === "confirmation") {
        if (computerDiscover) return false;
        const challenge = context.discoverChallenge as
          | { reason?: string }
          | undefined;
        if (!challenge) return true;
        // Credential FP owns the pure login-wall case (browser).
        return challenge.reason === "login_wall";
      }
      if (fp.type === "choice") {
        const candidates = (context.discoveryCandidates ??
          []) as DiscoveryCandidate[];
        return candidates.length === 0;
      }
    }
    if (stage.name === "scout" && fp.type === "credential") {
      if (context.computerScoutChallenge) return true;
      if (context.emptyScoutFallbackActive) {
        if (context.computerDiscoverChallenge) return true;
        const discoverChallenge = context.discoverChallenge as
          | { reason?: string }
          | undefined;
        return discoverChallenge?.reason !== "login_wall";
      }
      const challenge = context.interstitialChallenge as
        | { reason?: string }
        | undefined;
      return challenge?.reason !== "login_wall";
    }
    if (stage.name === "scout" && fp.type === "confirmation") {
      if (context.computerScoutChallenge) return false;
      if (context.emptyScoutFallbackActive) {
        if (context.computerDiscoverChallenge) return false;
        const discoverChallenge = context.discoverChallenge as
          | { reason?: string }
          | undefined;
        if (!discoverChallenge) return true;
        return discoverChallenge.reason === "login_wall";
      }
      const challenge = context.interstitialChallenge as
        | { reason?: string }
        | undefined;
      if (!challenge) return true;
      // Credential owns login_wall; confirmation covers CAPTCHA + post-login 2FA.
      if (challenge.reason === "login_wall") return true;
      return false;
    }
    if (stage.name === "scout" && fp.type === "choice") {
      if (!context.emptyScoutFallbackActive) return true;
      const candidates = (context.discoveryCandidates ??
        []) as DiscoveryCandidate[];
      return candidates.length === 0;
    }
    if (stage.name !== "await_approval" || fp.type !== "confirmation") {
      return false;
    }
    const draft = context.currentDraft as CommunityDraft | undefined;
    // Intensity 2 only — skip confirmation for 0–1.
    return !draft || draft.intensity < 2;
  }

  async buildFeedbackPrompt(
    stage: StageDefinition,
    fp: FeedbackPoint,
    context: AgentContext
  ): Promise<string | undefined> {
    if (stage.name === "ensure_session") {
      const computerChallenge = context.computerEnsureChallenge as
        | ComputerChallengeHitlContext
        | undefined;
      if (fp.type === "confirmation" && computerChallenge) {
        return (
          computerChallenge.description +
          (computerChallenge.vncUrl
            ? `\nVNC: ${computerChallenge.vncUrl}`
            : "")
        );
      }
      if (isOtpCredentialPoint(fp.description)) {
        return (
          "Reddit asked for a verification code. Reply with the OTP only " +
          "(or abort to cancel)."
        );
      }
      return (
        "Reddit browser session needed (no cookie jar). " +
        "Reply with username on the first line and password on the second. " +
        "Abort to cancel. Do not use Approve — send the credentials as text."
      );
    }
    if (stage.name === "discover" && fp.type === "credential") {
      return (
        `Discover needs a Reddit login (login wall). ` +
        `The headed browser has the login form open — reply with username on line 1 and password on line 2. ` +
        `We fill the form, submit, and save cookies. Abort skips discovery.`
      );
    }
    if (stage.name === "discover" && fp.type === "confirmation") {
      const challenge = context.discoverChallenge as
        | { reason?: string; url?: string }
        | undefined;
      return (
        `Discover hit a Reddit anti-bot wall (${challenge?.reason ?? "captcha"}). ` +
        `Use the headed browser — we auto-continue when the wall clears (or Approve). ` +
        `Abort skips discovery; scout continues on the existing allowlist.`
      );
    }
    if (stage.name === "discover" && fp.type === "choice") {
      const candidates = (context.discoveryCandidates ?? []) as DiscoveryCandidate[];
      return (
        `Found ${candidates.length} candidate subreddit(s). ` +
        `Promote one or more onto the allowlist (reply e.g. r/a, r/b), ` +
        `or choose "${DISCOVER_SKIP_OPTION}". Nothing is postable until you promote.`
      );
    }
    if (stage.name === "scout" && fp.type === "credential") {
      if (context.emptyScoutFallbackActive) {
        return (
          `Empty-scout fallback discover needs a Reddit login (login wall). ` +
          `The headed browser has the login form open — reply with username on line 1 and password on line 2. ` +
          `Abort skips fallback discovery.`
        );
      }
      const challenge = context.interstitialChallenge as
        | { subreddit?: string }
        | undefined;
      return (
        `Reddit login wall on r/${challenge?.subreddit ?? "?"}. ` +
        `Login form is open in the headed browser — reply with username then password. ` +
        `We fill, submit, and save the session. Abort skips.`
      );
    }
    if (stage.name === "scout" && fp.type === "confirmation") {
      if (context.emptyScoutFallbackActive) {
        const challenge = context.discoverChallenge as
          | { reason?: string }
          | undefined;
        return (
          `Empty-scout fallback discover hit a Reddit anti-bot wall (${challenge?.reason ?? "captcha"}). ` +
          `Use the headed browser — we auto-continue when the wall clears (or Approve). ` +
          `Abort skips fallback discovery.`
        );
      }
      const challenge = context.interstitialChallenge as
        | { subreddit?: string; url?: string; reason?: string }
        | undefined;
      if (challenge?.reason === "login_pending") {
        return (
          `Credentials submitted for r/${challenge?.subreddit ?? "?"}, but Reddit still needs a step ` +
          `(2FA / CAPTCHA). Finish it in the headed window — we auto-detect login (or Approve). Abort skips.`
        );
      }
      return (
        `Reddit challenged the browser (r/${challenge?.subreddit ?? "?"}). ` +
        `Solve the CAPTCHA in the headed window — we auto-detect when it clears and continue ` +
        `(or tap Approve). Abort skips. We never auto-solve CAPTCHAs.`
      );
    }
    if (
      stage.name === "scout" &&
      fp.type === "choice" &&
      context.emptyScoutFallbackActive
    ) {
      const candidates = (context.discoveryCandidates ?? []) as DiscoveryCandidate[];
      return (
        `Scout found nothing actionable; forced discover found ${candidates.length} candidate(s). ` +
        `Promote one or more onto the allowlist (reply e.g. r/a, r/b), ` +
        `or choose "${DISCOVER_SKIP_OPTION}". Then we re-scout once.`
      );
    }
    if (stage.name !== "await_approval") return undefined;
    const draft = context.currentDraft as CommunityDraft | undefined;
    if (!draft) return undefined;
    const postMode = getCommunityConfig().postMode;
    if (fp.type === "confirmation") {
      if (postMode === "manual") {
        return (
          `Intensity ${draft.intensity}: confirm disclosure + UTM in the suggested text before you paste on Reddit. ` +
          `Approve = keep this text · Abort = drop it.`
        );
      }
      return (
        `Intensity ${draft.intensity}: confirm GoStylens disclosure + UTM link are intentional before post. ` +
        `Approve to confirm, or abort.`
      );
    }
    if (fp.type === "approval" && postMode === "manual") {
      return (
        `Copy the reply and paste it on Reddit yourself — nothing is posted automatically.`
      );
    }
    if (fp.type === "approval" && draft.intensity === 2) {
      return (
        `${fp.description}\n\n⚠️ Intensity 2 draft — a second confirmation step will follow.`
      );
    }
    return undefined;
  }

  async buildFeedbackOptions(
    stage: StageDefinition,
    fp: FeedbackPoint,
    context: AgentContext
  ): Promise<string[] | undefined> {
    if (
      (stage.name === "discover" ||
        (stage.name === "scout" && context.emptyScoutFallbackActive)) &&
      fp.type === "choice"
    ) {
      const candidates = (context.discoveryCandidates ?? []) as DiscoveryCandidate[];
      return discoveryChoiceOptions(candidates);
    }
    return undefined;
  }

  private async runDiscover(ctx: AgentContext): Promise<void> {
    const result = await runDiscovery({
      memory: this.options.memory,
      store: getAllowlistStore(),
      forceDiscover: Boolean(ctx.forceDiscover),
    });
    ctx.discoveryCandidates = result.candidates;
    ctx.discoverRan = result.ran;
    // For empty-scout fallback predicate (auto:healthy vs other skips).
    if (!result.ran && result.skippedReason) {
      ctx.discoverSkipReason = result.skippedReason;
    } else {
      delete ctx.discoverSkipReason;
    }

    if (result.challenge) {
      if (this.usesComputerChallenge()) {
        await this.handOffDiscoverChallengeToComputer(ctx, result.challenge);
      } else {
        setInterstitialSession({
          engine: result.challenge.engine,
          storagePath: result.challenge.storagePath,
          url: result.challenge.url,
          subreddit: "discover",
          blockedSubs: ["discover"],
        });

        if (result.challenge.reason === "login_wall") {
          const loginOutcome = await this.prepareLoginWallSession();
          if (loginOutcome === "logged_in") {
            console.log(
              "[discover] login wall cleared with env credentials — continuing discovery"
            );
            await this.continueDiscoveryAfterClear(
              ctx,
              getInterstitialSession()
            );
            return;
          }
          ctx.discoverChallenge = {
            url: result.challenge.url,
            reason: "login_wall",
            title: result.challenge.title,
            storagePath: result.challenge.storagePath,
          };
          console.log(
            "[discover] paused for LOGIN credentials — form open; reply via Telegram/CLI"
          );
        } else {
          ctx.discoverChallenge = {
            url: result.challenge.url,
            reason: result.challenge.reason,
            title: result.challenge.title,
            storagePath: result.challenge.storagePath,
          };
          console.log(
            "[discover] paused for CAPTCHA HITL — headed browser left open; auto-detects clear (or Approve)"
          );
        }
      }
    }

    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      discover: {
        enabled: result.enabled,
        ran: result.ran,
        skippedReason: result.skippedReason,
        emptyReason: result.emptyReason,
        candidateCount: result.candidates.length,
        candidateNames: result.candidates.map((c) => c.name),
        decision: "none",
        captcha: result.challenge ? result.challenge.reason : undefined,
      } satisfies DiscoverEvidence,
    };
  }

  /**
   * Approve / auto-clear → save jar, continue discovery in the SAME headed
   * browser (opening a new Chromium re-triggers Reddit's humanity wall).
   * Abort → soft-abort: close window without save; continue to scout.
   */
  private async applyDiscoverCaptchaFeedback(
    feedback: FeedbackResponse
  ): Promise<boolean> {
    const ctx = this.options.getContext();
    const computerHitl = ctx.computerDiscoverChallenge as
      | ComputerChallengeHitlContext
      | undefined;

    if (computerHitl || this.usesComputerChallenge()) {
      return this.applyDiscoverComputerChallengeFeedback(feedback);
    }

    if (isAbortResponse(feedback)) {
      await clearInterstitialSession(false);
      delete ctx.discoverChallenge;
      console.warn(
        "[discover] CAPTCHA HITL aborted — cookies not saved; continuing without new proposals"
      );
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        discover: {
          ...((ctx.stageResults?.discover as object) ?? {}),
          captcha: "skipped",
        },
      };
      return false;
    }

    const live = getInterstitialSession();
    const saved = live
      ? await saveInterstitialCookies()
      : await clearInterstitialSession(true);

    delete ctx.discoverChallenge;
    console.log(
      `[discover] CAPTCHA cleared — jar ${saved ? `saved → ${saved}` : "save failed"}; ` +
        `${live ? "continuing in same browser" : "retrying with new session"}`
    );

    const retry = await this.continueDiscoveryAfterClear(ctx, live);
    return retry;
  }

  private async applyDiscoverComputerChallengeFeedback(
    feedback: FeedbackResponse
  ): Promise<boolean> {
    const ctx = this.options.getContext();

    if (isAbortResponse(feedback)) {
      clearComputerChallengeSession();
      delete ctx.computerDiscoverChallenge;
      delete ctx.discoverChallenge;
      await this.options.computerRun?.park();
      console.warn(
        "[discover] computer CAPTCHA HITL aborted — continuing without new proposals"
      );
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        discover: {
          ...((ctx.stageResults?.discover as object) ?? {}),
          captcha: "skipped",
        },
      };
      return false;
    }

    await this.trustComputerChallengeApprove("discover");
    delete ctx.computerDiscoverChallenge;
    delete ctx.discoverChallenge;

    console.log(
      "[discover] computer challenge cleared — retrying discovery (no headed browser)"
    );
    const retry = await this.continueDiscoveryAfterClear(ctx, null);
    return retry;
  }

  /**
   * Run discovery after CAPTCHA clear. Prefers the live headed engine.
   * If Reddit challenges again, wait in that same window (confirmation FP
   * is already consumed — we cannot re-HITL via Telegram).
   */
  private async continueDiscoveryAfterClear(
    ctx: AgentContext,
    live: ReturnType<typeof getInterstitialSession>
  ): Promise<boolean> {
    const memory = this.options.memory;
    const store = getAllowlistStore();
    const maxRounds = 3;
    let adopt = live
      ? { engine: live.engine, storagePath: live.storagePath }
      : undefined;

    for (let round = 0; round < maxRounds; round++) {
      const result = await runDiscovery({
        memory,
        store,
        adopt,
        forceDiscover: true,
      });
      ctx.discoveryCandidates = result.candidates;
      ctx.discoverRan = result.ran;
      if (!result.ran && result.skippedReason) {
        ctx.discoverSkipReason = result.skippedReason;
      } else {
        delete ctx.discoverSkipReason;
      }

      if (!result.challenge) {
        await clearInterstitialSession(true);
        ctx.stageResults = {
          ...(ctx.stageResults ?? {}),
          discover: {
            enabled: result.enabled,
            ran: result.ran,
            skippedReason: result.skippedReason,
            emptyReason: result.emptyReason,
            candidateCount: result.candidates.length,
            candidateNames: result.candidates.map((c) => c.name),
            decision: "none",
            captcha: "cleared",
          } satisfies DiscoverEvidence,
        };
        return true;
      }

      setInterstitialSession({
        engine: result.challenge.engine,
        storagePath: result.challenge.storagePath,
        url: result.challenge.url,
        subreddit: "discover",
        blockedSubs: ["discover"],
      });
      adopt = {
        engine: result.challenge.engine,
        storagePath: result.challenge.storagePath,
      };

      console.warn(
        `[discover] blocked again (${result.challenge.reason}) in same window — ` +
          `waiting for clear (round ${round + 1}/${maxRounds})…`
      );

      const page = await result.challenge.engine.getPage();
      const cleared = await this.waitForInterstitialClear(page, 300_000);
      if (!cleared) {
        console.warn(
          "[discover] still blocked after wait — tearing down; scout will use existing allowlist"
        );
        await clearInterstitialSession(false);
        ctx.discoveryCandidates = [];
        ctx.stageResults = {
          ...(ctx.stageResults ?? {}),
          discover: {
            enabled: true,
            count: 0,
            captcha: "still_blocked",
            skippedReason: result.skippedReason,
          },
        };
        return true;
      }

      await saveInterstitialCookies();
      console.log("[discover] wall cleared again — resuming discovery in same browser");
    }

    console.warn("[discover] exceeded clear/retry rounds — giving up");
    await clearInterstitialSession(false);
    ctx.discoveryCandidates = [];
    return true;
  }

  private async waitForInterstitialClear(
    page: import("playwright").Page,
    timeoutMs: number
  ): Promise<boolean> {
    const pollMs = Number(process.env.REDDIT_INTERSTITIAL_POLL_MS ?? "2000");
    const interval = Number.isFinite(pollMs) && pollMs >= 500 ? pollMs : 2000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const wall = await detectInterstitial(page);
        if (!wall.challenged) return true;
      } catch {
        /* page mid-navigation */
      }
      await new Promise((r) => setTimeout(r, interval));
    }
    try {
      return !(await detectInterstitial(page)).challenged;
    } catch {
      return false;
    }
  }

  private async applyDiscoverFeedback(
    feedback: FeedbackResponse
  ): Promise<boolean> {
    const ctx = this.options.getContext();
    // Soft-abort: skip promotion and continue to scout.
    if (isAbortResponse(feedback)) {
      console.log("[discover] aborted — no allowlist promotion");
      this.patchDiscoverEvidence(ctx, { decision: "abort" });
      return false;
    }

    const candidates = (ctx.discoveryCandidates ?? []) as DiscoveryCandidate[];
    const parsed = parseDiscoveryChoices(
      feedback.value,
      candidates.map((c) => c.name)
    );
    if (parsed.action === "skip") {
      console.log("[discover] skipped promotion");
      this.patchDiscoverEvidence(ctx, { decision: "skip" });
      return true;
    }

    const store = getAllowlistStore();
    const promotedNames: string[] = [];
    let firstMemory: MemoryWriteEvidence | undefined;
    const preferDomain = communityFactDomain("preference");
    const rulesDomain = communityFactDomain("rules");

    for (const name of parsed.names) {
      const promoted = await store.promote(name);
      if (!promoted) {
        console.warn(`[discover] promote failed for r/${name}`);
        continue;
      }
      promotedNames.push(promoted.name);

      const eventId = `promote:${promoted.name}`;
      const facets = [
        preferDomain
          ? {
              content: CommunityMemory.allowlistPromoted(
                promoted.name,
                promoted.note
              ),
              domain: preferDomain,
            }
          : null,
        rulesDomain
          ? {
              content: CommunityMemory.subredditRules(
                promoted.name,
                promoted.note
              ),
              domain: rulesDomain,
            }
          : null,
      ].filter((f): f is { content: string; domain: string } => Boolean(f));

      const written = await this.options.memory.addEvent(eventId, facets, {
        source: `relay:${APP_ID}`,
      });
      if (!firstMemory) {
        firstMemory = {
          attempted: facets.length > 0,
          ok: written.length > 0,
          domain: preferDomain,
          outcome: "promote",
          eventId,
          action: written[0]?.action,
        };
      }
      console.log(
        `[discover] promoted r/${promoted.name} → postable allowlist` +
          (written.length
            ? ` (event=${eventId} action=${written[0]?.action ?? "?"})`
            : " (voltmem event skipped/fail-open)")
      );
    }

    if (promotedNames.length === 0) {
      this.patchDiscoverEvidence(ctx, { decision: "skip" });
      return true;
    }

    ctx.lastPromotedSubreddit = promotedNames[0];
    this.patchDiscoverEvidence(ctx, {
      decision: "promote",
      promoted: promotedNames[0],
      promotedNames,
      memory: firstMemory,
    });
    return true;
  }

  private async runEnsureSessionStart(ctx: AgentContext): Promise<void> {
    const cfg = getCommunityConfig();
    const force =
      process.env.REDDIT_ENSURE_SESSION === "true" ||
      process.env.REDDIT_ENSURE_SESSION === "1";

    if (cfg.reddit.transport === "computer" && this.options.computerRun) {
      await this.runEnsureSessionComputer(ctx);
      return;
    }

    if (await hasStorageState(cfg.reddit)) {
      const result: EnsureSessionResult = { ok: true, source: "jar" };
      this.setEnsureSession(ctx, result);
      console.log("[ensure_session] cookie jar present — skip login");
      return;
    }

    if (cfg.reddit.hasUserPass) {
      console.log("[ensure_session] env credentials — logging in…");
      const login = await loginRedditBrowser({ cfg, clearJar: true });
      if (!login.ok) {
        throw new Error(login.error ?? "ensure_session env login failed");
      }
      this.setEnsureSession(ctx, {
        ok: true,
        source: "env",
        storagePath: login.storagePath,
        challenged: login.challenged,
      });
      return;
    }

    if (!force && !this.sessionRequiredForRun(cfg)) {
      this.setEnsureSession(ctx, { ok: true, source: "deferred" });
      console.log(
        "[ensure_session] deferred (dry-run / non-browser write) — no HITL login"
      );
      return;
    }

    // HITL credential feedback will run next.
    console.log("[ensure_session] waiting for HITL credentials…");
  }

  /**
   * Apron ensure_session: open Reddit on the warm desktop, classify,
   * park + confirmation HITL when login/CAPTCHA needed. Never auto-solves.
   */
  private async runEnsureSessionComputer(ctx: AgentContext): Promise<void> {
    const runSession = this.options.computerRun;
    if (!runSession) {
      this.setEnsureSession(ctx, {
        ok: false,
        error: "computer transport but no ComputerRunSession",
      });
      return;
    }

    const cfg = getCommunityConfig();
    const evidenceDir = path.join(
      cfg.reddit.dataDir,
      "evidence",
      "computer",
      "ensure_session"
    );

    console.log(
      `[ensure_session] computer desktop via ${cfg.computer.gatewayUrl} ` +
        `job_id=${runSession.jobId}`
    );

    // First look at home — feed means already logged-in (warm profile).
    const home = await prepareComputerChallenge({
      runSession,
      evidenceDir,
      reason: "login",
      url: "https://www.reddit.com/",
      settleMs: cfg.computer.settleMs,
      notify: (msg) => this.options.adapter?.notify?.(msg) ?? Promise.resolve(),
    });

    if (home.status === "clear") {
      await runSession.park();
      this.setEnsureSession(ctx, {
        ok: true,
        source: "computer",
        vncUrl: home.vncUrl ?? runSession.vncUrl,
      });
      console.log(
        "[ensure_session] computer — already looks logged in (feed)" +
          (home.vncUrl ? ` vnc=${home.vncUrl}` : "")
      );
      return;
    }

    if (home.status === "rate_limit") {
      await runSession.park();
      this.setEnsureSession(ctx, {
        ok: false,
        error: "rate_limit",
        vncUrl: home.vncUrl ?? runSession.vncUrl,
      });
      console.warn(
        "[ensure_session] computer — rate limit wall; cool down before retry"
      );
      return;
    }

    if (home.status === "error") {
      this.setEnsureSession(ctx, {
        ok: false,
        error: home.error,
        vncUrl: home.vncUrl ?? runSession.vncUrl,
      });
      throw new Error(
        `ensure_session computer failed: ${home.error ?? "unknown"}`
      );
    }

    // Wall on home — open login URL for a clearer VNC target (session still parked).
    const loginPage = await prepareComputerChallenge({
      runSession,
      evidenceDir,
      reason: "login",
      url: "https://www.reddit.com/login/",
      settleMs: cfg.computer.settleMs,
      fileStem: `ensure-login-${Date.now()}`,
      notify: (msg) => this.options.adapter?.notify?.(msg) ?? Promise.resolve(),
    });

    if (loginPage.status === "clear") {
      await runSession.park();
      this.setEnsureSession(ctx, {
        ok: true,
        source: "computer",
        vncUrl: loginPage.vncUrl ?? runSession.vncUrl,
      });
      console.log("[ensure_session] computer — clear after opening login URL");
      return;
    }

    if (loginPage.status === "rate_limit") {
      this.setEnsureSession(ctx, {
        ok: false,
        error: "rate_limit",
        vncUrl: loginPage.vncUrl ?? runSession.vncUrl,
      });
      return;
    }

    if (loginPage.status === "error") {
      this.setEnsureSession(ctx, {
        ok: false,
        error: loginPage.error,
        vncUrl: loginPage.vncUrl ?? runSession.vncUrl,
      });
      throw new Error(
        `ensure_session computer login open failed: ${loginPage.error ?? "unknown"}`
      );
    }

    // Wall — confirmation FP next (Approve = human finished login/CAPTCHA in VNC).
    ctx.computerEnsureChallenge = loginPage.hitl;
    console.log(
      "[ensure_session] computer — waiting for HITL Approve after login/CAPTCHA in VNC" +
        (loginPage.hitl.vncUrl ? ` vnc=${loginPage.hitl.vncUrl}` : "")
    );
  }

  private async shouldSkipEnsureSessionFeedback(
    fp: FeedbackPoint,
    context: AgentContext
  ): Promise<boolean> {
    const prior = context.stageResults?.ensure_session as
      | EnsureSessionResult
      | undefined;
    const computerChallenge = context.computerEnsureChallenge as
      | ComputerChallengeHitlContext
      | undefined;

    if (fp.type === "confirmation") {
      // Computer VNC login/CAPTCHA — human Approves when done.
      if (computerChallenge) return false;
      return true;
    }

    if (fp.type !== "credential") return true;

    // VNC path owns the challenge — skip username/password / OTP prompts.
    if (computerChallenge) return true;

    if (isOtpCredentialPoint(fp.description)) {
      // v1: 2FA/CAPTCHA via headed browser + login onChallenge; dedicated OTP ask later
      return true;
    }

    if (isLoginCredentialPoint(fp.description)) {
      if (
        prior?.ok &&
        (prior.source === "jar" ||
          prior.source === "env" ||
          prior.source === "hitl" ||
          prior.source === "computer")
      ) {
        return true;
      }
      if (prior?.source === "deferred") return true;
      // Computer start already resolved (ok or hard fail) — no credential ask.
      if (prior && !computerChallenge) return true;
      return false;
    }

    return true;
  }

  private async applyEnsureSessionFeedback(
    feedback: FeedbackResponse
  ): Promise<void> {
    const ctx = this.options.getContext();
    const computerChallenge = ctx.computerEnsureChallenge as
      | ComputerChallengeHitlContext
      | undefined;

    if (computerChallenge) {
      await this.applyEnsureSessionComputerFeedback(feedback, computerChallenge);
      return;
    }

    if (isAbortResponse(feedback)) {
      this.setEnsureSession(ctx, {
        ok: false,
        error: "aborted",
      });
      return;
    }

    const creds = parseCredentialValue(feedback.value);
    if (!creds) {
      throw new Error(
        "ensure_session: expected credential value as username\\npassword (or { username, password })"
      );
    }

    // Never log password / full credential payload.
    console.log(`[ensure_session] HITL login as u/${creds.username}…`);

    const cfg = getCommunityConfig();
    const login = await loginRedditBrowser({
      cfg,
      username: creds.username,
      password: creds.password,
      clearJar: true,
      headless: false,
      onChallenge: async (info) => {
        console.warn(`[ensure_session] ${info.hint}`);
        const text =
          `🔐 Reddit login needs a step in the headed browser.\n` +
          `${info.hint}\n` +
          `${info.url}\n` +
          `Finish CAPTCHA / 2FA there — we auto-continue when login completes (reddit_session).`;
        try {
          await this.options.adapter?.notify?.(text);
        } catch (err) {
          console.warn("[ensure_session] notify failed:", err);
        }
      },
    });

    if (!login.ok) {
      throw new Error(login.error ?? "ensure_session HITL login failed");
    }

    this.setEnsureSession(ctx, {
      ok: true,
      source: "hitl",
      storagePath: login.storagePath,
      challenged: login.challenged,
    });
  }

  /**
   * Approve = human confirms login/CAPTCHA finished on the computer desktop.
   * Best-effort reclassify; trust Approve even if classify is still unsure.
   */
  private async applyEnsureSessionComputerFeedback(
    feedback: FeedbackResponse,
    challenge: ComputerChallengeHitlContext
  ): Promise<void> {
    const ctx = this.options.getContext();
    const runSession = this.options.computerRun;
    const vncUrl = challenge.vncUrl ?? runSession?.vncUrl;

    if (isAbortResponse(feedback)) {
      clearComputerChallengeSession();
      delete ctx.computerEnsureChallenge;
      this.setEnsureSession(ctx, {
        ok: false,
        error: "aborted",
        vncUrl,
      });
      return;
    }

    let stillChallenged = true;
    const session = getComputerChallengeSession();
    if (session) {
      try {
        const once = await pollComputerChallengeOnce(session);
        stillChallenged = !once.clear;
        if (stillChallenged) {
          console.warn(
            `[ensure_session] computer Approve received but classify still sees ` +
              `${once.decision.pageClass} — trusting human confirmation`
          );
        } else {
          console.log(
            "[ensure_session] computer — classify confirms clear after Approve"
          );
        }
      } catch (err) {
        console.warn("[ensure_session] computer recheck failed:", err);
      }
    }

    clearComputerChallengeSession();
    delete ctx.computerEnsureChallenge;

    if (runSession) {
      await runSession.park();
    }

    this.setEnsureSession(ctx, {
      ok: true,
      source: "computer",
      challenged: stillChallenged,
      vncUrl,
    });
    console.log(
      "[ensure_session] computer — session accepted after HITL Approve" +
        (vncUrl ? ` vnc=${vncUrl}` : "")
    );
  }

  /**
   * Browser scout needs a cookie jar even when dry-run (read path).
   * Computer transport always ensures the desktop session when bound.
   * OAuth/fixtures/json do not. Force with REDDIT_ENSURE_SESSION=true always works.
   */
  private sessionRequiredForRun(cfg: CommunityRuntimeConfig): boolean {
    if (cfg.reddit.transport === "computer" && this.options.computerRun) {
      return true;
    }
    if (cfg.reddit.transport === "oauth" && cfg.reddit.oauthConfigured) return false;
    if (cfg.reddit.transport === "fixtures" || cfg.reddit.transport === "json") return false;
    if (cfg.reddit.transport === "browser" || cfg.reddit.transport === "auto") return true;
    return !cfg.reddit.dryRun;
  }

  private usesComputerChallenge(): boolean {
    return (
      getCommunityConfig().reddit.transport === "computer" &&
      Boolean(this.options.computerRun)
    );
  }

  private challengeReasonToComputer(
    reason: string | undefined
  ): "login" | "interstitial" {
    if (reason === "login_wall" || reason === "login_pending") return "login";
    return "interstitial";
  }

  /**
   * Close any headed Chromium hand-off and park a Apron challenge
   * for FeedbackBroker confirmation (VNC + Approve).
   */
  private async handOffDiscoverChallengeToComputer(
    ctx: AgentContext,
    challenge: {
      url: string;
      reason: string;
      title?: string;
      storagePath?: string;
      engine?: unknown;
    }
  ): Promise<void> {
    try {
      await clearInterstitialSession(false);
    } catch {
      /* headed may already be closed */
    }

    const prepared = await this.prepareBoundComputerChallenge({
      url: challenge.url,
      reason: this.challengeReasonToComputer(challenge.reason),
      fileStem: `discover-${Date.now()}`,
    });

    if (prepared.status === "clear") {
      console.log(
        "[discover] computer — wall cleared without HITL; continuing discovery"
      );
      await this.continueDiscoveryAfterClear(ctx, null);
      return;
    }

    if (prepared.status === "rate_limit") {
      console.warn("[discover] computer — rate limit; skipping discovery proposals");
      ctx.discoveryCandidates = [];
      return;
    }

    if (prepared.status === "error") {
      console.warn(`[discover] computer challenge failed: ${prepared.error}`);
      ctx.discoveryCandidates = [];
      return;
    }

    ctx.computerDiscoverChallenge = prepared.hitl;
    ctx.discoverChallenge = {
      url: challenge.url,
      reason: challenge.reason,
      title: challenge.title,
      storagePath: challenge.storagePath,
      transport: "computer",
      vncUrl: prepared.hitl.vncUrl,
    };
    console.log(
      `[discover] paused for computer HITL (${challenge.reason}) — solve in VNC then Approve` +
        (prepared.hitl.vncUrl ? ` vnc=${prepared.hitl.vncUrl}` : "")
    );
  }

  private async handOffScoutChallengeToComputer(
    ctx: AgentContext,
    challenge: {
      url: string;
      subreddit: string;
      reason: string;
      blockedSubs: string[];
    }
  ): Promise<void> {
    try {
      await clearInterstitialSession(false);
    } catch {
      /* ignore */
    }

    const prepared = await this.prepareBoundComputerChallenge({
      url: challenge.url,
      reason: this.challengeReasonToComputer(challenge.reason),
      fileStem: `scout-${challenge.subreddit}-${Date.now()}`,
    });

    if (prepared.status === "clear") {
      console.log(
        `[scout] computer — r/${challenge.subreddit} clear without HITL; retrying scout`
      );
      await this.runScout(ctx);
      return;
    }

    if (prepared.status === "rate_limit") {
      console.warn(
        `[scout] computer — rate limit on r/${challenge.subreddit}; not escalating HITL`
      );
      return;
    }

    if (prepared.status === "error") {
      console.warn(`[scout] computer challenge failed: ${prepared.error}`);
      return;
    }

    ctx.computerScoutChallenge = prepared.hitl;
    ctx.interstitialChallenge = {
      url: challenge.url,
      subreddit: challenge.subreddit,
      blockedSubs: challenge.blockedSubs,
      reason: challenge.reason,
      transport: "computer",
      vncUrl: prepared.hitl.vncUrl,
      live: false,
    };
    console.log(
      `[scout] paused for computer HITL on r/${challenge.subreddit} (${challenge.reason}) — VNC then Approve` +
        (prepared.hitl.vncUrl ? ` vnc=${prepared.hitl.vncUrl}` : "")
    );
  }

  private async prepareBoundComputerChallenge(opts: {
    url: string;
    reason: "login" | "interstitial";
    fileStem?: string;
  }): Promise<Awaited<ReturnType<typeof prepareComputerChallenge>>> {
    const runSession = this.options.computerRun;
    if (!runSession) {
      return { status: "error", error: "no ComputerRunSession" };
    }
    const cfg = getCommunityConfig();
    const evidenceDir = path.join(
      cfg.reddit.dataDir,
      "evidence",
      "computer",
      "challenge"
    );
    return prepareComputerChallenge({
      runSession,
      evidenceDir,
      reason: opts.reason,
      url: opts.url,
      settleMs: cfg.computer.settleMs,
      fileStem: opts.fileStem,
      notify: (msg) => this.options.adapter?.notify?.(msg) ?? Promise.resolve(),
    });
  }

  /** Approve received — optional classify recheck, then park; trust human. */
  private async trustComputerChallengeApprove(
    label: string
  ): Promise<void> {
    const session = getComputerChallengeSession();
    if (session) {
      try {
        const once = await pollComputerChallengeOnce(session);
        if (once.clear) {
          console.log(`[${label}] computer classify confirms clear after Approve`);
        } else {
          console.warn(
            `[${label}] computer Approve but classify still ${once.decision.pageClass} — trusting human`
          );
        }
      } catch (err) {
        console.warn(`[${label}] computer recheck failed:`, err);
      }
    }
    clearComputerChallengeSession();
    await this.options.computerRun?.park();
  }

  private setEnsureSession(ctx: AgentContext, result: EnsureSessionResult): void {
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      ensure_session: result,
    };
  }

  /** Create-lane: winner remodel → one proposal opportunity for jobs HITL. */
  private async runCreate(ctx: AgentContext): Promise<void> {
    const { runCreatePipeline } = await import("./stages/create/run-create.js");
    const result = await runCreatePipeline(ctx);
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      create: {
        status: result.status,
        message: result.message,
        proposalCount: result.proposals.length,
        titles: result.proposals.map((p) => p.title),
      },
    };
    if (result.status !== "ok") {
      console.warn(`[create] ${result.message}`);
    }
  }

  private async runScout(
    ctx: AgentContext,
    opts?: { isFallbackRescout?: boolean }
  ): Promise<void> {
    const cfg = getCommunityConfig();
    const store = getAllowlistStore();
    const prefer =
      typeof ctx.lastPromotedSubreddit === "string"
        ? ctx.lastPromotedSubreddit
        : undefined;
    const subreddits = await store.pickScoutSubs(
      cfg.scout.maxSubs,
      cfg.discover.exploreSlot,
      prefer ? { prefer } : undefined
    );
    await store.recordScouted(subreddits);
    console.log(
      `[scout] allowlist (${subreddits.length}): ${subreddits
        .map((s) => `r/${s}`)
        .join(", ")}` + (opts?.isFallbackRescout ? " · empty-scout fallback re-scout" : "")
    );

    const prior = await this.options.store.list({
      appId: APP_ID,
      limit: 500,
    });
    const excludeIds = prior.map((r) => r.id);

    const kind = resolveEngageKindFromContext(ctx);
    const result = await scoutOpportunities({
      limit: 5,
      subreddits,
      excludeIds,
      kind,
    });
    await this.applyScoutResult(ctx, result, excludeIds.length);

    if (!opts?.isFallbackRescout) {
      const pendingHitl = await this.maybeBeginEmptyScoutDiscoverFallback(
        ctx,
        result,
        excludeIds.length
      );
      if (pendingHitl) {
        // Discover choice / challenge HITL runs via scout feedback_points next.
        return;
      }
      // Fallback already re-scouted + applied cadence inside finishEmptyScoutFallbackRescout.
      if (ctx.discoverEmptyScoutFallbackDone) return;
    }

    // Cadence used to run only after post_watch (same parent). Engage no longer
    // includes that stage — trim scout opportunities here before jobs fanout.
    await this.applyCadenceGate(ctx);
  }

  /**
   * After an empty first scout, optionally force discover once.
   * @returns true when HITL must run before re-scout (leave scout FPs active).
   */
  private async maybeBeginEmptyScoutDiscoverFallback(
    ctx: AgentContext,
    scoutResult: Awaited<ReturnType<typeof scoutOpportunities>>,
    excludedSeen: number
  ): Promise<boolean> {
    const cfg = getCommunityConfig();
    const dailyCount = await readEmptyScoutFallbackDailyCount(
      cfg.reddit.dataDir
    );
    const decision = shouldTriggerEmptyScoutFallback({
      onEmptyScout: cfg.discover.onEmptyScout,
      discoverMode: cfg.discover.mode,
      onEmptyScoutMax: cfg.discover.onEmptyScoutMax,
      onEmptyScoutMaxPerDay: cfg.discover.onEmptyScoutMaxPerDay,
      dailyCount,
      opportunityCount: scoutResult.drafts.length,
      discoverRan: Boolean(ctx.discoverRan),
      discoverSkipReason:
        typeof ctx.discoverSkipReason === "string"
          ? ctx.discoverSkipReason
          : undefined,
      discoverEmptyScoutAttempts: Number(ctx.discoverEmptyScoutAttempts ?? 0),
      discoverEmptyScoutFallbackDone: Boolean(
        ctx.discoverEmptyScoutFallbackDone
      ),
      excludedSeen,
      hasChallenge: Boolean(scoutResult.challenge || ctx.interstitialChallenge),
      report: scoutResult.report,
    });

    if (!decision.ok) {
      if (cfg.discover.onEmptyScout === "force") {
        console.log(`[discover] empty-scout fallback skipped — ${decision.reason}`);
      }
      return false;
    }

    const attempts = Number(ctx.discoverEmptyScoutAttempts ?? 0) + 1;
    ctx.discoverEmptyScoutAttempts = attempts;
    const dayAfter = await incrementEmptyScoutFallbackDailyCount(
      cfg.reddit.dataDir
    );
    console.log(
      `[discover] empty-scout fallback attempt ${attempts}/${cfg.discover.onEmptyScoutMax}` +
        ` (day ${dayAfter}/${cfg.discover.onEmptyScoutMaxPerDay}) — ${decision.reason}`
    );

    ctx.forceDiscover = true;
    ctx.emptyScoutFallbackActive = true;
    try {
      await this.runDiscover(ctx);
    } finally {
      delete ctx.forceDiscover;
    }

    const candidates = (ctx.discoveryCandidates ?? []) as DiscoveryCandidate[];
    const discoverChallenge = ctx.discoverChallenge as
      | { reason?: string }
      | undefined;

    if (discoverChallenge) {
      console.log(
        "[discover] empty-scout fallback paused for discover HITL (challenge)"
      );
      return true;
    }

    if (candidates.length > 0) {
      console.log(
        `[discover] empty-scout fallback paused for promote HITL (${candidates.length} candidate(s))`
      );
      return true;
    }

    console.log(
      "[discover] empty-scout fallback: no new postable — re-scouting once"
    );
    await this.finishEmptyScoutFallbackRescout(ctx);
    return false;
  }

  /** After promote/skip/challenge resolve — one re-scout, then mark done. */
  private async finishEmptyScoutFallbackRescout(
    ctx: AgentContext
  ): Promise<void> {
    ctx.discoverEmptyScoutFallbackDone = true;
    delete ctx.emptyScoutFallbackActive;
    delete ctx.discoveryCandidates;
    delete ctx.discoverChallenge;
    await this.runScout(ctx, { isFallbackRescout: true });
  }

  /**
   * Scout-stage HITL while empty-scout fallback discover is in flight.
   * Soft-abort (false) keeps the engage run going into re-scout.
   */
  private async applyEmptyScoutFallbackHitl(
    feedback: FeedbackResponse
  ): Promise<boolean> {
    const ctx = this.options.getContext();
    const hadChallenge = Boolean(ctx.discoverChallenge);
    let result: void | boolean;
    if (
      (ctx.discoverChallenge as { reason?: string } | undefined)?.reason ===
      "login_wall"
    ) {
      result = await this.applyDiscoverLoginFeedback(feedback);
    } else if (ctx.discoverChallenge) {
      result = await this.applyDiscoverCaptchaFeedback(feedback);
    } else {
      result = await this.applyDiscoverFeedback(feedback);
    }
    this.finishDiscoverHitlWait(feedback);
    this.finishScoutHitlWait();

    // Still need another discover HITL round (e.g. captcha then choice).
    if (ctx.discoverChallenge) {
      return typeof result === "boolean" ? result : true;
    }
    const candidates = (ctx.discoveryCandidates ?? []) as DiscoveryCandidate[];
    // Login/captcha clear may have produced candidates — choice FP still pending.
    if (candidates.length > 0 && hadChallenge) {
      return typeof result === "boolean" ? result : true;
    }

    if (candidates.length === 0 && !ctx.lastPromotedSubreddit) {
      console.log(
        "[discover] empty-scout fallback: no new postable after HITL — re-scouting once"
      );
    }

    await this.finishEmptyScoutFallbackRescout(ctx);
    // Soft-continue after abort so jobs still run (possibly empty).
    return false;
  }

  /**
   * Poll enrolled live posts for replies/removal; set follow-up drafts as
   * opportunities for the jobs fanout (own entrypoint — not part of engage).
   */
  private async runPostWatch(ctx: AgentContext): Promise<void> {
    const cfg = getCommunityConfig();
    try {
      if (!cfg.postWatch.enabled) {
        console.log("[post-watch] disabled — skipping");
        ctx.stageResults = {
          ...(ctx.stageResults ?? {}),
          post_watch: { skipped: true, reason: "disabled" },
        };
      } else {
        let result;
        try {
          result = await processDuePostWatches(cfg);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[post-watch] process failed: ${message}`);
          ctx.stageResults = {
            ...(ctx.stageResults ?? {}),
            post_watch: { ok: false, error: message },
          };
          return;
        }

        console.log(formatPostWatchLog(result));
        const existing =
          (ctx.opportunities as CommunityDraft[] | undefined) ?? [];
        if (result.followUps.length > 0) {
          ctx.opportunities = [...result.followUps, ...existing];
          console.log(
            `[post-watch] prepended ${result.followUps.length} follow-up draft(s)`
          );
        }

        let outcomeTagsWritten = 0;
        if (result.outcomeHints.length > 0) {
          try {
            const written = await writeOutcomeTagHints(
              this.options.memory,
              result.outcomeHints
            );
            outcomeTagsWritten = written.filter((w) => w.ok).length;
          } catch (err) {
            console.warn("[post-watch] outcome tag write failed:", err);
          }
        }

        ctx.stageResults = {
          ...(ctx.stageResults ?? {}),
          post_watch: {
            checked: result.checked,
            replied: result.replied,
            removed: result.removed,
            expired: result.expired,
            errors: result.errors,
            followUpIds: result.followUps.map((d) => d.id),
            outcomeHints: result.outcomeHints.map((h) => h.tag),
            outcomeTagsWritten,
            sweepId: result.sweep?.sweepId,
            sweepSuccess: result.sweep?.success,
            sweepPath: result.sweepPath,
            sweepCandidates: result.sweep?.candidates.map((c) => ({
              watchId: c.watchId,
              phase: c.phase,
              outcome: c.outcome,
              fetchOk: c.fetchOk,
            })),
          },
        };
      }
    } finally {
      await this.applyCadenceGate(ctx);
    }
  }

  /**
   * When COMPUTER_PREVIEW is on (default for REDDIT_TRANSPORT=computer),
   * open candidate thread URLs on a leased desktop before jobs HITL.
   * Failures warn only — do not abort the engage run.
   */
  private async runComputerDesktopPreview(ctx: AgentContext): Promise<void> {
    const cfg = getCommunityConfig();
    if (!cfg.computer.preview) return;

    const opportunities =
      (ctx.opportunities as CommunityDraft[] | undefined) ?? [];
    if (opportunities.length === 0) {
      console.log("[computer:preview] skipped — no opportunities");
      return;
    }

    console.log(
      `[computer:preview] touring up to ${cfg.computer.previewMax} thread(s) ` +
        `via ${cfg.computer.gatewayUrl}`
    );

    try {
      const result = await runComputerDesktopPreview({
        opportunities,
        cfg,
        engine: this.options.computerEngine,
        runSession: this.options.computerRun,
      });
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        computer_preview: {
          success: result.success,
          skipped: result.skipped ?? false,
          reason: result.reason,
          error: result.error,
          vncUrl: result.vncUrl,
          evidencePaths: result.evidencePaths,
          urls: result.urls,
        },
      };
      if (result.skipped) {
        console.log(`[computer:preview] skipped — ${result.reason}`);
        return;
      }
      if (!result.success) {
        console.warn(
          `[computer:preview] failed (continuing engage): ${result.error}` +
            (result.vncUrl ? ` vnc=${result.vncUrl}` : "")
        );
        return;
      }
      console.log(
        `[computer:preview] ok urls=${result.urls?.length ?? 0}` +
          (result.vncUrl ? ` vnc=${result.vncUrl}` : "") +
          (result.evidencePaths?.length
            ? ` evidence=${result.evidencePaths.join(", ")}`
            : "")
      );
    } catch (err) {
      console.warn("[computer:preview] threw (continuing engage):", err);
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        computer_preview: {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  /**
   * Cap opportunities by remaining daily help/promo slots (ledger-backed).
   * Runs after post_watch so follow-ups are included before jobs fanout.
   */
  private async applyCadenceGate(ctx: AgentContext): Promise<void> {
    const cfg = getCommunityConfig();
    const cadence = await resolveCadenceStatus(cfg);
    ctx.cadenceStatus = cadence;
    console.log(formatCadenceLog(cadence));

    const before =
      (ctx.opportunities as CommunityDraft[] | undefined) ?? [];
    const after = trimOpportunitiesForCadence(before, cadence);
    if (after.length !== before.length) {
      ctx.opportunities = after;
      console.log(
        `[cadence] trimmed opportunities ${before.length} → ${after.length}` +
          (cadence.dayExhausted ? " (day exhausted)" : "")
      );
    }

    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      cadence: {
        enabled: cadence.enabled,
        dayKey: cadence.dayKey,
        weekKey: cadence.weekKey,
        helpPostedToday: cadence.helpPostedToday,
        presencePostedToday: cadence.presencePostedToday,
        promoPostedToday: cadence.promoPostedToday,
        createPostedThisWeek: cadence.createPostedThisWeek,
        helpRemaining: cadence.helpRemaining,
        presenceRemaining: cadence.presenceRemaining,
        promoRemaining: cadence.promoRemaining,
        createRemaining: cadence.createRemaining,
        dayExhausted: cadence.dayExhausted,
        trimmedFrom: before.length,
        trimmedTo: after.length,
      },
    };
  }

  /**
   * Continue scout in the live headed browser after login/CAPTCHA HITL.
   * Skips re-prompting login for `skipSub` if still gated; scouts the rest.
   *
   * If Reddit challenges again, wait in the same window — the scout
   * confirmation FP is already consumed, so we cannot re-HITL via Telegram
   * (same pattern as continueDiscoveryAfterClear).
   */
  private async continueScoutInSession(
    ctx: AgentContext,
    live: NonNullable<ReturnType<typeof getInterstitialSession>>,
    skipSub: string
  ): Promise<void> {
    const cfg = getCommunityConfig();
    const store = getAllowlistStore();
    const prefer =
      typeof ctx.lastPromotedSubreddit === "string"
        ? ctx.lastPromotedSubreddit
        : undefined;
    const subreddits = await store.pickScoutSubs(
      cfg.scout.maxSubs,
      cfg.discover.exploreSlot,
      prefer ? { prefer } : undefined
    );
    await store.recordScouted(subreddits);
    const prior = await this.options.store.list({
      appId: APP_ID,
      limit: 500,
    });
    const excludeIds = prior.map((r) => r.id);

    console.log(
      `[scout] continuing in same headed browser after challenge clear ` +
        `(skip re-HITL for r/${skipSub})`
    );

    let adopt: { engine: typeof live.engine; storagePath: string } = {
      engine: live.engine,
      storagePath: live.storagePath,
    };
    const skipHitl = new Set([skipSub.replace(/^r\//i, "").toLowerCase()]);
    const maxRounds = 3;

    for (let round = 0; round < maxRounds; round++) {
      const result = await scoutOpportunities({
        limit: 5,
        subreddits,
        excludeIds,
        kind: resolveEngageKindFromContext(ctx),
        adopt,
        skipLoginHitlSubs: [...skipHitl],
      });

      if (!result.challenge) {
        await this.applyScoutResult(ctx, result, excludeIds.length);
        if (!ctx.interstitialChallenge) {
          await clearInterstitialSession(true);
        }
        return;
      }

      // applyScoutResult would set interstitialChallenge for Telegram — but
      // confirmation FP is consumed. Wait inline instead.
      setInterstitialSession({
        engine: result.challenge.engine,
        storagePath: result.challenge.storagePath,
        url: result.challenge.url,
        subreddit: result.challenge.subreddit,
        blockedSubs: result.blocked
          .filter((b) => b.reason !== "rate_limit")
          .map((b) => b.subreddit),
      });
      adopt = {
        engine: result.challenge.engine,
        storagePath: result.challenge.storagePath,
      };
      skipHitl.add(result.challenge.subreddit.toLowerCase());

      console.warn(
        `[scout] blocked again (${result.challenge.reason}) on r/${result.challenge.subreddit} ` +
          `in same window — waiting for clear (round ${round + 1}/${maxRounds})…`
      );
      try {
        await this.options.adapter?.notify?.(
          `🔐 Reddit challenged again (r/${result.challenge.subreddit}, ${result.challenge.reason}).\n` +
            `Solve it in the headed browser — we auto-continue when it clears.`
        );
      } catch {
        /* ignore */
      }

      const page = await result.challenge.engine.getPage();
      const cleared = await this.waitForInterstitialClear(page, 300_000);
      if (!cleared) {
        console.warn(
          "[scout] still blocked after wait — keeping drafts so far; tearing down"
        );
        await this.applyScoutResult(
          ctx,
          { ...result, challenge: undefined },
          excludeIds.length
        );
        delete ctx.interstitialChallenge;
        await clearInterstitialSession(false);
        return;
      }

      await saveInterstitialCookies();
      console.log(
        "[scout] wall cleared again — resuming scout in same headed browser"
      );
    }

    console.warn("[scout] exceeded clear/retry rounds — giving up continue");
    await clearInterstitialSession(false);
    delete ctx.interstitialChallenge;
  }

  private async applyScoutResult(
    ctx: AgentContext,
    result: Awaited<ReturnType<typeof scoutOpportunities>>,
    excludedSeen: number
  ): Promise<void> {
    const opportunities = result.drafts;

    console.log(
      `[scout] ${opportunities.length} actionable (score ≥ ${ACTIONABLE_SCORE_MIN}/${SCORE_MAX}) via ${result.source}` +
        (excludedSeen ? ` · excluded ${excludedSeen} already-seen` : "")
    );
    for (const d of opportunities) {
      console.log(
        `  - [${scoreTotal(d.score)}/${SCORE_MAX}] r/${d.subreddit} · ${d.threadTitle}`
      );
    }
    ctx.opportunities = opportunities;
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      scout: {
        count: opportunities.length,
        ids: opportunities.map((d) => d.id),
        source: result.source,
        blocked: result.blocked,
        timedOut: result.timedOut,
        excludedSeen,
        report: result.report,
      },
    };

    if (result.challenge) {
      if (this.usesComputerChallenge()) {
        await this.handOffScoutChallengeToComputer(ctx, {
          url: result.challenge.url,
          subreddit: result.challenge.subreddit,
          reason: result.challenge.reason,
          blockedSubs: result.blocked
            .filter((b) => b.reason !== "rate_limit")
            .map((b) => b.subreddit),
        });
        return;
      }

      setInterstitialSession({
        engine: result.challenge.engine,
        storagePath: result.challenge.storagePath,
        url: result.challenge.url,
        subreddit: result.challenge.subreddit,
        blockedSubs: result.blocked
          .filter((b) => b.reason !== "rate_limit")
          .map((b) => b.subreddit),
      });

      if (result.challenge.reason === "login_wall") {
        const loginOutcome = await this.prepareLoginWallSession();
        if (loginOutcome === "logged_in") {
          const live = getInterstitialSession();
          if (live) {
            console.log(
              "[scout] login wall cleared with env credentials — continuing in same browser"
            );
            delete ctx.interstitialChallenge;
            await this.continueScoutInSession(
              ctx,
              live,
              result.challenge.subreddit
            );
            return;
          }
        }
        ctx.interstitialChallenge = {
          url: result.challenge.url,
          subreddit: result.challenge.subreddit,
          blockedSubs: result.blocked
            .filter((b) => b.reason !== "rate_limit")
            .map((b) => b.subreddit),
          storagePath: result.challenge.storagePath,
          reason: "login_wall",
          live: true,
        };
        console.log(
          `[scout] paused for LOGIN credentials on r/${result.challenge.subreddit} — ` +
            `form open; reply via Telegram/CLI`
        );
        return;
      }

      ctx.interstitialChallenge = {
        url: result.challenge.url,
        subreddit: result.challenge.subreddit,
        blockedSubs: result.blocked
          .filter((b) => b.reason !== "rate_limit")
          .map((b) => b.subreddit),
        storagePath: result.challenge.storagePath,
        reason: result.challenge.reason,
        live: true,
      };
      console.log(
        `[scout] paused for CAPTCHA HITL on r/${result.challenge.subreddit} — ` +
          `browser left open; auto-detects clear (or Approve)`
      );
      return;
    }

    await this.maybeEscalateInterstitial(ctx, result.blocked);
  }

  /**
   * Fallback when browser scout did not hand off a live window.
   * With interstitialHitl, always park a headed browser and set
   * interstitialChallenge so the runtime WAITS for Telegram/CLI — never
   * "cleared without HITL" and proceed.
   */
  private async maybeEscalateInterstitial(
    ctx: AgentContext,
    blocked: Array<{ subreddit: string; url: string; reason: string }>
  ): Promise<void> {
    const cfg = getCommunityConfig();
    if (blocked.length === 0) return;

    // Rate-limit / already-handled login walls need cool-down or skip — not a
    // fresh headed CAPTCHA window. Credential HITL only comes from live handoff.
    const captchaBlocked = blocked.filter(
      (b) =>
        b.reason !== "rate_limit" &&
        b.reason !== "login_wall" &&
        b.reason !== "login_pending" &&
        b.reason !== "skipped_after_hitl"
    );
    const rateLimited = blocked.filter((b) => b.reason === "rate_limit");
    const loginSkipped = blocked.filter(
      (b) => b.reason === "login_wall" || b.reason === "skipped_after_hitl"
    );
    if (rateLimited.length > 0) {
      console.warn(
        `[scout] rate-limited on ${rateLimited.map((b) => `r/${b.subreddit}`).join(", ")} — ` +
          `wait several minutes; raise REDDIT_SCOUT_DELAY_MS / lower REDDIT_SCOUT_MAX_SUBS`
      );
    }
    if (loginSkipped.length > 0) {
      console.warn(
        `[scout] skipped login-gated sub(s) after HITL: ${loginSkipped
          .map((b) => `r/${b.subreddit}`)
          .join(", ")}`
      );
    }
    if (captchaBlocked.length === 0) return;

    if (this.usesComputerChallenge()) {
      const first = captchaBlocked[0]!;
      await this.handOffScoutChallengeToComputer(ctx, {
        url: first.url,
        subreddit: first.subreddit,
        reason: first.reason,
        blockedSubs: captchaBlocked.map((b) => b.subreddit),
      });
      return;
    }

    if (!cfg.reddit.interstitialHitl) {
      console.warn(
        `[scout] ${captchaBlocked.length} sub(s) blocked by interstitial — unattended mode ` +
          `(set REDDIT_INTERSTITIAL_HITL=true or run headed to escalate via Telegram/CLI)`
      );
      return;
    }

    const first = captchaBlocked[0]!;
    console.log(
      `[scout] escalating interstitial for r/${first.subreddit} — opening headed browser and pausing for Approve`
    );

    const { engine, storagePath } = await createRedditBrowserEngine({
      cfg,
      useStoredSession: true,
      headless: false,
    });

    try {
      const page = await engine.getPage();
      await page.goto(first.url, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      const wall = await detectInterstitial(page);
      if (!wall.challenged) {
        console.log(
          "[scout] CAPTCHA not visible on re-open — keeping headed window open; " +
            "Approve in Telegram/CLI when the page looks clear (or Abort to skip)"
        );
      } else {
        console.log(
          `[scout] CAPTCHA still showing (${wall.reason}) — solve in the headed window, then Approve`
        );
      }
    } catch (err) {
      console.warn("[scout] failed to open interstitial window:", err);
      try {
        await engine.teardown();
      } catch {
        /* ignore */
      }
      return;
    }

    setInterstitialSession({
      engine,
      storagePath,
      url: first.url,
      subreddit: first.subreddit,
      blockedSubs: captchaBlocked.map((b) => b.subreddit),
    });

    if (first.reason === "login_wall") {
      const loginOutcome = await this.prepareLoginWallSession();
      if (loginOutcome === "logged_in") {
        const live = getInterstitialSession();
        if (live) {
          console.log(
            "[scout] login wall cleared with env credentials after escalate — continuing in same browser"
          );
          delete ctx.interstitialChallenge;
          await this.continueScoutInSession(ctx, live, first.subreddit);
          return;
        }
      }
      ctx.interstitialChallenge = {
        url: first.url,
        subreddit: first.subreddit,
        blockedSubs: captchaBlocked.map((b) => b.subreddit),
        storagePath: storageStatePath(cfg.reddit),
        reason: "login_wall",
      };
      console.log(
        "[scout] WAITING for Reddit credentials via Telegram/CLI (login form open)"
      );
      return;
    }

    ctx.interstitialChallenge = {
      url: first.url,
      subreddit: first.subreddit,
      blockedSubs: captchaBlocked.map((b) => b.subreddit),
      storagePath: storageStatePath(cfg.reddit),
      reason: first.reason,
    };
    console.log(
      "[scout] WAITING for human CAPTCHA solve via Telegram/CLI before continuing"
    );
  }

  /**
   * Click Log In on the headed interstitial session. If env credentials exist,
   * try an unattended fill first. Returns logged_in when the jar was saved.
   */
  private async prepareLoginWallSession(): Promise<
    "logged_in" | "credentials_needed"
  > {
    const session = getInterstitialSession();
    if (!session) return "credentials_needed";

    const onChallenge = async (info: { url: string; hint: string }) => {
      console.warn(`[login-wall] ${info.hint}`);
      const text =
        `🔐 Reddit needs a CAPTCHA / security check in the headed browser before login.\n` +
        `${info.hint}\n` +
        `${info.url}\n` +
        `Solve it there — we auto-continue when the login form appears.`;
      try {
        await this.options.adapter?.notify?.(text);
      } catch (err) {
        console.warn("[login-wall] notify failed:", err);
      }
    };

    try {
      const page = await session.engine.getPage();
      await openRedditLoginForm(page, { onChallenge });
      console.log("[login-wall] login form open in headed browser");

      const cfg = getCommunityConfig();
      const username = cfg.reddit.username?.trim();
      const password = cfg.reddit.password;
      if (username && password) {
        console.log(
          `[login-wall] trying env credentials as u/${username}…`
        );
        await fillAndSubmitRedditLogin(page, username, password, {
          onChallenge,
        });
        if (await waitUntilRedditLoggedIn(page, 45_000)) {
          await saveInterstitialCookies();
          console.log(
            `[login-wall] env login ok — jar saved (window kept open for continue)`
          );
          return "logged_in";
        }
        console.warn(
          "[login-wall] env credentials did not finish login — requesting HITL credentials"
        );
        await openRedditLoginForm(page, { onChallenge });
      }
    } catch (err) {
      console.warn("[login-wall] failed to open/fill login form:", err);
    }
    return "credentials_needed";
  }

  /**
   * Telegram/CLI credentials → fill headed browser → save jar → continue
   * scout in the SAME browser (skip re-HITL for that sub if still gated).
   */
  private async applyLoginWallCredentialFeedback(
    feedback: FeedbackResponse
  ): Promise<boolean | void> {
    const ctx = this.options.getContext();

    if (isAbortResponse(feedback)) {
      await clearInterstitialSession(false);
      delete ctx.interstitialChallenge;
      console.warn(
        "[scout] login HITL aborted — cookies not saved; continuing run"
      );
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        scout: {
          ...((ctx.stageResults?.scout as object) ?? {}),
          interstitial: "login_skipped",
        },
      };
      return false;
    }

    const creds = parseCredentialValue(feedback.value);
    if (!creds) {
      throw new Error(
        "scout login wall: expected username\\npassword (or { username, password })"
      );
    }

    const session = getInterstitialSession();
    if (!session) {
      throw new Error("scout login wall: no headed browser session");
    }

    const skipSub =
      (ctx.interstitialChallenge as { subreddit?: string } | undefined)
        ?.subreddit ?? session.subreddit;

    console.log(`[scout] filling Reddit login as u/${creds.username}…`);
    const page = await session.engine.getPage();
    await fillAndSubmitRedditLogin(page, creds.username, creds.password, {
      onChallenge: async (info) => {
        console.warn(`[scout] ${info.hint}`);
        try {
          await this.options.adapter?.notify?.(
            `🔐 ${info.hint}\n${info.url}\nSolve in the headed browser — we auto-continue when ready.`
          );
        } catch {
          /* ignore */
        }
      },
    });

    if (await waitUntilRedditLoggedIn(page, 60_000)) {
      await saveInterstitialCookies();
      delete ctx.interstitialChallenge;
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        scout: {
          ...((ctx.stageResults?.scout as object) ?? {}),
          interstitial: "logged_in",
          storagePath: session.storagePath,
        },
      };
      console.log(
        "[scout] login ok (reddit_session) — continuing scout in same headed browser"
      );
      await this.continueScoutInSession(ctx, session, skipSub);
      return;
    }

    // Password accepted but 2FA/CAPTCHA may remain — confirmation FP next.
    const prior = ctx.interstitialChallenge as Record<string, unknown> | undefined;
    ctx.interstitialChallenge = {
      ...(prior ?? {}),
      reason: "login_pending",
      url: page.url(),
    };
    console.log(
      "[scout] credentials submitted — finish 2FA/CAPTCHA in the headed window (auto-detect or Approve)"
    );
  }

  /** Discover-stage login wall: same fill/save, then retry discovery. */
  private async applyDiscoverLoginFeedback(
    feedback: FeedbackResponse
  ): Promise<boolean> {
    const ctx = this.options.getContext();

    if (isAbortResponse(feedback)) {
      await clearInterstitialSession(false);
      delete ctx.discoverChallenge;
      console.warn(
        "[discover] login HITL aborted — cookies not saved; continuing without new proposals"
      );
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        discover: {
          ...((ctx.stageResults?.discover as object) ?? {}),
          captcha: "login_skipped",
        },
      };
      return false;
    }

    const creds = parseCredentialValue(feedback.value);
    if (!creds) {
      throw new Error(
        "discover login wall: expected username\\npassword (or { username, password })"
      );
    }

    const session = getInterstitialSession();
    if (!session) {
      throw new Error("discover login wall: no headed browser session");
    }

    console.log(`[discover] filling Reddit login as u/${creds.username}…`);
    const page = await session.engine.getPage();
    await fillAndSubmitRedditLogin(page, creds.username, creds.password, {
      onChallenge: async (info) => {
        console.warn(`[discover] ${info.hint}`);
        try {
          await this.options.adapter?.notify?.(
            `🔐 ${info.hint}\n${info.url}\nSolve in the headed browser — we auto-continue when ready.`
          );
        } catch {
          /* ignore */
        }
      },
    });

    if (await waitUntilRedditLoggedIn(page, 60_000)) {
      await saveInterstitialCookies();
      delete ctx.discoverChallenge;
      console.log(
        `[discover] login ok — continuing discovery in same headed browser`
      );
      await this.continueDiscoveryAfterClear(ctx, getInterstitialSession());
      return true;
    }

    // Leave window for confirmation (2FA) if that FP is still pending.
    ctx.discoverChallenge = {
      ...((ctx.discoverChallenge as object) ?? {}),
      reason: "login_pending",
      url: page.url(),
    };
    console.log(
      "[discover] credentials submitted — finish 2FA/CAPTCHA in the headed window"
    );
    return true;
  }

  /**
   * Approve / auto-clear → save jar, continue scout in the SAME headed browser.
   * Abort → soft-abort (return false): tear down without saving; run continues.
   */
  private async applyInterstitialFeedback(
    feedback: FeedbackResponse
  ): Promise<boolean | void> {
    const ctx = this.options.getContext();
    const computerHitl = ctx.computerScoutChallenge as
      | ComputerChallengeHitlContext
      | undefined;

    if (computerHitl || (this.usesComputerChallenge() && ctx.interstitialChallenge)) {
      return this.applyScoutComputerChallengeFeedback(feedback);
    }

    const skipSub =
      (ctx.interstitialChallenge as { subreddit?: string } | undefined)
        ?.subreddit ?? "unknown";

    if (isAbortResponse(feedback)) {
      await clearInterstitialSession(false);
      delete ctx.interstitialChallenge;
      console.warn(
        "[scout] interstitial HITL aborted — cookies not saved; continuing run"
      );
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        scout: {
          ...((ctx.stageResults?.scout as object) ?? {}),
          interstitial: "skipped",
        },
      };
      return false; // soft abort
    }

    const live = getInterstitialSession();
    if (live) {
      await saveInterstitialCookies();
      delete ctx.interstitialChallenge;
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        scout: {
          ...((ctx.stageResults?.scout as object) ?? {}),
          interstitial: "cleared",
          storagePath: live.storagePath,
        },
      };
      console.log(
        "[scout] interstitial cleared — continuing scout in same headed browser"
      );
      await this.continueScoutInSession(ctx, live, skipSub);
      return;
    }

    // No live window — fall back to jar + fresh browser.
    delete ctx.interstitialChallenge;
    console.log(
      "[scout] interstitial HITL approved without live window — retrying scout"
    );
    await this.runScout(ctx);
    if (ctx.interstitialChallenge) {
      console.warn(
        "[scout] still challenged after Approve — tearing down; continuing with current opportunities"
      );
      await clearInterstitialSession(false);
      delete ctx.interstitialChallenge;
    }
  }

  private async applyScoutComputerChallengeFeedback(
    feedback: FeedbackResponse
  ): Promise<boolean | void> {
    const ctx = this.options.getContext();

    if (isAbortResponse(feedback)) {
      clearComputerChallengeSession();
      delete ctx.computerScoutChallenge;
      delete ctx.interstitialChallenge;
      await this.options.computerRun?.park();
      console.warn(
        "[scout] computer interstitial HITL aborted — continuing run"
      );
      ctx.stageResults = {
        ...(ctx.stageResults ?? {}),
        scout: {
          ...((ctx.stageResults?.scout as object) ?? {}),
          interstitial: "skipped",
        },
      };
      return false;
    }

    await this.trustComputerChallengeApprove("scout");
    delete ctx.computerScoutChallenge;
    delete ctx.interstitialChallenge;

    console.log(
      "[scout] computer challenge cleared — retrying scout (same ComputerRunSession)"
    );
    await this.runScout(ctx);
    if (ctx.interstitialChallenge || ctx.computerScoutChallenge) {
      console.warn(
        "[scout] still challenged after computer Approve — continuing with current opportunities"
      );
      clearComputerChallengeSession();
      delete ctx.computerScoutChallenge;
      delete ctx.interstitialChallenge;
      await this.options.computerRun?.park();
    }
  }

  private async runDraft(
    ctx: AgentContext,
    engine?: ExecutionEngine
  ): Promise<void> {
    const top =
      this.options.opportunity ??
      (ctx.opportunity as CommunityDraft | undefined) ??
      this.pickFromQueue(ctx);

    const runtimeCfg = getCommunityConfig();
    const warmup = await resolveWarmupStatus(runtimeCfg);
    ctx.warmupStatus = warmup;
    console.log(formatWarmupLog(warmup));

    // Probe whether a soft-mention (intensity 1) would breach the rolling promo ratio.
    const promo = await resolvePromoRatioStatus(runtimeCfg, {
      proposedIntensity: 1,
    });
    ctx.promoRatioStatus = promo;
    console.log(formatPromoRatioLog(promo));

    const cadence =
      (ctx.cadenceStatus as CadenceStatus | undefined) ??
      (await resolveCadenceStatus(runtimeCfg));
    ctx.cadenceStatus = cadence;
    console.log(formatCadenceLog(cadence));
    const draftKind = engageKindOf(top);
    if (cadence.enabled && draftKind === "presence" && cadence.presenceExhausted) {
      throw new Error(
        `cadence presence exhausted — ${cadence.presencePostedToday}/${cadence.maxPresencePerDay} (day ${cadence.dayKey})`
      );
    }
    if (cadence.enabled && draftKind === "create" && cadence.createExhausted) {
      throw new Error(
        `cadence create exhausted — ${cadence.createPostedThisWeek}/${cadence.maxCreatePerWeek} (week ${cadence.weekKey})`
      );
    }
    if (
      cadence.enabled &&
      draftKind !== "presence" &&
      draftKind !== "create" &&
      cadence.dayExhausted
    ) {
      throw new Error(
        `cadence day exhausted — help ${cadence.helpPostedToday}/${cadence.maxHelpPerDay}, ` +
          `promo ${cadence.promoPostedToday}/${cadence.maxPromoPerDay} (day ${cadence.dayKey})`
      );
    }
    if (
      cadence.enabled &&
      draftKind !== "presence" &&
      draftKind !== "create" &&
      cadence.helpExhausted &&
      cadence.promoExhausted === false
    ) {
      // Only promo slots left; refuse pure help drafts at execute via intensity check.
      console.log(
        "[cadence] help exhausted — remaining slot(s) are promo-only"
      );
    }

    const allowEntry = await getAllowlistStore().get(top.subreddit);
    const playbook = resolvePlaybook(allowEntry ?? top.subreddit);
    const ledger = await readPromoLedger(runtimeCfg.reddit.dataDir);
    const plugsThisWeek = countPlugsThisWeek(
      ledger.entries,
      top.subreddit
    );
    const plugsWeekBlocked = shouldBlockPlugForWeek(playbook, plugsThisWeek);
    console.log(
      `[playbook] r/${top.subreddit} ${formatPlaybookSummary(playbook)}` +
        ` plugsThisWeek=${plugsThisWeek}` +
        (plugsWeekBlocked ? " BLOCK_PLUGS" : "")
    );
    ctx.playbook = playbook;

    const memoryBlock = await this.options.memory.rememberForPrompt(
      `community reddit draft r/${top.subreddit} ${top.threadTitle} intensity feedback abort approve ${OUTCOME_REMEMBER_TOKENS}`,
      { limit: 5 }
    );
    if (memoryBlock) {
      console.log(`[draft] injected agent memory (${memoryBlock.split("\n").length} lines)`);
    } else {
      console.log(`[draft] no agent memory (engine=${this.options.memory.name})`);
    }
    ctx.agentMemory = memoryBlock;

    const specBindings = bindingsFromSpec(ctx.spec as Spec | undefined);
    const specBlocksPromo = specBindings?.allowPromo === false;
    const forceIntensity0 =
      warmup.active ||
      promo.blockPromo ||
      plugsWeekBlocked ||
      cadence.promoExhausted ||
      specBlocksPromo;
    if (specBlocksPromo) {
      console.log("[spec] no_promo — forcing intensity 0 for this draft");
    }
    const draftOverrides = {
      memoryBlock: memoryBlock || undefined,
      warmupActive: warmup.active,
      forceIntensity0:
        promo.blockPromo ||
        plugsWeekBlocked ||
        cadence.promoExhausted ||
        specBlocksPromo,
      plugsWeekBlocked,
      playbook,
    };
    let drafted: CommunityDraft;
    let provider: DraftProvider = "stub";
    let draftMedia: DraftMediaEvidence | undefined;
    // Create-lane already remodeled title+body in the parent create stage.
    if (draftKind === "create" && top.draftText?.trim()) {
      let createImages: Awaited<ReturnType<typeof loadDraftOpImages>> = [];
      let createLoadThrew = false;
      try {
        createImages = await loadDraftOpImages(top);
      } catch {
        createLoadThrew = true;
      }
      draftMedia = buildDraftMediaEvidence({
        draft: top,
        imageCount: createImages.length,
        loadThrew: createLoadThrew,
      });
      if (draftMedia.opMediaKind !== "none" && createImages.length === 0) {
        draftMedia = {
          ...draftMedia,
          imageFailReason: draftMedia.imageFailReason ?? "skipped_gate",
        };
        this.recordDraftSkip(ctx, top, draftMedia, {
          reason: "media_unresolved",
          memoryBlock,
          warmup,
          promo,
          cadence,
        });
        throw new Error(
          formatDraftSkipError("media_unresolved", top.subreddit, top.id)
        );
      }
      drafted = {
        ...top,
        intensity: 0,
        status: "pending_approval",
        draftProvider: top.draftProvider ?? "stub",
        draftModel: top.draftModel ?? "stub",
      };
      provider = drafted.draftProvider ?? "stub";
      console.log("[draft] create lane — keeping remodeled body (skip reply LLM)");
    } else if (engine?.type === "llm") {
      const result = await engine.execute({
        type: "draft_reply",
        params: {
          draft: top,
          overrides: draftOverrides,
        },
      });
      if (!result.success) {
        throw new Error(result.error ?? "llm draft_reply failed");
      }
      const mediaData = result.data?.media as DraftMediaEvidence | undefined;
      if (mediaData && typeof mediaData.opMediaKind === "string") {
        draftMedia = mediaData;
      }
      if (result.data?.skipped === true) {
        const skipReason: DraftSkipReason =
          result.data.reason === "llm_failed"
            ? "llm_failed"
            : "media_unresolved";
        const llmError =
          typeof result.data.llmError === "string"
            ? result.data.llmError
            : undefined;
        const skipProvider =
          result.data.provider === "anthropic" ||
          result.data.provider === "gemini" ||
          result.data.provider === "stub"
            ? result.data.provider
            : undefined;
        this.recordDraftSkip(
          ctx,
          top,
          draftMedia ??
            buildDraftMediaEvidence({
              draft: top,
              imageCount: 0,
              imageFailReason:
                skipReason === "llm_failed" ? "llm_failed" : "skipped_gate",
            }),
          {
            reason: skipReason,
            llmError,
            provider: skipProvider,
            memoryBlock,
            warmup,
            promo,
            cadence,
          }
        );
        throw new Error(
          formatDraftSkipError(skipReason, top.subreddit, top.id, llmError)
        );
      }
      if (!result.data?.draft) {
        throw new Error(result.error ?? "llm draft_reply failed");
      }
      drafted = result.data.draft as CommunityDraft;
      const engineProvider = result.data.provider;
      if (
        engineProvider === "gemini" ||
        engineProvider === "anthropic" ||
        engineProvider === "stub"
      ) {
        provider = engineProvider;
      }
    } else {
      const outcome = await draftReply(top, draftOverrides);
      if (isDraftSkipped(outcome)) {
        this.recordDraftSkip(ctx, top, outcome.media, {
          reason: outcome.reason,
          llmError: outcome.llmError,
          provider: outcome.provider,
          memoryBlock,
          warmup,
          promo,
          cadence,
        });
        throw new Error(
          formatDraftSkipError(
            outcome.reason,
            top.subreddit,
            top.id,
            outcome.llmError
          )
        );
      }
      drafted = outcome.draft;
      provider = outcome.provider;
      draftMedia = outcome.media;
    }
    // Prefer fields stamped on the draft payload (source of truth for HITL/store).
    if (drafted.draftProvider) {
      provider = drafted.draftProvider;
    }

    await this.options.store.put(
      createActionRecord({
        id: drafted.id,
        appId: APP_ID,
        status: "pending_approval",
        payload: drafted,
      })
    );

    ctx.currentDraft = drafted;
    ctx.feedbackContext = draftToFeedbackContext(drafted, {
      warmup,
      promo,
      cadence,
      playbook,
      plugsThisWeek,
      plugsWeekBlocked,
      postMode: getCommunityConfig().postMode,
    });
    const preview = draftPreview(drafted.draftText);
    const draftModel = drafted.draftModel;
    const draftedKind = engageKindOf(drafted);
    const laneScore = draftScoreSummary(drafted);
    if (!draftMedia) {
      draftMedia = buildDraftMediaEvidence({
        draft: drafted,
        imageCount: 0,
        loadSkipped: true,
      });
    }
    const draftEvidence: DraftEvidence = {
      id: drafted.id,
      subreddit: drafted.subreddit,
      kind: draftedKind,
      scoreTotal: laneScore.total,
      intensity: drafted.intensity,
      memoryUsed: Boolean(memoryBlock),
      memoryChars: memoryBlock?.length ?? 0,
      provider,
      ...(draftModel ? { model: draftModel } : {}),
      draftChars: drafted.draftText.length,
      warmupActive: warmup.active,
      ...(warmup.active && warmup.reasons.length
        ? { warmupReasons: warmup.reasons }
        : {}),
      promoBlocked: promo.blockPromo,
      promoWarned: promo.warnPromo,
      promoRatio: promo.currentRatio,
      cadenceHelpRemaining: cadence.helpRemaining,
      cadencePromoRemaining: cadence.promoRemaining,
      opMediaKind: draftMedia.opMediaKind,
      imageAttached: draftMedia.imageAttached,
      imageCount: draftMedia.imageCount,
      ...(draftMedia.imageFailReason
        ? { imageFailReason: draftMedia.imageFailReason }
        : {}),
      ...(preview ? { preview } : {}),
    };
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      draft: draftEvidence,
    };
    console.log(
      `[draft] pending_approval id=${drafted.id} kind=${draftedKind} intensity=${drafted.intensity} provider=${provider}` +
        (draftModel ? ` model=${draftModel}` : "") +
        ` chars=${drafted.draftText.length}` +
        ` media=${draftMedia.opMediaKind}` +
        ` attached=${draftMedia.imageAttached ? draftMedia.imageCount : 0}` +
        (draftMedia.imageFailReason
          ? ` imageFail=${draftMedia.imageFailReason}`
          : "") +
        (forceIntensity0 ? " helpOnly=1" : "") +
        (promo.warnPromo ? " promoWarn=1" : "")
    );
  }

  /** Fallback for a single-runtime run (no job queue): take the top opportunity. */
  private pickFromQueue(ctx: AgentContext): CommunityDraft {
    const opportunities = (ctx.opportunities as CommunityDraft[] | undefined) ?? [];
    const top = opportunities.find((d) => isDraftActionable(d));
    if (!top) {
      throw new Error("No actionable opportunity to draft — scout returned none");
    }
    return top;
  }

  private async runExecute(ctx: AgentContext): Promise<void> {
    const draft = ctx.currentDraft as CommunityDraft | undefined;
    if (!draft) {
      throw new Error("No currentDraft for execute");
    }

    // Spec path: fail closed unless acceptance evidence is complete.
    // Legacy runs without ctx.spec are unchanged.
    const evidencePack = assertEngagePreExecuteEvidence(ctx);
    if (evidencePack) {
      console.log(
        `[evidence] pre_execute complete spec=${evidencePack.specId} items=${evidencePack.items.length}`
      );
    }

    const runtimeCfg = getCommunityConfig();

    // Create lane is notify-only in v1 (no automated top-level submit).
    if (runtimeCfg.postMode === "manual" || engageKindOf(draft) === "create") {
      await this.runManualPostNotify(ctx, draft);
      return;
    }

    const warmup =
      (ctx.warmupStatus as WarmupStatus | undefined) ??
      (await resolveWarmupStatus(runtimeCfg));
    const promo =
      (ctx.promoRatioStatus as PromoRatioStatus | undefined) ??
      (await resolvePromoRatioStatus(runtimeCfg, {
        proposedIntensity: draft.intensity,
      }));
    const cadence =
      (ctx.cadenceStatus as CadenceStatus | undefined) ??
      (await resolveCadenceStatus(runtimeCfg));
    const specBindings = bindingsFromSpec(ctx.spec as Spec | undefined);
    if (specBindings?.allowPromo === false && draft.intensity > 0) {
      throw new Error(
        `Spec no_promo — refusing execute at intensity=${draft.intensity}`
      );
    }
    const result = await executeApproved(draft, {
      dryRun: specBindings?.dryRun,
      warmupActive: warmup.active,
      promoBlocked: promo.blockPromo || specBindings?.allowPromo === false,
      cadenceBlocked: cadenceBlocksLanePost(cadence, {
        kind: engageKindOf(draft),
        intensity: draft.intensity,
      }),
      computerEngine: this.options.computerEngine,
      computerRun: this.options.computerRun,
    });
    ctx.executeResult = result;
    let visibility: VisibilityCheckResult | undefined;
    const executeEvidence: ExecuteEvidence = {
      ok: result.ok,
      dryRun: result.dryRun,
      jobId: result.jobId,
      transport: result.transport,
      postedUrl: result.postedUrl,
      idempotentHit: result.idempotentHit,
      error: result.error,
    };
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      execute: executeEvidence,
    };

    if (result.ok) {
      draft.status = "posted";
      try {
        await this.options.store.updateStatus(draft.id, "posted", {
          payload: { status: "posted" },
        });
      } catch (err) {
        console.warn("[execute] store status update:", err);
      }
      ctx.currentDraft = draft;

      if (!result.dryRun && !result.idempotentHit && result.postedUrl) {
        const dataDir = runtimeCfg.reddit.dataDir;
        await recordPostCommitted(dataDir, {
          intensity: draft.intensity,
          jobId: result.jobId,
          subreddit: draft.subreddit,
          kind: engageKindOf(draft),
          windowDays: runtimeCfg.promo.windowDays,
        });
        // Logged-out permalink check — catch removal/shadowban before post-watch.
        try {
          visibility = await checkCommentVisibility(result.postedUrl, {
            cfg: runtimeCfg,
            jobId: result.jobId,
          });
          ctx.visibilityResult = visibility;
          console.log(formatVisibilityLog(visibility));
          executeEvidence.visibilityOk = visibility.visibilityOk;
          executeEvidence.visibilityStatus = visibility.status;
          if (visibility.error) {
            executeEvidence.visibilityError = visibility.error;
          }
          ctx.stageResults = {
            ...(ctx.stageResults ?? {}),
            execute: executeEvidence,
            visibility: {
              status: visibility.status,
              visibilityOk: visibility.visibilityOk,
              permalink: visibility.permalink,
              author: visibility.author,
              authorMismatch: visibility.authorMismatch,
              error: visibility.error,
            },
          };
          if (!visibility.visibilityOk && visibility.status !== "skipped") {
            console.warn(
              `[visibility] comment not publicly visible after post (${visibility.status}) — check for removal or shadowban`
            );
            try {
              await writeOutcomeTag(this.options.memory, "removed", {
                draftId: draft.id,
                jobId: result.jobId,
                subreddit: draft.subreddit,
                threadUrl: draft.threadUrl,
                threadTitle: draft.threadTitle,
                intensity: draft.intensity,
                kind: engageKindOf(draft),
                note: `visibility=${visibility.status}`,
              });
            } catch (tagErr) {
              console.warn("[visibility] outcome tag write failed:", tagErr);
            }
          }
        } catch (err) {
          console.warn("[visibility] check failed:", err);
        }
        // Enroll: first look ~1h, sustained until maxAge (post_watch schedule).
        if (runtimeCfg.postWatch.enabled) {
          try {
            const watch = await enrollPostWatch(dataDir, {
              postedUrl: result.postedUrl,
              subreddit: draft.subreddit,
              threadUrl: draft.threadUrl,
              threadTitle: draft.threadTitle,
              draftId: draft.id,
              jobId: result.jobId,
              kind: engageKindOf(draft),
              firstCheckAfterHours: runtimeCfg.postWatch.firstCheckAfterHours,
              maxAgeHours: runtimeCfg.postWatch.maxAgeHours,
            });
            console.log(
              `[post-watch] enrolled ${watch.id} firstLook=${watch.checkAfter} expires=${watch.expiresAt}`
            );
          } catch (err) {
            console.warn("[post-watch] failed to enroll:", err);
          }
        }
      }
    } else {
      const executeError = result.error ?? "execute failed";
      console.error(`[execute] failed jobId=${result.jobId}: ${executeError}`);
      await this.options.store.updateStatus(draft.id, "failed", {
        payload: {
          status: "failed",
          executeError,
          executeJobId: result.jobId,
          executeDryRun: result.dryRun,
        },
      });
      throw new Error(executeError);
    }
  }

  /**
   * COMMUNITY_POST_MODE=manual: skip browser/oauth write; notify human to post.
   * Does not advance warmup / promo / cadence ledgers (no live post).
   * Idempotent: skips Telegram re-notify if this draft was already notified.
   */
  private async runManualPostNotify(
    ctx: AgentContext,
    draft: CommunityDraft
  ): Promise<void> {
    const jobId = executeJobId(draft);
    const preview = draftPreview(draft.draftText);
    const text = formatManualPostNotify(draft);

    let alreadyNotified = false;
    try {
      const prior = await this.options.store.get<{
        manualNotifiedAt?: string;
        executeTransport?: string;
      }>(draft.id);
      const payload = prior?.payload;
      alreadyNotified = Boolean(
        payload?.manualNotifiedAt || payload?.executeTransport === "manual"
      );
    } catch {
      /* ignore — still notify */
    }

    console.log(
      `[execute] manual mode — skip write jobId=${jobId} r/${draft.subreddit}` +
        (alreadyNotified ? " (notify idempotent skip)" : "")
    );

    // Telegram already sent the copy-paste card at await_approval (no buttons).
    // CLI / other adapters still get an explicit notify.
    const skipAdapterNotify = this.options.adapter?.name === "telegram";
    if (!alreadyNotified && !skipAdapterNotify) {
      try {
        await this.options.adapter?.notify?.(text);
      } catch (err) {
        console.warn("[execute] manual notify failed:", err);
      }
    }

    const result: ExecuteResult = {
      ok: true,
      dryRun: true,
      jobId,
      transport: "manual",
      log: text,
    };
    ctx.executeResult = result;
    const executeEvidence: ExecuteEvidence = {
      ok: true,
      dryRun: true,
      jobId,
      transport: "manual",
    };
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      execute: executeEvidence,
    };

    // Keep approved/edited — do not mark posted (human has not posted yet).
    try {
      await this.options.store.updateStatus(draft.id, draft.status, {
        payload: {
          status: draft.status,
          postMode: "manual",
          executeJobId: jobId,
          executeTransport: "manual",
          ...(alreadyNotified
            ? {}
            : { manualNotifiedAt: new Date().toISOString() }),
          ...(preview ? { preview } : {}),
        },
      });
    } catch (err) {
      console.warn("[execute] manual store update:", err);
    }
  }

  private async runLearn(
    ctx: AgentContext,
    engine?: ExecutionEngine
  ): Promise<void> {
    const draft = ctx.currentDraft as CommunityDraft | undefined;
    const outcome = String(ctx.hitlOutcome ?? draft?.status ?? "unknown");
    console.log(`[learn] outcome=${outcome} draft=${draft?.id ?? "n/a"}`);

    let memory: MemoryWriteEvidence = { attempted: false };
    if (draft && (outcome === "approved" || outcome === "edited")) {
      memory = await this.writeHitlMemory(draft, outcome, engine);
    }

    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      learn: {
        outcome,
        draftId: draft?.id,
        memoryAvailable: this.options.memory.available,
        memory,
      },
    };
  }

  private async writeHitlMemory(
    draft: CommunityDraft,
    outcome: "aborted" | "approved" | "edited",
    engine?: ExecutionEngine
  ): Promise<MemoryWriteEvidence> {
    const domain = communityFactDomain("outcome");
    const eventId = `draft:${draft.id}:${outcome}`;
    const fact =
      outcome === "aborted"
        ? CommunityMemory.aborted("user aborted before post", {
            draftId: draft.id,
            subreddit: draft.subreddit,
            intensity: draft.intensity,
            threadUrl: draft.threadUrl,
            threadTitle: draft.threadTitle,
          })
        : CommunityMemory.approved({
            draftId: draft.id,
            intensity: draft.intensity,
            subreddit: draft.subreddit,
            threadUrl: draft.threadUrl,
            threadTitle: draft.threadTitle,
            note: outcome === "edited" ? "human edited draft before approve" : undefined,
          });

    let ok = false;
    let action: string | undefined;
    if (domain) {
      if (engine?.type === "data") {
        const result = await engine.execute({
          type: "add_event",
          params: {
            eventId,
            facets: [{ content: fact, domain }],
            source: `relay:${APP_ID}`,
          },
        });
        ok = result.success;
        const data = result.data as
          | { action?: string; results?: Array<{ action?: string }> }
          | undefined;
        action = data?.action ?? data?.results?.[0]?.action;
      } else {
        const written = await this.options.memory.addEvent(
          eventId,
          [{ content: fact, domain }],
          { source: `relay:${APP_ID}` }
        );
        ok = written.length > 0;
        action = written[0]?.action;
      }
    }
    console.log(
      `[learn] voltmem event ${ok ? "ok" : "skipped/fail-open"} (${outcome})` +
        ` event=${eventId}` +
        (action ? ` action=${action}` : "")
    );

    try {
      await getAllowlistStore().recordOutcome(draft.subreddit, outcome);
    } catch (err) {
      console.warn("[learn] allowlist outcome update failed:", err);
    }

    const evidence: MemoryWriteEvidence = {
      attempted: true,
      ok,
      domain,
      outcome,
      eventId,
      action,
    };
    const ctx = this.options.getContext();
    const priorHitl = (ctx.stageResults?.hitl as HitlEvidence | undefined) ?? {};
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      hitl: priorHitl,
      learn: {
        ...((ctx.stageResults?.learn as object) ?? {}),
        outcome,
        draftId: draft.id,
        memoryAvailable: this.options.memory.available,
        memory: evidence,
      },
    };
    return evidence;
  }

  private markHitlWaitStart(ctx: AgentContext): void {
    if (ctx.hitlRequestedAt == null) {
      ctx.hitlRequestedAt = Date.now();
    }
  }

  private takeHitlWaitMs(ctx: AgentContext): number | undefined {
    const started = ctx.hitlRequestedAt;
    delete ctx.hitlRequestedAt;
    if (typeof started !== "number") return undefined;
    return Math.max(0, Date.now() - started);
  }

  /**
   * Persist draft evidence for a draft skip and log — no pending_approval write.
   * Caller then throws {@link formatDraftSkipError} so the fanout child fails
   * and {@link runSummaryFromFanout} remaps to outcome `skipped`.
   */
  private recordDraftSkip(
    ctx: AgentContext,
    draft: CommunityDraft,
    media: DraftMediaEvidence,
    meta: {
      reason: DraftSkipReason;
      llmError?: string;
      provider?: DraftProvider;
      memoryBlock?: string;
      warmup: WarmupStatus;
      promo: PromoRatioStatus;
      cadence: CadenceStatus;
    }
  ): void {
    const draftedKind = engageKindOf(draft);
    const laneScore = draftScoreSummary(draft);
    const imageFailReason =
      meta.reason === "llm_failed"
        ? "llm_failed"
        : (media.imageFailReason ?? "skipped_gate");
    const draftEvidence: DraftEvidence = {
      id: draft.id,
      subreddit: draft.subreddit,
      kind: draftedKind,
      scoreTotal: laneScore.total,
      intensity: draft.intensity,
      memoryUsed: Boolean(meta.memoryBlock),
      memoryChars: meta.memoryBlock?.length ?? 0,
      provider:
        meta.reason === "llm_failed"
          ? (meta.provider ?? "stub")
          : "stub",
      draftChars: 0,
      warmupActive: meta.warmup.active,
      ...(meta.warmup.active && meta.warmup.reasons.length
        ? { warmupReasons: meta.warmup.reasons }
        : {}),
      promoBlocked: meta.promo.blockPromo,
      promoWarned: meta.promo.warnPromo,
      promoRatio: meta.promo.currentRatio,
      cadenceHelpRemaining: meta.cadence.helpRemaining,
      cadencePromoRemaining: meta.cadence.promoRemaining,
      opMediaKind: media.opMediaKind,
      imageAttached: Boolean(media.imageAttached),
      imageCount: media.imageCount ?? 0,
      imageFailReason,
      ...(meta.llmError?.trim()
        ? { preview: meta.llmError.trim().slice(0, 140) }
        : {}),
    };
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      draft: draftEvidence,
    };
    console.log(
      `[draft] skip ${meta.reason} r/${draft.subreddit} id=${draft.id}` +
        ` kind=${draftedKind} media=${media.opMediaKind}` +
        ` attached=${media.imageAttached ? media.imageCount : 0}` +
        (imageFailReason ? ` imageFail=${imageFailReason}` : "") +
        (meta.llmError ? ` err=${meta.llmError}` : "")
    );
  }

  private recordJobHitl(ctx: AgentContext, outcome: string): void {
    const draft = ctx.currentDraft as CommunityDraft | undefined;
    const hitl: HitlEvidence = {
      outcome,
      waitMs: this.takeHitlWaitMs(ctx),
      intensity2Confirmed:
        draft?.intensity === 2 &&
        (outcome === "approved" || outcome === "edited")
          ? true
          : undefined,
    };
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      hitl,
    };
  }

  private patchDiscoverEvidence(
    ctx: AgentContext,
    patch: Partial<DiscoverEvidence>
  ): void {
    const prior = (ctx.stageResults?.discover as DiscoverEvidence | undefined) ?? {
      enabled: true,
      ran: true,
      candidateCount: 0,
      candidateNames: [],
    };
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      discover: { ...prior, ...patch },
    };
  }

  private finishDiscoverHitlWait(feedback: FeedbackResponse): void {
    const ctx = this.options.getContext();
    const waitMs = this.takeHitlWaitMs(ctx);
    if (waitMs === undefined && !isAbortResponse(feedback)) return;
    this.patchDiscoverEvidence(ctx, {
      hitlWaitMs: waitMs,
    });
  }

  private finishScoutHitlWait(): void {
    const ctx = this.options.getContext();
    const waitMs = this.takeHitlWaitMs(ctx);
    if (waitMs === undefined) return;
    ctx.stageResults = {
      ...(ctx.stageResults ?? {}),
      scout: {
        ...((ctx.stageResults?.scout as object) ?? {}),
        interstitialHitlWaitMs: waitMs,
      },
    };
  }
}
