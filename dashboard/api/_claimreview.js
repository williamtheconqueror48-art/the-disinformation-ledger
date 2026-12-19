// Daily ClaimReview delta ingestion from MartinoMensio/claimreview-data.
//
// The daily release zip is ~368 MB and claim_reviews.json is ~381 MB
// uncompressed, so the cron never downloads or parses the whole archive into
// memory. It range-reads the zip central directory, range-streams only the
// claim_reviews.json entry, inflates it as a stream, scans top-level JSON
// objects incrementally, and keeps only recent Ledger-scope records.
//
// Licence/provenance: CC BY-NC-SA 4.0. The snapshot tag, asset digest, raw
// record hash, checker country/language, appearances and claim-text variants
// are stored on every inserted row.

import zlib from "node:zlib";
import { Readable } from "node:stream";
import {
  LEDGER_COUNTRIES, canonicalUrl, sourceDomain, sha256,
} from "./_intelligence.js";

const RELEASE_API = "https://api.github.com/repos/MartinoMensio/claimreview-data/releases/latest";
const LEGAL_KEYWORDS = [
  "sub judice", "on trial", "stands trial", "awaiting trial", "trial begins",
  "charged with", "facing charges", "court case", "ongoing case",
  "active proceedings", "defamation case", "libel case", "lawsuit",
  "sued for", "being prosecuted", "pending appeal", "ongoing trial",
  "criminal proceedings", "remanded",
];

const CHECKER_BY_DOMAIN = {
  "politifact.com": "PolitiFact", "snopes.com": "Snopes",
  "vishvasnews.com": "Vishvas News", "leadstories.com": "Lead Stories",
  "demagog.org.pl": "Demagog", "fullfact.org": "Full Fact",
  "maldita.es": "Maldita.es", "altnews.in": "Alt News",
  "boomlive.in": "BOOM Live", "truthorfiction.com": "Truth or Fiction",
  "factcrescendo.com": "Fact Crescendo", "thequint.com": "The Quint WebQoof",
  "correctiv.org": "Correctiv", "efe.com": "EFE Verifica",
  "newsmeter.in": "NewsMeter", "tf1info.fr": "TF1 Info Les Vérificateurs",
  "20minutes.fr": "20 Minutes Fake Off", "factchequeado.com": "Factchequeado",
  "factuel.afp.com": "AFP Factuel", "factcheck.afp.com": "AFP Fact Check",
  "polygraph.info": "Polygraph.info", "telugupost.com": "Telugu Post",
  "reuters.com": "Reuters Fact Check", "verificat.cat": "Verificat",
  "newtral.es": "Newtral", "bbc.com": "BBC Verify", "apnews.com": "AP Fact Check",
  "factly.in": "Factly", "indiatoday.in": "India Today Fact Check",
  "pib.gov.in": "PIB Fact Check Unit",
};

const NON_LEDGER_EDITION = /^(srilanka|bangladesh|nepal|myanmar|cambodia|pakistan|afghanistan|bhutan|maldives)\./i;

export function displayChecker(record) {
  const domain = sourceDomain(record.review_url) || record.fact_checker?.domain || "";
  const root = domain.split(".").slice(-2).join(".");
  if (CHECKER_BY_DOMAIN[domain]) return CHECKER_BY_DOMAIN[domain];
  if (CHECKER_BY_DOMAIN[root]) return CHECKER_BY_DOMAIN[root];
  const raw = String(record.fact_checker?.name || domain || "Unknown checker");
  return raw.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function normalizedLabel(label) {
  const s = String(label || "").toLowerCase();
  if (["not_credible", "non_credible", "non-credible"].includes(s)) return "non_credible";
  if (["mostly_not_credible", "mostly_non_credible"].includes(s)) return "mostly_non_credible";
  if (["not_verifiable", "uncertain", "unknown"].includes(s)) return "uncertain";
  if (s === "mostly_credible") return "mostly_credible";
  if (s === "credible") return "credible";
  return s || null;
}

function hasLegalFlag(text) {
  const t = String(text || "").toLowerCase();
  return LEGAL_KEYWORDS.some((k) => t.includes(k));
}

export function mapClaimReviewRecord(record, { snapshotTag, retrievedAt }) {
  const review = Array.isArray(record.reviews) ? record.reviews[0] || {} : {};
  const checker = record.fact_checker || {};
  const sourceUrl = record.review_url || null;
  const canonical = canonicalUrl(sourceUrl);
  const domain = sourceDomain(sourceUrl);
  const claimVariants = Array.isArray(record.claim_text) ? record.claim_text.filter(Boolean) : [];
  const claim = [...claimVariants].sort((a, b) => String(b).length - String(a).length)[0] || "";
  const appearances = Array.isArray(record.appearances) ? record.appearances.filter(Boolean) : [];
  const legal = hasLegalFlag(claim) || hasLegalFlag(review.original_label);
  const isPib = domain === "pib.gov.in" || /pib/i.test(checker.name || "");
  return {
    claim_id: `CR::${sha256(canonical || sourceUrl || claim).slice(0, 24)}`,
    date_claimed: null, // cleaned ClaimReview does not supply the claim date
    actor: "Unattributed / viral",
    country: checker.country || null,
    actor_category: null,
    claim_verbatim: claim,
    topic_tag: null,
    platform: appearances.length ? "web appearance" : "web",
    post_url: appearances[0] || null,
    verdict: legal ? null : (review.original_label || null),
    verdict_source: displayChecker(record),
    source_url: sourceUrl,
    canonical_source_url: canonical,
    source_domain: domain,
    checker_country: checker.country || null,
    checker_language: checker.language || null,
    country_basis: "checker_country",
    source_type: isPib ? "state_official" : "independent_fact_checker",
    normalized_label: normalizedLabel(record.label || review.label),
    source_date: review.date_published || null,
    claim_status: legal ? "pending_review" : "auto",
    publisher: checker.name || null,
    review_rating: review.original_label || null,
    is_ifcn_verified: Boolean(checker.ifcn_url),
    ingest_method: "auto-claimreview",
    raw_record_hash: sha256(JSON.stringify(record)),
    appearances,
    snapshot_tag: snapshotTag,
    provenance: {
      source: "claimreview-data",
      snapshot_tag: snapshotTag,
      licence: "CC BY-NC-SA 4.0",
      retrieved_at: retrievedAt,
      fact_checker: checker,
      claim_text_variants: claimVariants,
      appearances,
      country_basis: "checker_country",
      claimant_basis: "not_supplied_by_cleaned_claimreview",
      legal_guardrail: legal,
    },
    _legal: legal,
  };
}

async function fetchRange(url, start, end) {
  const r = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}`, "User-Agent": "disinformation-ledger/1.0" },
  });
  if (r.status !== 206) throw new Error(`range fetch ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

export function parseZipCentralDirectory(tail, totalSize) {
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error("zip EOCD not found");
  const count = tail.readUInt16LE(eocd + 10);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  let p = tail.length - (totalSize - cdOffset);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (tail.subarray(p, p + 4).toString("binary") !== "PK\x01\x02") {
      throw new Error(`zip central directory corrupt at ${i}`);
    }
    const method = tail.readUInt16LE(p + 10);
    const compressedSize = tail.readUInt32LE(p + 20);
    const uncompressedSize = tail.readUInt32LE(p + 24);
    const nameLen = tail.readUInt16LE(p + 28);
    const extraLen = tail.readUInt16LE(p + 30);
    const commentLen = tail.readUInt16LE(p + 32);
    const localOffset = tail.readUInt32LE(p + 42);
    const name = tail.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// Incremental scanner for a JSON array of objects. It yields complete
// top-level object strings without holding the 381 MB document in memory.
export class JsonArrayObjectScanner {
  constructor() {
    this.depth = 0; this.inString = false; this.escape = false;
    this.current = ""; this.started = false;
  }
  push(chunk) {
    const out = [];
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (!this.started) {
        if (ch === "{") { this.started = true; this.depth = 1; this.current = ch; }
        continue;
      }
      this.current += ch;
      if (this.inString) {
        if (this.escape) this.escape = false;
        else if (ch === "\\") this.escape = true;
        else if (ch === '"') this.inString = false;
        continue;
      }
      if (ch === '"') this.inString = true;
      else if (ch === "{") this.depth++;
      else if (ch === "}") {
        this.depth--;
        if (this.depth === 0) {
          out.push(this.current);
          this.current = ""; this.started = false;
        }
      }
    }
    return out;
  }
}

export async function latestClaimReviewRelease() {
  const r = await fetch(RELEASE_API, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "disinformation-ledger/1.0" },
  });
  if (!r.ok) throw new Error(`claimreview release ${r.status}`);
  const release = await r.json();
  const zip = (release.assets || []).find((a) => /\.zip$/i.test(a.name));
  const stats = (release.assets || []).find((a) => a.name === "stats.json");
  if (!zip) throw new Error("claimreview zip asset missing");
  return {
    tag: release.tag_name, published_at: release.published_at,
    zip: { name: zip.name, size: zip.size, digest: zip.digest, url: zip.browser_download_url },
    stats: stats ? { name: stats.name, size: stats.size, digest: stats.digest, url: stats.browser_download_url } : null,
  };
}

async function* streamClaimReviewRecords(release, { deadline }) {
  const tailSize = Math.min(1024 * 1024, release.zip.size);
  const tail = await fetchRange(release.zip.url, release.zip.size - tailSize, release.zip.size - 1);
  const entries = parseZipCentralDirectory(tail, release.zip.size);
  const entry = entries.find((e) => /(^|\/)claim_reviews\.json$/.test(e.name));
  if (!entry) throw new Error("claim_reviews.json missing from release");
  if (entry.method !== 8) throw new Error(`unsupported zip method ${entry.method}`);
  const header = await fetchRange(release.zip.url, entry.localOffset, entry.localOffset + 4095);
  const nameLen = header.readUInt16LE(26);
  const extraLen = header.readUInt16LE(28);
  const dataStart = entry.localOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize - 1;
  const response = await fetch(release.zip.url, {
    headers: { Range: `bytes=${dataStart}-${dataEnd}`, "User-Agent": "disinformation-ledger/1.0" },
  });
  if (response.status !== 206 || !response.body) throw new Error(`claimreview entry range ${response.status}`);
  const inflated = Readable.fromWeb(response.body).pipe(zlib.createInflateRaw());
  inflated.setEncoding("utf8");
  const scanner = new JsonArrayObjectScanner();
  for await (const chunk of inflated) {
    if (Date.now() > deadline) throw new Error("claimreview_time_budget_exceeded");
    for (const objectText of scanner.push(chunk)) {
      yield JSON.parse(objectText);
    }
  }
}

export async function ingestClaimReviewDelta(sql, {
  since, deadline = Date.now() + 240000, maxInsert = 5000,
} = {}) {
  const release = await latestClaimReviewRelease();
  const [source] = await sql.query(
    `SELECT last_snapshot_tag FROM ingestion_sources WHERE source='claimreview-data'`,
  );
  const retrievedAt = new Date().toISOString();
  const stats = {
    source: "claimreview-data", snapshot_tag: release.tag,
    asset: release.zip, scanned: 0, in_scope: 0, inserted: 0,
    skipped_dupe: 0, skipped_scope: 0, skipped_old_or_undated: 0,
    flagged_legal: 0, inserted_ids: [], unchanged_snapshot: false,
    truncated: false, complete: false,
  };
  if (source?.last_snapshot_tag === release.tag) {
    stats.unchanged_snapshot = true;
    stats.complete = true;
    return stats;
  }

  async function flush(candidates) {
    if (!candidates.length) return 0;
    const urls = [...new Set(candidates.flatMap((c) => [c.canonical_source_url, c.source_url]).filter(Boolean))];
    const existing = new Set();
    for (let i = 0; i < urls.length; i += 500) {
      const rows = await sql.query(
        `SELECT canonical_source_url, source_url FROM claims
         WHERE canonical_source_url = ANY($1::text[]) OR source_url = ANY($1::text[])`,
        [urls.slice(i, i + 500)],
      );
      for (const r of rows) {
        if (r.canonical_source_url) existing.add(r.canonical_source_url);
        if (r.source_url) existing.add(r.source_url);
      }
    }
    const fresh = [];
    const seen = new Set();
    for (const c of candidates) {
      if (existing.has(c.canonical_source_url) || existing.has(c.source_url) || seen.has(c.canonical_source_url)) {
        stats.skipped_dupe++;
        continue;
      }
      seen.add(c.canonical_source_url);
      fresh.push(c);
    }
    const room = Math.max(0, maxInsert - stats.inserted);
    const toInsert = fresh.slice(0, room);
    const leftover = fresh.length - toInsert.length;
    for (let i = 0; i < toInsert.length; i += 250) {
      const batch = toInsert.slice(i, i + 250).map(({ _legal, ...row }) => row);
      const inserted = await sql.query(
        `INSERT INTO claims (
           claim_id, date_claimed, actor, country, actor_category, claim_verbatim,
           topic_tag, platform, post_url, verdict, verdict_source, source_url,
           canonical_source_url, source_domain, checker_country, checker_language,
           country_basis, source_type, normalized_label, source_date, claim_status,
           publisher, review_rating, is_ifcn_verified, ingest_method,
           raw_record_hash, appearances, snapshot_tag, provenance,
           first_seen_at, last_seen_at)
         SELECT x.claim_id, x.date_claimed, x.actor, x.country, x.actor_category,
                x.claim_verbatim, x.topic_tag, x.platform, x.post_url, x.verdict,
                x.verdict_source, x.source_url, x.canonical_source_url,
                x.source_domain, x.checker_country, x.checker_language,
                x.country_basis, x.source_type, x.normalized_label, x.source_date,
                x.claim_status, x.publisher, x.review_rating, x.is_ifcn_verified,
                x.ingest_method, x.raw_record_hash, x.appearances, x.snapshot_tag,
                x.provenance, now(), now()
         FROM jsonb_to_recordset($1::jsonb) AS x(
           claim_id text, date_claimed text, actor text, country text,
           actor_category text, claim_verbatim text, topic_tag text,
           platform text, post_url text, verdict text, verdict_source text,
           source_url text, canonical_source_url text, source_domain text,
           checker_country text, checker_language text, country_basis text,
           source_type text, normalized_label text, source_date text,
           claim_status text, publisher text, review_rating text,
           is_ifcn_verified boolean, ingest_method text, raw_record_hash text,
           appearances jsonb, snapshot_tag text, provenance jsonb)
         RETURNING id`,
        [JSON.stringify(batch)],
      );
      stats.inserted += inserted.length;
      stats.inserted_ids.push(...inserted.map((r) => Number(r.id)));
    }
    return leftover;
  }

  let candidates = [];
  for await (const record of streamClaimReviewRecords(release, { deadline })) {
    stats.scanned++;
    const review = Array.isArray(record.reviews) ? record.reviews[0] || {} : {};
    const date = String(review.date_published || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < since) {
      stats.skipped_old_or_undated++;
      continue;
    }
    const checkerCountry = record.fact_checker?.country;
    const domain = sourceDomain(record.review_url) || "";
    if (!LEDGER_COUNTRIES.has(checkerCountry) || NON_LEDGER_EDITION.test(domain)) {
      stats.skipped_scope++;
      continue;
    }
    const mapped = mapClaimReviewRecord(record, { snapshotTag: release.tag, retrievedAt });
    if (!mapped.canonical_source_url || !mapped.claim_verbatim) {
      stats.skipped_scope++;
      continue;
    }
    stats.in_scope++;
    if (mapped._legal) stats.flagged_legal++;
    candidates.push(mapped);
    if (candidates.length >= 500) {
      const leftover = await flush(candidates);
      candidates = [];
      if (leftover > 0) {
        stats.truncated = true;
        break;
      }
    }
  }
  if (!stats.truncated) {
    const leftover = await flush(candidates);
    if (leftover > 0) stats.truncated = true;
    else stats.complete = true;
  }

  // Only advance the snapshot tag after a complete scan. A truncated run
  // leaves the tag unchanged; the next run rescans and dedupes by URL.
  await sql.query(
    `UPDATE ingestion_sources SET status=$1, last_attempt_at=now(),
            last_success_at=CASE WHEN $2 THEN now() ELSE last_success_at END,
            last_snapshot_tag=CASE WHEN $2 THEN $3 ELSE last_snapshot_tag END,
            details=details || $4::jsonb, updated_at=now()
     WHERE source='claimreview-data'`,
    [stats.complete ? "active" : "partial_truncated", stats.complete, release.tag,
     JSON.stringify({
       asset_name: release.zip.name, asset_size: release.zip.size,
       asset_digest: release.zip.digest, published_at: release.published_at,
       since, scanned: stats.scanned, in_scope: stats.in_scope,
       inserted: stats.inserted, truncated: stats.truncated,
     })],
  );
  return stats;
}
