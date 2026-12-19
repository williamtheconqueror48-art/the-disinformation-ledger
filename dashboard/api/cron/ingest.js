// Daily ingestion + intelligence refresh.
// GET /api/cron/ingest (Vercel Cron; CRON_SECRET required, fail closed)
//
// Sources, in order:
// 1. ClaimReview daily snapshot delta (primary; range-streamed, see
//    ../_claimreview.js). Licence CC BY-NC-SA 4.0, provenance per row.
// 2. Google Fact Check Tools API (incremental gap-filler). Missing key is a
//    logged soft skip, not a daily 503 that masks real failures.
// 3. Duke Fact-Check Insights: pending registration/terms; benchmark only.
// 4. PIB Fact Check: state_official, separated; no public feed/API verified,
//    so no automated rows are fabricated.
//
// After ingestion: enrich new rows, attach genealogies, refresh claimant
// entities + evidence metadata, rebuild and save the intelligence payload.
// Compile, never adjudicate. Legal-proceedings tripwires force pending_review.

import { db, dbEnabled } from "../_db.js";
import { ingestClaimReviewDelta } from "../_claimreview.js";
import {
  refreshEnrichment, refreshEntities, refreshEvidenceMetadata,
  buildIntelligencePayload, saveIntelligenceSnapshot, attachGenealogy,
} from "../_analytics.js";
import { canonicalUrl, sourceDomain, sha256 } from "../_intelligence.js";

const GOOGLE_KEY = process.env.GOOGLE_FACTCHECK_API_KEY;
const CRON_SECRET = process.env.CRON_SECRET;
const FIGURES_PER_RUN = parseInt(process.env.INGEST_FIGURES_PER_RUN || "40", 10);
const MAX_AGE_DAYS = parseInt(process.env.INGEST_MAX_AGE_DAYS || "14", 10);
const TIME_BUDGET_MS = parseInt(process.env.INGEST_TIME_BUDGET_MS || "270000", 10);

const LEGAL_KEYWORDS = [
  "sub judice", "on trial", "stands trial", "awaiting trial", "trial begins",
  "charged with", "facing charges", "court case", "ongoing case",
  "active proceedings", "defamation case", "libel case", "lawsuit",
  "sued for", "being prosecuted", "pending appeal", "ongoing trial",
  "criminal proceedings", "remanded",
];

function authorized(req) {
  if (!CRON_SECRET) return false;
  return (req.headers["authorization"] || "") === `Bearer ${CRON_SECRET}`;
}
function hasLegalFlag(text) {
  const t = String(text || "").toLowerCase();
  return LEGAL_KEYWORDS.some((k) => t.includes(k));
}
function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
}

async function logRun(sql, entry) {
  try {
    await sql.query(
      `INSERT INTO ingestion_log (
         queries_run, reviews_found, inserted, skipped_dupe,
         rejected_unverified, flagged_legal, errors, source, snapshot_tag,
         status, fetched, updated, skipped_scope, finished_at, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now(),$14::jsonb)`,
      [entry.queries_run || 0, entry.reviews_found || 0, entry.inserted || 0,
       entry.skipped_dupe || 0, entry.rejected_unverified || 0,
       entry.flagged_legal || 0, entry.errors || null, entry.source,
       entry.snapshot_tag || null, entry.status, entry.fetched || 0,
       entry.updated || 0, entry.skipped_scope || 0,
       JSON.stringify(entry.details || {})],
    );
  } catch { /* logging must never mask the ingestion result */ }
}

async function setSource(sql, source, status, details = {}) {
  try {
    await sql.query(
      `UPDATE ingestion_sources SET status=$2, last_attempt_at=now(),
              details=details || $3::jsonb, updated_at=now()
       WHERE source=$1`,
      [source, status, JSON.stringify(details)],
    );
  } catch {}
}

async function googleFactCheck(query) {
  const url = `https://factchecktools.googleapis.com/v1alpha1/claims:search?query=${encodeURIComponent(query)}&languageCode=en&pageSize=10&maxAgeDays=${MAX_AGE_DAYS}&key=${GOOGLE_KEY}`;
  const r = await fetch(url);
  if (!r.ok) {
    const err = new Error(`google ${r.status}`);
    err.status = r.status;
    throw err;
  }
  const j = await r.json();
  return j.claims || [];
}

async function ingestGoogle(sql, deadline) {
  const log = {
    source: "google-factcheck", status: "active", queries_run: 0,
    reviews_found: 0, inserted: 0, skipped_dupe: 0,
    rejected_unverified: 0, flagged_legal: 0, inserted_ids: [], errors: [],
  };
  if (!GOOGLE_KEY) {
    log.status = "pending_api_key";
    await setSource(sql, "google-factcheck", "pending_api_key", {
      behaviour: "soft_skip_no_rows_fabricated",
    });
    return log;
  }
  const normName = (s) => String(s || "").toLowerCase()
    .replace(/\.(com|org|net|info|io|co\.uk|es|fr|de|in|eu)$/g, "")
    .replace(/[^a-z0-9]/g, "");
  const allow = new Set(
    (await sql.query(`SELECT name, COALESCE(site,'') AS site FROM fact_checkers WHERE is_ifcn_verified=true`))
      .flatMap((r) => [normName(r.name), normName(r.site)].filter(Boolean)),
  );
  const figures = await sql.query(
    `SELECT id, name, aliases FROM figures WHERE active=true
     ORDER BY last_swept NULLS FIRST, id LIMIT $1`,
    [FIGURES_PER_RUN],
  );
  for (const fig of figures) {
    if (Date.now() > deadline) { log.status = "time_budget_partial"; break; }
    const queries = [fig.name, ...((fig.aliases) || [])].filter(Boolean).slice(0, 2);
    for (const q of queries) {
      log.queries_run++;
      let reviews;
      try {
        reviews = await googleFactCheck(q);
      } catch (e) {
        log.errors.push(`${q}: google ${e.status || "error"}`);
        if (e.status === 429) { log.status = "rate_limited_stop"; break; }
        if (e.status === 400 || e.status === 403) { log.status = "config_error"; break; }
        continue;
      }
      for (const claim of reviews) {
        for (const rv of claim.claimReview || []) {
          log.reviews_found++;
          const srcUrl = rv.url || "";
          const canonical = canonicalUrl(srcUrl);
          if (!canonical) continue;
          const dup = await sql.query(
            `SELECT 1 FROM claims WHERE canonical_source_url=$1 OR source_url=$2 LIMIT 1`,
            [canonical, srcUrl],
          );
          if (dup.length) { log.skipped_dupe++; continue; }
          const publisher = rv.publisher?.name || "";
          const site = rv.publisher?.site || "";
          const isVerified = allow.has(normName(publisher)) || (site && allow.has(normName(site)));
          const legal = hasLegalFlag(claim.text) || hasLegalFlag(rv.title);
          if (legal) log.flagged_legal++;
          if (!isVerified) log.rejected_unverified++;
          const reviewDate = rv.reviewDate ? rv.reviewDate.slice(0, 10) : null;
          const inserted = await sql.query(
            `INSERT INTO claims (
               claim_id, date_claimed, actor, country, actor_category,
               claim_verbatim, topic_tag, platform, post_url, verdict,
               verdict_source, source_url, canonical_source_url, source_domain,
               country_basis, source_type, source_date, claim_status, publisher,
               review_rating, is_ifcn_verified, ingest_method, raw_record_hash,
               provenance, first_seen_at, last_seen_at)
             VALUES ($1,$2,$3,NULL,'Tracked figure',$4,NULL,'web',$5,$6,$7,$8,
                     $9,$10,'not_supplied_by_google_search','independent_fact_checker',
                     $11,$12,$13,$14,$15,'auto-google-factcheck',$16,$17::jsonb,now(),now())
             RETURNING id`,
            [`AUTO::${sha256(canonical).slice(0, 24)}`, reviewDate, fig.name,
             claim.text || "", claim.claimant || null,
             legal ? null : (rv.textualRating || null), publisher, srcUrl,
             canonical, sourceDomain(srcUrl), reviewDate,
             legal ? "pending_review" : "auto", publisher,
             rv.textualRating || null, isVerified,
             sha256(JSON.stringify({ claim, rv })),
             JSON.stringify({
               source: "google-factcheck", query: q, retrieved_at: new Date().toISOString(),
               claimant_basis: "tracked_figure_search_query_not_claimant_field",
               legal_guardrail: legal,
             })],
          );
          if (inserted.length) {
            log.inserted++;
            log.inserted_ids.push(Number(inserted[0].id));
          }
        }
      }
      if (/rate_limited|config_error/.test(log.status)) break;
    }
    await sql.query(`UPDATE figures SET last_swept=now() WHERE id=$1`, [fig.id]);
    if (/rate_limited|config_error/.test(log.status)) break;
  }
  await setSource(sql, "google-factcheck", log.status, {
    queries_run: log.queries_run, inserted: log.inserted,
  });
  if (log.status === "active") {
    await sql.query(
      `UPDATE ingestion_sources SET last_success_at=now() WHERE source='google-factcheck'`,
    );
  }
  return log;
}

export default async function (req, res) {
  if (!authorized(req)) return res.status(401).json({ error: "unauthorized" });
  if (!dbEnabled()) return res.status(503).json({ error: "no_database" });
  const sql = db();
  const started = Date.now();
  const deadline = started + TIME_BUDGET_MS;
  const result = { ok: true, sources: {}, intelligence: {} };

  try {
    // Overlap window catches late indexing and publisher corrections. Dedupe
    // is by canonical review URL, so overlap never double-counts.
    const since = isoDaysAgo(parseInt(process.env.CLAIMREVIEW_OVERLAP_DAYS || "21", 10));
    try {
      const cr = await ingestClaimReviewDelta(sql, {
        since, deadline: Math.min(deadline, started + 210000),
      });
      result.sources.claimreview = { ...cr, inserted_ids: undefined };
      result._inserted_ids = [...(cr.inserted_ids || [])];
      await logRun(sql, {
        source: "claimreview-data", snapshot_tag: cr.snapshot_tag,
        status: cr.unchanged_snapshot ? "unchanged_snapshot" : "active",
        fetched: cr.scanned, reviews_found: cr.in_scope, inserted: cr.inserted,
        skipped_dupe: cr.skipped_dupe, skipped_scope: cr.skipped_scope,
        flagged_legal: cr.flagged_legal,
        details: { since, unchanged_snapshot: cr.unchanged_snapshot },
      });
    } catch (e) {
      result.sources.claimreview = { status: "error", error: String(e.message || e).slice(0, 200) };
      await setSource(sql, "claimreview-data", "error", { error: result.sources.claimreview.error });
      await logRun(sql, {
        source: "claimreview-data", status: "error",
        errors: result.sources.claimreview.error,
      });
    }

    try {
      const google = await ingestGoogle(sql, Math.min(deadline, Date.now() + 45000));
      result.sources.google = { ...google, inserted_ids: undefined, errors: google.errors.slice(0, 10) };
      result._inserted_ids = [...(result._inserted_ids || []), ...(google.inserted_ids || [])];
      await logRun(sql, {
        source: "google-factcheck", status: google.status,
        queries_run: google.queries_run, reviews_found: google.reviews_found,
        inserted: google.inserted, skipped_dupe: google.skipped_dupe,
        rejected_unverified: google.rejected_unverified,
        flagged_legal: google.flagged_legal,
        errors: google.errors.slice(0, 10).join(" | ") || null,
      });
    } catch (e) {
      result.sources.google = { status: "error", error: String(e.message || e).slice(0, 200) };
    }

    result.sources.duke = { status: "pending_registration", inserted: 0 };
    result.sources.pib = {
      status: "state_source_no_public_feed_verified", inserted: 0,
      source_type: "state_official", separated: true,
    };
    await setSource(sql, "duke-fact-check-insights", "pending_registration", {
      behaviour: "benchmark_only_no_automated_ingest",
    });
    await setSource(sql, "pib-fact-check", "state_source_no_public_feed_verified", {
      behaviour: "manual_public_post_intake_only_separated",
    });

    const enrichment = await refreshEnrichment(sql, { limit: 4000 });
    const genealogy = await attachGenealogy(sql, result._inserted_ids || []);
    const entities = await refreshEntities(sql);
    const evidence = await refreshEvidenceMetadata(sql, { limit: 4000 });
    const payload = await buildIntelligencePayload(sql);
    const [clusterCounts] = await sql.query(
      `SELECT count(*)::int AS clusters,
              COALESCE(sum(claim_count),0)::int AS members,
              count(*) FILTER (WHERE disagreement)::int AS disagreement,
              count(*) FILTER (WHERE max_gap_days>=180)::int AS resurgent
       FROM genealogy_clusters`,
    );
    payload.summary.genealogy_clusters = clusterCounts?.clusters || 0;
    payload.summary.genealogy_members = clusterCounts?.members || 0;
    payload.summary.singleton_claims = Math.max(0, payload.summary.total_claims - (clusterCounts?.members || 0));
    payload.summary.disagreement_clusters = clusterCounts?.disagreement || 0;
    payload.summary.resurgent_clusters = clusterCounts?.resurgent || 0;
    const saved = await saveIntelligenceSnapshot(sql, payload);
    result.intelligence = {
      enrichment, genealogy, entities, evidence_metadata: evidence,
      snapshot_id: saved?.id, corpus_total: payload.summary.total_claims,
      latest_check: payload.summary.latest_check,
    };
    delete result._inserted_ids;
    result.elapsed_ms = Date.now() - started;
    return res.status(200).json(result);
  } catch (e) {
    return res.status(500).json({
      ok: false, error: "ingest_failed",
      detail: String(e.message || e).slice(0, 200),
      sources: result.sources, elapsed_ms: Date.now() - started,
    });
  }
}
