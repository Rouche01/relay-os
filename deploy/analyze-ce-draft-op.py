#!/usr/bin/env python3
"""Cheap draft↔OP quality funnel over a ThinkPad CE export / analysis folder.

Layer 1 (default): deterministic heuristics on all action-store rows with draft+OP.
Layer 2: write a stratified sample manifest for optional LLM judge (no API calls here).

Usage:
  ./deploy/analyze-ce-draft-op.py
  ./deploy/analyze-ce-draft-op.py --export .data/thinkpad-ce-export/latest
  ./deploy/analyze-ce-draft-op.py --analysis .data/thinkpad-ce-export/analyses/2026-12-01-baseline
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Mirrors apps/community-engager/src/eval/draft-score.ts
# (SHARED_AI_TELL_PHRASES, PERSONA_COACH_TELL_PHRASES, POLICY_LEAK_PHRASES,
#  GENERIC_FILLER_PHRASES, META_TITLE_OPENER_RE, DRAFT_GROUNDING_STOPWORDS,
#  scoreLiveDraft). Keep phrase lists in sync.
SHARED_AI_TELL_PHRASES = [
    "from the pic, yeah",
    "from the pics, yeah",
    "you'd want",
    "check out",
    "happy to help",
    "feel free to",
    "great question",
    "as an ai",
    "game changer",
    "i'd love to",
    "hey -",
    "hey —",
    "simple approach",
]

PERSONA_COACH_TELL_PHRASES = [
    "here's a simple framework",
    "three-step",
    "3-step",
    "step 1:",
    "as a stylist",
    "elevate the look",
    "build your wardrobe",
    "when i wore",
    "in my experience as",
]

POLICY_LEAK = [
    "based on past feedback",
    "keeping this help-first",
    "help-first",
    "pick one priority",
    "once that's clear, the next piece is easier",
    "intensity 0",
    "intensity: 0",
    "warmup",
]

GENERIC_FILLER = [
    "i can't see the photo",
    "i can't see the photos",
    "can't see the photos",
    "without knowing",
    "hard to say without",
]

META_TITLE_OPENER_RE = re.compile(
    r'(?:^|[\n.!?]\s*)(?:On|For)\s+[“"\'][^”"\'\n]{0,160}[”"\']',
    re.I,
)

STOP = {
    "about", "after", "again", "being", "could", "doing", "every", "from",
    "have", "here", "into", "just", "like", "look", "more", "most", "much",
    "need", "only", "other", "over", "same", "should", "some", "such", "than",
    "that", "their", "them", "then", "there", "these", "they", "this", "those",
    "through", "under", "very", "want", "what", "when", "where", "which",
    "while", "with", "would", "your", "youre", "really", "also", "been",
    "were", "will", "dont", "does", "didnt", "https", "http", "www", "reddit",
    "comment", "comments", "post", "thread",
}

PRODUCT_RE = re.compile(r"gostylens|go stylens", re.I)
EM_DASH_RE = re.compile(r"[—–]")
WORD_RE = re.compile(r"[a-z0-9']{4,}", re.I)


def phrase_hits(text: str, phrases: list[str]) -> list[str]:
    lower = text.lower()
    return [p for p in phrases if p.lower() in lower]


def significant_tokens(text: str, limit: int = 24) -> list[str]:
    counts: Counter[str] = Counter()
    for w in WORD_RE.findall(text.lower()):
        if w in STOP or w.isdigit():
            continue
        counts[w] += 1
    # Prefer rarer-ish content words by length then frequency
    ranked = sorted(counts.keys(), key=lambda w: (-len(w), -counts[w], w))
    return ranked[:limit]


def approx_sentences(text: str) -> int:
    return len([s for s in re.split(r"[.!?]+", text) if s.strip()])


def infer_kind(payload: dict) -> str:
    # Prefer explicit; else heuristic from intensity/rationale
    kind = payload.get("kind")
    if isinstance(kind, str) and kind:
        return kind
    rationale = (payload.get("rationale") or "").lower()
    if "presence" in rationale:
        return "presence"
    if "megathread" in rationale and "help" in rationale:
        return "help"
    return "help"


def score_pair(action: dict) -> dict:
    payload = action.get("payload") or {}
    draft = payload.get("draftText") or ""
    op = payload.get("opText") or ""
    title = payload.get("threadTitle") or ""
    kind = infer_kind(payload)
    intensity = payload.get("intensity")
    if intensity is None:
        intensity = 0

    findings: list[dict] = []

    if EM_DASH_RE.search(draft):
        findings.append({"id": "em_dash", "severity": "fail", "message": "em/en dash"})

    ai = phrase_hits(draft, SHARED_AI_TELL_PHRASES)
    if ai:
        findings.append(
            {"id": "ai_tell", "severity": "fail", "message": ", ".join(ai)}
        )

    coach = phrase_hits(draft, PERSONA_COACH_TELL_PHRASES)
    if coach:
        findings.append(
            {"id": "coach_tell", "severity": "fail", "message": ", ".join(coach)}
        )

    if META_TITLE_OPENER_RE.search(draft):
        findings.append(
            {
                "id": "meta_title_opener",
                "severity": "fail",
                "message": 'draft opens with On/For "title" citation',
            }
        )

    leaks = phrase_hits(draft, POLICY_LEAK)
    if leaks:
        findings.append(
            {
                "id": "policy_leak",
                "severity": "fail",
                "message": ", ".join(leaks),
            }
        )

    filler = phrase_hits(draft, GENERIC_FILLER)
    if filler:
        findings.append(
            {
                "id": "generic_filler",
                "severity": "warn",
                "message": ", ".join(filler),
            }
        )

    if re.search(r"can'?t see the photo", draft, re.I):
        findings.append(
            {
                "id": "cant_see_photos",
                "severity": "warn",
                "message": "draft admits missing image context",
            }
        )

    # OP quality / noise (browser scrape garbage)
    if "SML.load" in op or op.count("\n") > 80 and len(op) > 4000:
        findings.append(
            {
                "id": "op_noise",
                "severity": "warn",
                "message": "OP text looks like page chrome / script noise",
            }
        )

    tokens = significant_tokens(f"{title}\n{op}")
    grounded = [t for t in tokens if t in draft.lower()]
    overlap = (len(grounded) / len(tokens)) if tokens else 0.0
    if tokens and len(grounded) == 0:
        findings.append(
            {
                "id": "no_grounding",
                "severity": "fail",
                "message": f"no overlap with OP tokens ({', '.join(tokens[:8])})",
            }
        )
    elif tokens and overlap < 0.08 and len(draft) > 80:
        findings.append(
            {
                "id": "weak_grounding",
                "severity": "warn",
                "message": f"overlap={overlap:.2f} hits={grounded[:6]}",
            }
        )

    sentences = approx_sentences(draft)
    if kind == "presence":
        lo, hi = 1, 3
    else:
        lo, hi = 2, 5
    if sentences < lo or sentences > hi:
        findings.append(
            {
                "id": "length",
                "severity": "warn",
                "message": f"sentences={sentences} soft band {lo}-{hi}",
            }
        )

    if intensity == 0 and PRODUCT_RE.search(draft):
        findings.append(
            {
                "id": "product_help_only",
                "severity": "fail",
                "message": "product mention at intensity 0",
            }
        )

    if kind == "presence" and len(draft) < 40:
        findings.append(
            {
                "id": "presence_thin",
                "severity": "warn",
                "message": f"presence draftChars={len(draft)}",
            }
        )

    fails = sum(1 for f in findings if f["severity"] == "fail")
    warns = sum(1 for f in findings if f["severity"] == "warn")
    # Higher is better (0-100 rough)
    score = max(0, 100 - 25 * fails - 8 * warns - int(max(0, 0.15 - overlap) * 100))

    draft_hash = hashlib.sha256(draft.encode()).hexdigest()[:12]
    return {
        "actionId": action.get("id"),
        "status": action.get("status"),
        "subreddit": payload.get("subreddit"),
        "kind": kind,
        "intensity": intensity,
        "threadTitle": title,
        "draftChars": len(draft),
        "opChars": len(op),
        "sentences": sentences,
        "overlap": round(overlap, 3),
        "groundingHits": grounded[:12],
        "groundingTokensSample": tokens[:12],
        "heuristicScore": score,
        "ok": fails == 0,
        "failCount": fails,
        "warnCount": warns,
        "findings": findings,
        "draftHash": draft_hash,
        "updatedAt": action.get("updatedAt") or action.get("createdAt"),
        "draftPreview": draft[:180].replace("\n", " "),
        "opPreview": (title + " — " + op[:140]).replace("\n", " "),
    }


def stratified_sample(rows: list[dict], n: int = 30, seed: int = 42) -> list[dict]:
    """Prefer recent approved/posted; balance sub + kind + ok/fail."""
    rng = random.Random(seed)
    buckets: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        key = f"{r.get('status')}|{r.get('subreddit')}|{r.get('kind')}|{'fail' if not r['ok'] else 'ok'}"
        buckets[key].append(r)

    for key in buckets:
        buckets[key].sort(key=lambda x: x.get("updatedAt") or "", reverse=True)

    picked: list[dict] = []
    seen: set[str] = set()
    keys = sorted(buckets.keys())

    def add_row(row: dict, reason: str, bucket_key: str) -> bool:
        aid = row["actionId"]
        if aid in seen:
            return False
        seen.add(aid)
        picked.append(
            {
                "actionId": aid,
                "bucket": bucket_key,
                "status": row["status"],
                "subreddit": row["subreddit"],
                "kind": row["kind"],
                "heuristicScore": row["heuristicScore"],
                "ok": row["ok"],
                "failCount": row["failCount"],
                "updatedAt": row.get("updatedAt"),
                "reason": reason,
            }
        )
        return True

    # Round-robin across status×sub×kind×ok/fail buckets (newest first).
    while len(picked) < n and keys:
        progress = False
        for key in list(keys):
            bucket = buckets[key]
            while bucket:
                row = bucket.pop(0)
                if add_row(row, "stratified", key):
                    progress = True
                    break
            if len(picked) >= n:
                break
        if not progress:
            break

    if len(picked) < n:
        rest = [r for r in rows if r["actionId"] not in seen]
        rng.shuffle(rest)
        for r in rest:
            if len(picked) >= n:
                break
            add_row(r, "fill", "fill")

    return picked[:n]


def load_actions(actions_path: Path) -> list[dict]:
    raw = json.loads(actions_path.read_text())
    recs = raw.get("records", raw)
    if isinstance(recs, dict):
        return list(recs.values())
    return list(recs)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--export",
        type=Path,
        default=ROOT / ".data/thinkpad-ce-export/latest",
        help="Snapshot root (contains data/action-store)",
    )
    ap.add_argument(
        "--analysis",
        type=Path,
        default=ROOT
        / ".data/thinkpad-ce-export/analyses/2026-12-01-baseline",
        help="Analysis folder to write derived/",
    )
    ap.add_argument("--sample-size", type=int, default=30)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()

    export = args.export.resolve()
    if export.is_symlink() or (export / "data").exists():
        actions_path = export / "data/action-store/actions.json"
    else:
        actions_path = export / "actions.json"
    if not actions_path.exists():
        raise SystemExit(f"missing actions: {actions_path}")

    out_dir = args.analysis.resolve() / "derived"
    out_dir.mkdir(parents=True, exist_ok=True)

    actions = load_actions(actions_path)
    pairs = []
    skipped = Counter()
    for a in actions:
        p = a.get("payload") or {}
        if not p.get("draftText"):
            skipped["no_draft"] += 1
            continue
        if not p.get("opText"):
            skipped["no_op"] += 1
            continue
        pairs.append(score_pair(a))

    finding_counts = Counter()
    status_ok = Counter()
    sub_stats: dict[str, Counter] = defaultdict(Counter)
    for r in pairs:
        status_ok[f"{r['status']}:{'ok' if r['ok'] else 'fail'}"] += 1
        sub_stats[r["subreddit"] or "?"]["n"] += 1
        sub_stats[r["subreddit"] or "?"]["fail" if not r["ok"] else "ok"] += 1
        for f in r["findings"]:
            finding_counts[f"{f['severity']}:{f['id']}"] += 1

    sample = stratified_sample(pairs, n=args.sample_size, seed=args.seed)

    scores_path = out_dir / "draft-op-heuristics.jsonl"
    with scores_path.open("w", encoding="utf-8") as fh:
        for r in sorted(pairs, key=lambda x: x.get("updatedAt") or ""):
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")

    # Keep examples: worst fails + high-status recent
    fails = [r for r in pairs if not r["ok"]]
    fails.sort(key=lambda r: (r["failCount"], -r["heuristicScore"]), reverse=True)
    oks = [r for r in pairs if r["ok"]]
    oks.sort(key=lambda r: r.get("updatedAt") or "", reverse=True)

    summary = {
        "schemaVersion": 1,
        "kind": "ce-draft-op-heuristics",
        "computedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "export": str(export),
        "actionsPath": str(actions_path),
        "totals": {
            "actions": len(actions),
            "scoredPairs": len(pairs),
            "skipped": dict(skipped),
            "ok": sum(1 for r in pairs if r["ok"]),
            "fail": sum(1 for r in pairs if not r["ok"]),
            "meanHeuristicScore": round(
                sum(r["heuristicScore"] for r in pairs) / max(len(pairs), 1), 1
            ),
            "meanOverlap": round(
                sum(r["overlap"] for r in pairs) / max(len(pairs), 1), 3
            ),
        },
        "byStatusOk": dict(status_ok),
        "findings": dict(finding_counts.most_common()),
        "bySubreddit": {
            s: dict(c) for s, c in sorted(sub_stats.items(), key=lambda x: -x[1]["n"])
        },
        "judgeSampleSize": len(sample),
        "judgeSamplePath": "draft-op-judge-sample.json",
        "heuristicsPath": "draft-op-heuristics.jsonl",
        "examplesFail": fails[:8],
        "examplesOk": oks[:5],
        "note": (
            "LLM judge not run. Use draft-op-judge-sample.json as an allowlist "
            "(~30 rows) when you opt into judgeDraft."
        ),
    }

    (out_dir / "draft-op-summary.json").write_text(
        json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    (out_dir / "draft-op-judge-sample.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "kind": "ce-draft-op-judge-sample",
                "seed": args.seed,
                "n": len(sample),
                "items": sample,
                "cacheHint": "Judge results should be stored as draft-op-judge-cache.jsonl keyed by actionId+draftHash",
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    print(f"scored {len(pairs)}/{len(actions)} pairs → {scores_path}")
    print(
        f"ok={summary['totals']['ok']} fail={summary['totals']['fail']} "
        f"meanScore={summary['totals']['meanHeuristicScore']} "
        f"meanOverlap={summary['totals']['meanOverlap']}"
    )
    print("top findings:", finding_counts.most_common(8))
    print(f"judge sample n={len(sample)} → {out_dir / 'draft-op-judge-sample.json'}")


if __name__ == "__main__":
    main()
