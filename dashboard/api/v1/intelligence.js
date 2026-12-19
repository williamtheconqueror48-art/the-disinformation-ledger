// GET /api/v1/intelligence?view=summary|genealogies|narratives|claimants|
// india|coverage|evidence|alerts|ingestion|disagreement
// Auth: same public read key as the rest of v1.
import { authorize, toInt } from "../_lib.js";
import { db, dbEnabled } from "../_db.js";
import { latestIntelligenceSnapshot } from "../_analytics.js";

const ATTR = "The Disinformation Ledger — Vansh Kunal Shah (editor-in-chief)";

export default async function (req, res) {
  if (!authorize(req, res)) return;
  if (!dbEnabled()) return res.status(503).json({ error: "no_database" });
  const sql = db();
  const u = new URL(req.url, "http://x");
  const view = u.searchParams.get("view") || "summary";
  const limit = Math.min(Math.max(toInt(u.searchParams.get("limit"), 50), 1), 500);
  const offset = Math.max(toInt(u.searchParams.get("offset"), 0), 0);
  res.setHeader("Cache-Control", "public, max-age=120, s-maxage=900");

  try {
    if (view === "genealogies") {
      const clusterId = u.searchParams.get("cluster_id");
      if (clusterId) {
        const [cluster] = await sql.query(
          `SELECT * FROM genealogy_clusters WHERE cluster_id=$1`, [clusterId]);
        if (!cluster) return res.status(404).json({ error: "cluster_not_found" });
        const members = await sql.query(
          `SELECT gm.similarity, gm.match_type, c.id AS claim_pk, c.claim_id,
                  c.date_claimed, c.actor, c.country, c.claim_verbatim,
                  c.platform, c.post_url, c.verdict, c.verdict_source,
                  c.source_url, c.source_date, c.source_type, c.ingest_method,
                  i.language, i.script, i.narrative_labels, i.verdict_bucket,
                  i.latency_days, i.latency_basis, i.evidence_hash,
                  e.capture_status, e.archive_status, e.content_hash
           FROM genealogy_members gm
           JOIN claims c ON c.id=gm.claim_pk
           LEFT JOIN claim_intelligence i ON i.claim_pk=c.id
           LEFT JOIN evidence_records e ON e.claim_pk=c.id
           WHERE gm.cluster_id=$1
           ORDER BY c.source_date NULLS LAST, c.id LIMIT $2 OFFSET $3`,
          [clusterId, limit, offset],
        );
        return res.status(200).json({
          ok: true, view, cluster, members,
          note: "Probable claim family by text/appearance similarity; not proof of a single origin or coordinated amplification.",
          license: "CC-BY-NC-4.0; ClaimReview-derived rows CC BY-NC-SA 4.0",
          attribution: ATTR,
        });
      }
      const q = (u.searchParams.get("q") || "").slice(0, 200);
      const sort = u.searchParams.get("sort") || "size";
      const order = sort === "resurgence"
        ? "resurgence_score DESC, last_checked DESC NULLS LAST"
        : sort === "recent"
          ? "last_checked DESC NULLS LAST, claim_count DESC"
          : "claim_count DESC, last_checked DESC NULLS LAST";
      const rows = q
        ? await sql.query(
            `SELECT * FROM genealogy_clusters
             WHERE representative_text ILIKE '%' || $1 || '%'
             ORDER BY ${order} LIMIT $2 OFFSET $3`, [q, limit, offset])
        : await sql.query(
            `SELECT * FROM genealogy_clusters ORDER BY ${order} LIMIT $1 OFFSET $2`,
            [limit, offset]);
      const [count] = await sql.query(`SELECT count(*)::int AS n FROM genealogy_clusters`);
      return res.status(200).json({
        ok: true, view, total_clusters: count.n, returned: rows.length,
        limit, offset, results: rows, attribution: ATTR,
      });
    }

    if (view === "claimants") {
      const type = u.searchParams.get("type");
      const rows = type
        ? await sql.query(
            `SELECT * FROM claimant_entities WHERE entity_type=$1
             ORDER BY claim_count DESC LIMIT $2 OFFSET $3`, [type, limit, offset])
        : await sql.query(
            `SELECT * FROM claimant_entities ORDER BY claim_count DESC LIMIT $1 OFFSET $2`,
            [limit, offset]);
      const [tot] = await sql.query(
        `SELECT count(*)::int AS entities, COALESCE(sum(claim_count),0)::int AS claims,
                COALESCE(sum(claim_count) FILTER (WHERE entity_type IN ('anonymous','platform_generic')),0)::int AS generic_claims
         FROM claimant_entities`);
      return res.status(200).json({
        ok: true, view, ...tot,
        attributed_claims: tot.claims - tot.generic_claims,
        denominator_note: "Shares use fact-checker-selected Ledger rows; not prevalence, posting frequency, or belief.",
        returned: rows.length, limit, offset, results: rows, attribution: ATTR,
      });
    }

    if (view === "evidence") {
      const status = u.searchParams.get("status");
      const rows = status
        ? await sql.query(
            `SELECT e.*, c.claim_id, c.verdict_source, c.source_date
             FROM evidence_records e JOIN claims c ON c.id=e.claim_pk
             WHERE e.capture_status=$1 ORDER BY c.source_date DESC NULLS LAST
             LIMIT $2 OFFSET $3`, [status, limit, offset])
        : await sql.query(
            `SELECT e.*, c.claim_id, c.verdict_source, c.source_date
             FROM evidence_records e JOIN claims c ON c.id=e.claim_pk
             ORDER BY c.source_date DESC NULLS LAST LIMIT $1 OFFSET $2`,
            [limit, offset]);
      return res.status(200).json({
        ok: true, view, returned: rows.length, limit, offset, results: rows,
        note: "metadata_hash is always present; content_hash only where the source page was fetched and sampled.",
        attribution: ATTR,
      });
    }

    if (view === "ingestion") {
      const sources = await sql.query(`SELECT * FROM ingestion_sources ORDER BY source`);
      const runs = await sql.query(
        `SELECT * FROM ingestion_log ORDER BY run_at DESC LIMIT $1`, [limit]);
      return res.status(200).json({ ok: true, view, sources, runs, attribution: ATTR });
    }

    const snapshot = await latestIntelligenceSnapshot(sql);
    if (!snapshot) return res.status(503).json({ error: "intelligence_not_built" });
    const payload = snapshot.payload;
    const views = {
      summary: {
        summary: payload.summary, ingestion: payload.ingestion,
        correction_latency: payload.correction_latency,
        methodology: payload.methodology,
      },
      narratives: {
        narratives: payload.narratives, river: payload.river,
        network: payload.network, checker_matrix: payload.checker_matrix,
      },
      india: payload.india,
      coverage: payload.coverage,
      alerts: { alerts: payload.alerts },
      disagreement: { disagreement: payload.disagreement },
    };
    if (!views[view]) {
      return res.status(400).json({
        error: "unknown_view",
        views: ["summary", "genealogies", "narratives", "claimants", "india",
                "coverage", "evidence", "alerts", "ingestion", "disagreement"],
      });
    }
    return res.status(200).json({
      ok: true, view, generated_at: payload.generated_at,
      method_version: payload.method_version, ...views[view],
      license: "CC-BY-NC-4.0; ClaimReview-derived rows CC BY-NC-SA 4.0",
      attribution: ATTR,
    });
  } catch {
    return res.status(500).json({ error: "server_error" });
  }
}
