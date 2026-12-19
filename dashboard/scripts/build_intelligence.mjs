#!/usr/bin/env node
// Full intelligence build for the Disinformation Ledger.
//
// Usage (DATABASE_URL supplied in environment, never printed):
//   node scripts/build_intelligence.mjs [--force] [--evidence-sample 120]
//
// Steps: apply additive schema, enrich every claim, resolve claimant
// entities, build probable claim genealogies, write evidence metadata,
// sample-fetch recent source pages for content hashes, materialise the
// dashboard intelligence payload. Historical claim rows are not rewritten
// except for additive provenance columns already present in the schema.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import {
  refreshEnrichment, refreshEntities, refreshEvidenceMetadata,
  buildIntelligencePayload, saveIntelligenceSnapshot,
} from "../api/_analytics.js";
import {
  jaccard, tokens, normalizeText, validDate, canonicalUrl, sourceDomain,
} from "../api/_intelligence.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const evidenceSampleArg = process.argv.indexOf("--evidence-sample");
const EVIDENCE_SAMPLE = evidenceSampleArg >= 0
  ? Math.max(0, parseInt(process.argv[evidenceSampleArg + 1] || "120", 10))
  : 120;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required (value is never printed)");
  process.exit(2);
}
const sql = neon(process.env.DATABASE_URL);

function splitSql(text) {
  const out = [];
  let current = "", quote = null, dollar = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1] || "";
    if (dollar) {
      current += ch;
      if (text.startsWith(dollar, i)) { current += dollar.slice(1); i += dollar.length - 1; dollar = null; }
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (next === quote) { current += next; i++; }
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue; }
    if (ch === "$") {
      const m = text.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
      if (m) { dollar = m[0]; current += dollar; i += dollar.length - 1; continue; }
    }
    if (ch === "-" && next === "-") {
      while (i < text.length && text[i] !== "\n") i++;
      current += "\n";
      continue;
    }
    if (ch === ";") {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

async function applySchema() {
  const schema = fs.readFileSync(path.join(here, "schema-intelligence.sql"), "utf8");
  const statements = splitSql(schema);
  for (const statement of statements) await sql.query(statement);
  console.log(`schema applied: ${statements.length} statements`);
}

class UnionFind {
  constructor(n) { this.parent = Array.from({ length: n }, (_, i) => i); this.rank = Array(n).fill(0); }
  find(x) {
    while (this.parent[x] !== x) { this.parent[x] = this.parent[this.parent[x]]; x = this.parent[x]; }
    return x;
  }
  union(a, b) {
    a = this.find(a); b = this.find(b);
    if (a === b) return false;
    if (this.rank[a] < this.rank[b]) [a, b] = [b, a];
    this.parent[b] = a;
    if (this.rank[a] === this.rank[b]) this.rank[a]++;
    return true;
  }
}

const BOILERPLATE = new Set([
  "दावा", "किया", "जा", "रहा", "रही", "है", "हैं", "कि", "वायरल",
  "तस्‍वीर", "तस्वीर", "वीडियो", "यह", "अब", "की", "का", "के", "में",
  "claim", "claims", "viral", "video", "image", "photo", "shows", "said", "says",
]);

function signature(row) {
  const text = String(row.claim_verbatim || "");
  const numbers = text.match(/\b\d[\d,.]*%?\b/g) || [];
  const proper = text.match(/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?\b/g) || [];
  return [...new Set([...numbers, ...proper.map(normalizeText)].filter((x) => x.length >= 3))];
}

async function buildGenealogies() {
  const rows = [];
  let lastId = 0;
  for (;;) {
    const batch = await sql.query(
      `SELECT c.id, c.claim_verbatim, c.date_claimed, c.source_date, c.country,
              c.verdict_source, c.actor, c.post_url, c.appearances,
              i.fingerprint, i.shingles, i.bands, i.language, i.script,
              i.token_count, i.normalized_text,
              i.narrative_labels, i.verdict_bucket, i.actor_entity_key
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       WHERE c.id > $1 ORDER BY c.id LIMIT 8000`,
      [lastId],
    );
    if (!batch.length) break;
    rows.push(...batch);
    lastId = Number(batch[batch.length - 1].id);
    console.log(`genealogy load: ${rows.length}`);
  }
  const indexById = new Map(rows.map((r, i) => [Number(r.id), i]));
  const uf = new UnionFind(rows.length);
  const edges = new Map(); // "a:b" -> {sim,type}
  const addEdge = (a, b, sim, type) => {
    if (a === b) return;
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const old = edges.get(key);
    if (!old || sim > old.sim) edges.set(key, { a, b, sim, type });
    uf.union(a, b);
  };

  const byFingerprint = new Map();
  const byBand = new Map();
  const byAppearance = new Map();
  const bySignature = new Map();
  rows.forEach((r, i) => {
    // URL-only and very short claims normalise to placeholders such as
    // "url"; they must never form exact/near-duplicate families.
    r._eligible = Number(r.token_count || 0) >= 4 &&
      String(r.normalized_text || "").length >= 12 &&
      String(r.normalized_text || "") !== "url";
    if (r._eligible) {
      if (!byFingerprint.has(r.fingerprint)) byFingerprint.set(r.fingerprint, []);
      byFingerprint.get(r.fingerprint).push(i);
      for (const band of r.bands || []) {
        if (!byBand.has(band)) byBand.set(band, []);
        byBand.get(band).push(i);
      }
    }
    const urls = [r.post_url, ...((r.appearances || []))].map(canonicalUrl).filter(Boolean);
    for (const url of urls) {
      if (!byAppearance.has(url)) byAppearance.set(url, []);
      byAppearance.get(url).push(i);
    }
    r._signature = r._eligible ? signature(r) : [];
    r._tokens = tokens(r.claim_verbatim).filter((t) => !BOILERPLATE.has(t));
    r._shingleSet = new Set();
    if (r._tokens.length < 3 && r._tokens.length) {
      r._shingleSet.add(r._tokens.join(" "));
    } else {
      for (let k = 0; k <= r._tokens.length - 3; k++) {
        r._shingleSet.add(r._tokens.slice(k, k + 3).join(" "));
      }
    }
    for (const sig of r._signature) {
      if (!bySignature.has(sig)) bySignature.set(sig, []);
      bySignature.get(sig).push(i);
    }
  });

  for (const group of byFingerprint.values()) {
    for (let i = 1; i < group.length; i++) addEdge(group[0], group[i], 1, "exact_normalised_text");
  }
  for (const [url, group] of byAppearance) {
    if (group.length < 2 || group.length > 40) continue;
    let specific = false;
    try {
      const u = new URL(url);
      specific = u.pathname.replace(/\//g, "").length >= 4 ||
        [...u.searchParams.keys()].some((k) => /^(v|id|status|post_id|fbid|story_fbid)$/i.test(k));
    } catch {}
    if (!specific) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = rows[group[i]], b = rows[group[j]];
        if (!a._eligible || !b._eligible) continue;
        const sim = Math.max(
          jaccard(a._shingleSet, b._shingleSet),
          jaccard(a._tokens, b._tokens),
        );
        // A shared appearance can contain several distinct claims. It is
        // evidence for a family only with textual corroboration.
        if (sim >= 0.45) addEdge(group[i], group[j], Math.max(0.65, sim), "same_appearance_url+text");
      }
    }
  }

  const candidatePairs = new Set();
  for (const group of byBand.values()) {
    if (group.length < 2 || group.length > 250) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        candidatePairs.add(group[i] < group[j] ? `${group[i]}:${group[j]}` : `${group[j]}:${group[i]}`);
      }
    }
  }
  const byShingle = new Map();
  rows.forEach((r, i) => {
    if (!r._eligible) return;
    for (const shingle of r._shingleSet) {
      if (!byShingle.has(shingle)) byShingle.set(shingle, []);
      byShingle.get(shingle).push(i);
    }
  });
  const sharedShingles = new Map();
  for (const group of byShingle.values()) {
    if (group.length < 2 || group.length > 60) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const key = group[i] < group[j] ? `${group[i]}:${group[j]}` : `${group[j]}:${group[i]}`;
        sharedShingles.set(key, (sharedShingles.get(key) || 0) + 1);
      }
    }
  }
  for (const [key, shared] of sharedShingles) {
    if (shared >= 2) candidatePairs.add(key);
  }
  console.log(`genealogy candidates: ${candidatePairs.size} (band + rare-shingle)`);
  let checked = 0;
  for (const key of candidatePairs) {
    const [a, b] = key.split(":").map(Number);
    const ra = rows[a], rb = rows[b];
    const shingleSim = jaccard(ra._shingleSet, rb._shingleSet);
    const tokenSim = jaccard(ra._tokens, rb._tokens);
    const sim = Math.max(shingleSim, tokenSim * 0.92);
    const minTokens = Math.min(ra._tokens.length, rb._tokens.length);
    const shortClaim = minTokens < 8;
    if ((shortClaim && (shingleSim >= 0.75 || tokenSim >= 0.85)) ||
        (!shortClaim && (shingleSim >= 0.58 || tokenSim >= 0.72))) {
      addEdge(a, b, sim, ra.language !== rb.language ? "near_duplicate_cross_language" : "near_duplicate_text");
    }
    if (++checked % 100000 === 0) console.log(`genealogy checked: ${checked}`);
  }

  // Cross-language possible links: shared rare numbers/proper names only.
  // These are labelled possible and kept at lower similarity; they are not
  // treated as proof that two translations are the same claim.
  const signaturePairs = new Map();
  for (const [sig, group] of bySignature) {
    if (group.length < 2 || group.length > 80) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const key = group[i] < group[j] ? `${group[i]}:${group[j]}` : `${group[j]}:${group[i]}`;
        const old = signaturePairs.get(key) || { shared: 0, numeric: false };
        old.shared++;
        if (/\d/.test(sig)) old.numeric = true;
        signaturePairs.set(key, old);
      }
    }
  }
  for (const [key, info] of signaturePairs) {
    // Proper names alone chain unrelated claims about the same person.
    // A possible translation link needs known, different languages and
    // scripts, at least four shared signatures and a shared number.
    if (info.shared < 4 || !info.numeric) continue;
    const [a, b] = key.split(":").map(Number);
    const la = rows[a].language, lb = rows[b].language;
    if (!la || !lb || la === lb || la === "Unknown" || lb === "Unknown" ||
        la.includes("/") || lb.includes("/")) continue;
    if (!rows[a].script || rows[a].script === rows[b].script) continue;
    const sim = jaccard(rows[a]._signature, rows[b]._signature);
    if (sim >= 0.6) addEdge(a, b, 0.55, "possible_cross_language_signature");
  }

  const groups = new Map();
  rows.forEach((r, i) => {
    const root = uf.find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(i);
  });
  const multi = [...groups.values()].filter((g) => g.length >= 2)
    .sort((a, b) => b.length - a.length);
  console.log(`genealogy clusters >=2: ${multi.length}; members: ${multi.reduce((s, g) => s + g.length, 0)}; edges: ${edges.size}`);

  await sql.query(`DELETE FROM genealogy_members`);
  await sql.query(`DELETE FROM genealogy_clusters`);

  const memberSimilarity = new Map();
  for (const e of edges.values()) {
    for (const idx of [e.a, e.b]) {
      const old = memberSimilarity.get(idx);
      if (!old || e.sim > old.sim) memberSimilarity.set(idx, { sim: e.sim, type: e.type });
    }
  }

  const clusterRows = [];
  const memberRows = [];
  for (const group of multi) {
    const members = group.map((i) => rows[i]);
    const dated = members.filter((r) => validDate(r.source_date))
      .sort((a, b) => a.source_date.localeCompare(b.source_date));
    const representative = dated[0] || [...members].sort((a, b) =>
      String(b.claim_verbatim).length - String(a.claim_verbatim).length)[0];
    const dates = dated.map((r) => Date.parse(r.source_date)).sort((a, b) => a - b);
    let maxGap = null;
    for (let i = 1; i < dates.length; i++) {
      const gap = Math.round((dates[i] - dates[i - 1]) / 86400000);
      maxGap = maxGap == null ? gap : Math.max(maxGap, gap);
    }
    const verdictBuckets = [...new Set(members.map((r) => r.verdict_bucket).filter(Boolean))];
    const substantive = verdictBuckets.filter((v) => !/Unverified|Other/.test(v));
    const last = dated.length ? dated[dated.length - 1].source_date : null;
    const recentBonus = last && Date.parse(last) >= Date.now() - 365 * 86400000 ? 1 : 0;
    const resurgence = (maxGap || 0) / 365 + Math.log10(members.length) + recentBonus;
    const clusterId = `G-${crypto.createHash("sha256")
      .update(members.map((r) => r.id).sort((a, b) => a - b).join(","))
      .digest("hex").slice(0, 16)}`;
    const types = new Set(group.map((i) => memberSimilarity.get(i)?.type).filter(Boolean));
    clusterRows.push({
      cluster_id: clusterId,
      representative_claim_pk: Number(representative.id),
      representative_text: representative.claim_verbatim,
      claim_count: members.length,
      checker_count: new Set(members.map((r) => r.verdict_source).filter(Boolean)).size,
      country_count: new Set(members.map((r) => r.country).filter(Boolean)).size,
      language_count: new Set(members.map((r) => r.language).filter(Boolean)).size,
      actor_count: new Set(members.map((r) => r.actor_entity_key).filter(Boolean)).size,
      first_checked: dated[0]?.source_date || null,
      last_checked: last,
      max_gap_days: maxGap,
      resurgence_score: Number(resurgence.toFixed(3)),
      disagreement: substantive.length >= 2,
      verdict_buckets: verdictBuckets,
      languages: [...new Set(members.map((r) => r.language).filter(Boolean))],
      countries: [...new Set(members.map((r) => r.country).filter(Boolean))],
      narrative_labels: [...new Set(members.flatMap((r) => r.narrative_labels || []))],
      confidence: types.has("possible_cross_language_signature") && types.size === 1
        ? "possible_cross_language" : "probable_near_duplicate_family",
      method: [...types].join("+") || "near_duplicate_text",
    });
    for (const i of group) {
      const m = memberSimilarity.get(i) || { sim: 1, type: "cluster_member" };
      memberRows.push({
        cluster_id: clusterId, claim_pk: Number(rows[i].id),
        similarity: Number(m.sim.toFixed(4)), match_type: m.type,
      });
    }
  }

  for (let i = 0; i < clusterRows.length; i += 250) {
    const batch = clusterRows.slice(i, i + 250);
    await sql.query(
      `INSERT INTO genealogy_clusters (
         cluster_id, representative_claim_pk, representative_text, claim_count,
         checker_count, country_count, language_count, actor_count,
         first_checked, last_checked, max_gap_days, resurgence_score,
         disagreement, verdict_buckets, languages, countries,
         narrative_labels, confidence, method, updated_at)
       SELECT x.cluster_id, x.representative_claim_pk, x.representative_text,
              x.claim_count, x.checker_count, x.country_count, x.language_count,
              x.actor_count, x.first_checked, x.last_checked, x.max_gap_days,
              x.resurgence_score, x.disagreement, x.verdict_buckets,
              x.languages, x.countries, x.narrative_labels, x.confidence,
              x.method, now()
       FROM jsonb_to_recordset($1::jsonb) AS x(
         cluster_id text, representative_claim_pk bigint,
         representative_text text, claim_count int, checker_count int,
         country_count int, language_count int, actor_count int,
         first_checked text, last_checked text, max_gap_days int,
         resurgence_score numeric, disagreement boolean,
         verdict_buckets text[], languages text[], countries text[],
         narrative_labels text[], confidence text, method text)`,
      [JSON.stringify(batch)],
    );
  }
  for (let i = 0; i < memberRows.length; i += 1000) {
    const batch = memberRows.slice(i, i + 1000);
    await sql.query(
      `INSERT INTO genealogy_members (cluster_id, claim_pk, similarity, match_type)
       SELECT x.cluster_id, x.claim_pk, x.similarity, x.match_type
       FROM jsonb_to_recordset($1::jsonb) AS x(
         cluster_id text, claim_pk bigint, similarity numeric, match_type text)
       ON CONFLICT DO NOTHING`,
      [JSON.stringify(batch)],
    );
  }
  return {
    clusters: clusterRows.length,
    members: memberRows.length,
    singleton_claims: rows.length - memberRows.length,
    disagreement_clusters: clusterRows.filter((c) => c.disagreement).length,
    resurgent_clusters: clusterRows.filter((c) => (c.max_gap_days || 0) >= 180).length,
  };
}

async function backfillClaimProvenance() {
  let lastId = 0, updated = 0;
  for (;;) {
    const rows = await sql.query(
      `SELECT id, country, verdict_source, source_url, ingest_method,
              provenance, snapshot_tag
       FROM claims WHERE id > $1 ORDER BY id LIMIT 8000`,
      [lastId],
    );
    if (!rows.length) break;
    const batch = rows.map((r) => {
      const auto = String(r.ingest_method || "").startsWith("auto-");
      const provenance = r.provenance && Object.keys(r.provenance).length ? r.provenance : {
        source: auto ? "claimreview-data" : "historical_compilation",
        licence: auto ? "CC BY-NC-SA 4.0" : "CC BY-NC 4.0",
        snapshot_tag: auto ? "2026_12_18" : null,
        country_basis: auto ? "checker_country" : "historical_compilation",
        claimant_basis: auto ? "not_supplied_by_cleaned_claimreview" : "historical_actor_field",
      };
      return {
        id: Number(r.id),
        canonical_source_url: canonicalUrl(r.source_url),
        source_domain: sourceDomain(r.source_url),
        checker_country: auto ? r.country : null,
        country_basis: auto ? "checker_country" : "historical_compilation",
        snapshot_tag: r.snapshot_tag || (auto ? "2026_12_18" : null),
        provenance,
      };
    });
    await sql.query(
      `UPDATE claims c SET
         canonical_source_url=x.canonical_source_url,
         source_domain=x.source_domain,
         checker_country=COALESCE(c.checker_country, x.checker_country),
         country_basis=COALESCE(c.country_basis, x.country_basis),
         snapshot_tag=COALESCE(c.snapshot_tag, x.snapshot_tag),
         provenance=CASE WHEN c.provenance='{}'::jsonb THEN x.provenance ELSE c.provenance END,
         source_type=COALESCE(c.source_type, 'independent_fact_checker')
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id bigint, canonical_source_url text, source_domain text,
         checker_country text, country_basis text, snapshot_tag text,
         provenance jsonb)
       WHERE c.id=x.id`,
      [JSON.stringify(batch)],
    );
    updated += rows.length;
    lastId = Number(rows[rows.length - 1].id);
    console.log(`claim provenance backfill: ${updated}`);
  }
  return updated;
}

async function sampleEvidence(limit) {
  if (!limit) return { sampled: 0, reachable: 0, hashed: 0 };
  const rows = await sql.query(
    `SELECT e.claim_pk, e.source_url
     FROM evidence_records e JOIN claims c ON c.id=e.claim_pk
     WHERE e.source_url IS NOT NULL AND e.content_hash IS NULL
     ORDER BY c.source_date DESC NULLS LAST, c.id DESC LIMIT $1`,
    [limit],
  );
  let sampled = 0, reachable = 0, hashed = 0, stopped429 = false;
  let cursor = 0;
  async function worker() {
    while (cursor < rows.length && !stopped429) {
      const row = rows[cursor++];
      sampled++;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        const r = await fetch(row.source_url, {
          redirect: "follow", signal: controller.signal,
          headers: { "User-Agent": "DisinformationLedger evidence verifier/1.0 (+https://the-disinformation-ledger.vercel.app)" },
        });
        clearTimeout(timer);
        if (r.status === 429) { stopped429 = true; }
        const reader = r.body?.getReader();
        const chunks = [];
        let bytes = 0;
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done || bytes >= 1024 * 1024) break;
            chunks.push(value); bytes += value.length;
          }
          try { await reader.cancel(); } catch {}
        }
        const body = Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, 1024 * 1024);
        const hash = body.length ? crypto.createHash("sha256").update(body).digest("hex") : null;
        if (r.status >= 200 && r.status < 400) reachable++;
        if (hash) hashed++;
        await sql.query(
          `UPDATE evidence_records SET content_hash=$2, http_status=$3,
                  content_type=$4, bytes_sampled=$5, last_checked_at=now(),
                  capture_status=CASE WHEN archived_url IS NOT NULL
                    THEN 'archived_url_in_ledger+source_sampled'
                    ELSE 'source_sampled' END,
                  updated_at=now()
           WHERE claim_pk=$1`,
          [row.claim_pk, hash, r.status, r.headers.get("content-type"), body.length],
        );
      } catch {
        await sql.query(
          `UPDATE evidence_records SET last_checked_at=now(),
                  capture_status='source_fetch_failed', updated_at=now()
           WHERE claim_pk=$1`,
          [row.claim_pk],
        );
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  return { sampled, reachable, hashed, stopped_429: stopped429 };
}

async function main() {
  await applySchema();
  const genealogyOnly = args.has("--genealogy-only");
  const payloadOnly = args.has("--payload-only");
  if (args.has("--force")) {
    await sql.query(`DELETE FROM claim_intelligence`);
    console.log("force: claim_intelligence cleared for rebuild");
  }
  await backfillClaimProvenance();
  let totalEnriched = 0;
  for (; !genealogyOnly && !payloadOnly;) {
    const r = await refreshEnrichment(sql, { limit: 4000 });
    totalEnriched += r.written;
    console.log(`enrichment written: ${totalEnriched}`);
    if (!r.scanned) break;
  }
  const entities = payloadOnly ? null : await refreshEntities(sql);
  if (entities != null) console.log(`claimant entities: ${entities}`);
  let evidenceMetadata = 0;
  if (!genealogyOnly && !payloadOnly) {
    for (let offset = 0;; offset += 8000) {
      const n = await refreshEvidenceMetadata(sql, {
        limit: 8000, updateExisting: true, offset,
      });
      evidenceMetadata += n;
      console.log(`evidence metadata refreshed: ${evidenceMetadata}`);
      if (n < 8000) break;
    }
  }
  const genealogy = payloadOnly ? null : await buildGenealogies();
  if (genealogy) console.log("genealogy:", genealogy);
  const evidence = payloadOnly ? { sampled: 0, reachable: 0, hashed: 0 } : await sampleEvidence(EVIDENCE_SAMPLE);
  console.log("evidence sample:", evidence);
  const payload = await buildIntelligencePayload(sql);
  if (genealogy) {
    payload.summary.genealogy_clusters = genealogy.clusters;
    payload.summary.genealogy_members = genealogy.members;
    payload.summary.singleton_claims = genealogy.singleton_claims;
    payload.summary.disagreement_clusters = genealogy.disagreement_clusters;
    payload.summary.resurgent_clusters = genealogy.resurgent_clusters;
  }
  payload.evidence.sample = evidence;
  const saved = await saveIntelligenceSnapshot(sql, payload);
  console.log("snapshot saved:", saved);
  console.log(JSON.stringify({
    total: payload.summary.total_claims,
    india: payload.summary.india_claims,
    latest: payload.summary.latest_check,
    narratives: payload.narratives.slice(0, 5),
    claimants: payload.claimants.top_named.slice(0, 5).map((c) => [c.canonical_name, c.claim_count]),
    india_scripts: payload.india.scripts,
    alerts: payload.alerts.length,
  }, null, 2));
}

main().catch((e) => {
  console.error("build_intelligence failed:", e.message);
  process.exit(1);
});
