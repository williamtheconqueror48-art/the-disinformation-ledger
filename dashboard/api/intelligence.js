// GET /api/intelligence — dashboard intelligence payload (no key required).
// Serves the latest materialised snapshot built from Neon analytics tables.
import { db, dbEnabled } from "./_db.js";
import { latestIntelligenceSnapshot } from "./_analytics.js";

export default async function (req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=120, s-maxage=900, stale-while-revalidate=1800");
  if (!dbEnabled()) return res.status(503).json({ ok: false, reason: "no_database" });
  try {
    const row = await latestIntelligenceSnapshot(db());
    if (!row) return res.status(503).json({ ok: false, reason: "intelligence_not_built" });
    return res.status(200).json(row.payload);
  } catch {
    return res.status(500).json({ ok: false, reason: "error" });
  }
}
