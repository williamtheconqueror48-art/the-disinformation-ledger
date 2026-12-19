// GET /api/v1/snapshot?format=ndjson|csv&gzip=1&country=India&source_type=...
// Dynamic current-corpus snapshot from Neon (the static /dataset/all.ndjson.gz
// remains the frozen historical snapshot). Auth: same public read key.
import zlib from "node:zlib";
import { authorize } from "../_lib.js";
import { db, dbEnabled } from "../_db.js";

const FIELDS = [
  "claim_pk", "claim_id", "date_claimed", "actor", "actor_entity",
  "actor_entity_type", "attribution_confidence", "country", "country_basis",
  "actor_category", "claim_verbatim", "topic_tag", "narrative_labels",
  "platform", "post_url", "archived_url", "appearances", "verdict",
  "verdict_bucket", "normalized_label", "verdict_source", "checker_country",
  "checker_language", "language", "language_basis", "script", "source_url",
  "canonical_source_url", "source_domain", "source_date", "source_type",
  "views", "reposts", "likes", "claim_status", "ingest_method",
  "snapshot_tag", "raw_record_hash", "evidence_hash", "capture_status",
  "archive_status", "content_hash", "genealogy_cluster_id", "provenance",
];

function csvCell(value) {
  if (value == null) return "";
  const s = typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default async function (req, res) {
  if (!authorize(req, res)) return;
  if (!dbEnabled()) return res.status(503).json({ error: "no_database" });
  const sql = db();
  const u = new URL(req.url, "http://x");
  const format = (u.searchParams.get("format") || "ndjson").toLowerCase();
  if (!["ndjson", "csv"].includes(format)) {
    return res.status(400).json({ error: "format must be ndjson or csv" });
  }
  const gzip = u.searchParams.get("gzip") !== "0";
  const country = u.searchParams.get("country");
  const sourceType = u.searchParams.get("source_type");
  const date = new Date().toISOString().slice(0, 10);
  const filename = `disinformation-ledger-${date}.${format}${gzip ? ".gz" : ""}`;

  res.setHeader("Content-Type", gzip ? "application/gzip" : format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600");
  res.setHeader("X-Ledger-Licence", "CC-BY-NC-4.0; ClaimReview-derived rows CC BY-NC-SA 4.0");
  res.setHeader("X-Ledger-Attribution", "The Disinformation Ledger - Vansh Kunal Shah");

  const out = gzip ? zlib.createGzip({ level: 6 }) : res;
  if (gzip) out.pipe(res);
  const write = (chunk) => new Promise((resolve) => {
    if (out.write(chunk)) resolve();
    else out.once("drain", resolve);
  });

  try {
    if (format === "csv") await write(FIELDS.join(",") + "\n");
    let lastId = 0;
    for (;;) {
      const where = ["c.id > $1"];
      const params = [lastId];
      if (country) { params.push(country); where.push(`lower(c.country)=lower($${params.length})`); }
      if (sourceType) { params.push(sourceType); where.push(`c.source_type=$${params.length}`); }
      const rows = await sql.query(
        `SELECT c.id AS claim_pk, c.claim_id, c.date_claimed, c.actor,
                i.actor_entity_name AS actor_entity, i.actor_entity_type,
                i.attribution_confidence, c.country, c.country_basis,
                c.actor_category, c.claim_verbatim, c.topic_tag,
                i.narrative_labels, c.platform, c.post_url, c.archived_url,
                c.appearances, c.verdict, i.verdict_bucket, c.normalized_label,
                c.verdict_source, c.checker_country, c.checker_language,
                i.language, i.language_basis, i.script, c.source_url,
                c.canonical_source_url, c.source_domain, c.source_date,
                c.source_type, c.views, c.reposts, c.likes, c.claim_status,
                c.ingest_method, c.snapshot_tag, c.raw_record_hash,
                i.evidence_hash, e.capture_status, e.archive_status,
                e.content_hash, gm.cluster_id AS genealogy_cluster_id,
                c.provenance
         FROM claims c
         LEFT JOIN claim_intelligence i ON i.claim_pk=c.id
         LEFT JOIN evidence_records e ON e.claim_pk=c.id
         LEFT JOIN genealogy_members gm ON gm.claim_pk=c.id
         WHERE ${where.join(" AND ")}
         ORDER BY c.id LIMIT 5000`,
        params,
      );
      if (!rows.length) break;
      let chunk = "";
      for (const row of rows) {
        chunk += format === "csv"
          ? FIELDS.map((f) => csvCell(row[f])).join(",") + "\n"
          : JSON.stringify(row) + "\n";
      }
      await write(chunk);
      lastId = Number(rows[rows.length - 1].claim_pk);
    }
    out.end();
  } catch {
    if (!res.headersSent) return res.status(500).json({ error: "server_error" });
    out.end();
  }
}
