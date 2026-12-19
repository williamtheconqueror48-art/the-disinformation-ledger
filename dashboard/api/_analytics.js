// Analytics materialisation for the Ledger intelligence layer.
//
// Aggregates are computed from claim_intelligence + genealogy/evidence tables,
// never from hand-entered figures. The dashboard reads the latest saved
// intelligence_snapshots payload; detailed API views query the tables directly.

import {
  INTELLIGENCE_METHOD_VERSION, enrichClaim, canonicalUrl, sourceDomain,
  normalizeText, jaccard, tokens, sha256,
} from "./_intelligence.js";

const VALID_DATE = `source_date ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'`;

export async function figureAliases(sql) {
  const map = new Map();
  try {
    const rows = await sql.query(`SELECT name, aliases FROM figures`);
    for (const r of rows) {
      map.set(normalizeText(r.name), r.name);
      for (const a of r.aliases || []) map.set(normalizeText(a), r.name);
    }
  } catch { /* figures table is part of the base schema; absence is non-fatal */ }
  return map;
}

export async function refreshEnrichment(sql, { limit = 2000 } = {}) {
  const aliases = await figureAliases(sql);
  const rows = await sql.query(
    `SELECT c.* FROM claims c
     LEFT JOIN claim_intelligence i ON i.claim_pk = c.id
     WHERE i.claim_pk IS NULL OR i.method_version <> $1
     ORDER BY c.id DESC LIMIT $2`,
    [INTELLIGENCE_METHOD_VERSION, limit],
  );
  let written = 0;
  for (let start = 0; start < rows.length; start += 400) {
    const batch = rows.slice(start, start + 400).map((r) => {
      const e = enrichClaim(r, aliases);
      return {
        claim_pk: Number(r.id), fingerprint: e.fingerprint,
        normalized_text: e.normalized_text, token_count: e.token_count,
        shingles: e.shingles, bands: e.bands,
        narrative_labels: e.narrative_labels, narrative_terms: e.narrative_terms,
        actor_entity_key: e.actor_entity_key, actor_entity_name: e.actor_entity_name,
        actor_entity_type: e.actor_entity_type,
        attribution_confidence: e.attribution_confidence,
        language: e.language, language_basis: e.language_basis,
        script: e.script, script_share: e.script_share,
        state_mentions: e.state_mentions, election_terms: e.election_terms,
        verdict_bucket: e.verdict_bucket, latency_days: e.latency_days,
        latency_basis: e.latency_basis, evidence_hash: e.evidence_hash,
        method_version: e.method_version,
      };
    });
    await sql.query(
      `INSERT INTO claim_intelligence (
         claim_pk, fingerprint, normalized_text, token_count, shingles, bands,
         narrative_labels, narrative_terms, actor_entity_key, actor_entity_name,
         actor_entity_type, attribution_confidence, language, language_basis,
         script, script_share, state_mentions, election_terms, verdict_bucket,
         latency_days, latency_basis, evidence_hash, method_version, updated_at)
       SELECT x.claim_pk, x.fingerprint, x.normalized_text, x.token_count,
              x.shingles, x.bands, x.narrative_labels, x.narrative_terms,
              x.actor_entity_key, x.actor_entity_name, x.actor_entity_type,
              x.attribution_confidence, x.language, x.language_basis, x.script,
              x.script_share, x.state_mentions, x.election_terms,
              x.verdict_bucket, x.latency_days, x.latency_basis,
              x.evidence_hash, x.method_version, now()
       FROM jsonb_to_recordset($1::jsonb) AS x(
         claim_pk bigint, fingerprint text, normalized_text text,
         token_count int, shingles text[], bands text[],
         narrative_labels text[], narrative_terms jsonb,
         actor_entity_key text, actor_entity_name text, actor_entity_type text,
         attribution_confidence text, language text, language_basis text,
         script text, script_share numeric, state_mentions text[],
         election_terms text[], verdict_bucket text, latency_days int,
         latency_basis text, evidence_hash text, method_version text)
       ON CONFLICT (claim_pk) DO UPDATE SET
         fingerprint=EXCLUDED.fingerprint, normalized_text=EXCLUDED.normalized_text,
         token_count=EXCLUDED.token_count, shingles=EXCLUDED.shingles,
         bands=EXCLUDED.bands, narrative_labels=EXCLUDED.narrative_labels,
         narrative_terms=EXCLUDED.narrative_terms,
         actor_entity_key=EXCLUDED.actor_entity_key,
         actor_entity_name=EXCLUDED.actor_entity_name,
         actor_entity_type=EXCLUDED.actor_entity_type,
         attribution_confidence=EXCLUDED.attribution_confidence,
         language=EXCLUDED.language, language_basis=EXCLUDED.language_basis,
         script=EXCLUDED.script, script_share=EXCLUDED.script_share,
         state_mentions=EXCLUDED.state_mentions,
         election_terms=EXCLUDED.election_terms,
         verdict_bucket=EXCLUDED.verdict_bucket,
         latency_days=EXCLUDED.latency_days, latency_basis=EXCLUDED.latency_basis,
         evidence_hash=EXCLUDED.evidence_hash,
         method_version=EXCLUDED.method_version, updated_at=now()`,
      [JSON.stringify(batch)],
    );
    written += batch.length;
  }
  return { scanned: rows.length, written };
}

export async function refreshEntities(sql) {
  await sql.query(`DELETE FROM claimant_entities`);
  await sql.query(
    `INSERT INTO claimant_entities (
       entity_key, canonical_name, entity_type, aliases, countries, claim_count,
       checker_count, first_checked, last_checked, false_or_misleading_count, updated_at)
     SELECT i.actor_entity_key,
            max(i.actor_entity_name),
            max(i.actor_entity_type),
            array_agg(DISTINCT c.actor) FILTER (WHERE c.actor IS NOT NULL AND c.actor <> ''),
            array_agg(DISTINCT c.country) FILTER (WHERE c.country IS NOT NULL AND c.country <> ''),
            count(*)::int,
            count(DISTINCT NULLIF(c.verdict_source,''))::int,
            min(c.source_date) FILTER (WHERE c.${VALID_DATE}),
            max(c.source_date) FILTER (WHERE c.${VALID_DATE}),
            count(*) FILTER (WHERE i.verdict_bucket IN ('False / non-credible','Misleading / partial'))::int,
            now()
     FROM claim_intelligence i JOIN claims c ON c.id = i.claim_pk
     GROUP BY i.actor_entity_key`,
  );
  const [row] = await sql.query(`SELECT count(*)::int AS n FROM claimant_entities`);
  return row?.n || 0;
}

export async function refreshEvidenceMetadata(sql, { limit = 5000, updateExisting = false, offset = 0 } = {}) {
  const rows = await sql.query(
    `SELECT c.id, c.source_url, c.post_url, c.archived_url, c.appearances,
            c.raw_record_hash, c.provenance, i.evidence_hash
     FROM claims c JOIN claim_intelligence i ON i.claim_pk = c.id
     LEFT JOIN evidence_records e ON e.claim_pk = c.id
     WHERE ${updateExisting ? "true" : "e.claim_pk IS NULL"}
     ORDER BY c.id DESC LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  let written = 0;
  for (let start = 0; start < rows.length; start += 500) {
    const batch = rows.slice(start, start + 500).map((r) => ({
      claim_pk: Number(r.id),
      source_url: r.source_url || null,
      canonical_source_url: canonicalUrl(r.source_url),
      post_url: canonicalUrl(r.post_url),
      archived_url: canonicalUrl(r.archived_url),
      appearances: r.appearances || [],
      metadata_hash: r.evidence_hash,
      raw_record_hash: r.raw_record_hash || null,
      capture_status: r.archived_url ? "archived_url_in_ledger" : (r.source_url ? "source_link_only" : "no_source_link"),
      archive_status: r.archived_url ? "archive_url_present_unverified" : "not_archived_in_ledger",
      provenance: r.provenance || {},
    }));
    await sql.query(
      `INSERT INTO evidence_records (
         claim_pk, source_url, canonical_source_url, post_url, archived_url,
         appearances, metadata_hash, raw_record_hash, capture_status,
         archive_status, provenance, updated_at)
       SELECT x.claim_pk, x.source_url, x.canonical_source_url, x.post_url,
              x.archived_url, x.appearances, x.metadata_hash, x.raw_record_hash,
              x.capture_status, x.archive_status, x.provenance, now()
       FROM jsonb_to_recordset($1::jsonb) AS x(
         claim_pk bigint, source_url text, canonical_source_url text,
         post_url text, archived_url text, appearances jsonb,
         metadata_hash text, raw_record_hash text, capture_status text,
         archive_status text, provenance jsonb)
       ON CONFLICT (claim_pk) DO UPDATE SET
         source_url=EXCLUDED.source_url,
         canonical_source_url=EXCLUDED.canonical_source_url,
         post_url=EXCLUDED.post_url,
         archived_url=EXCLUDED.archived_url,
         appearances=EXCLUDED.appearances,
         metadata_hash=EXCLUDED.metadata_hash,
         raw_record_hash=COALESCE(EXCLUDED.raw_record_hash, evidence_records.raw_record_hash),
         provenance=CASE WHEN EXCLUDED.provenance = '{}'::jsonb
           THEN evidence_records.provenance ELSE EXCLUDED.provenance END,
         capture_status=CASE
           WHEN evidence_records.content_hash IS NOT NULL THEN evidence_records.capture_status
           WHEN evidence_records.last_checked_at IS NOT NULL THEN evidence_records.capture_status
           ELSE EXCLUDED.capture_status END,
         archive_status=EXCLUDED.archive_status,
         updated_at=now()`,
      [JSON.stringify(batch)],
    );
    written += batch.length;
  }
  return written;
}

function num(v) { return Number(v || 0); }

export async function buildIntelligencePayload(sql) {
  const q = (text, params = []) => sql.query(text, params);
  const [
    summaryRows, coverageRows, sourceRows, riverRows, narrativeRows,
    narrativeGeoRows, networkRows, matrixRows, disagreementRows,
    genealogyRows, resurgentRows, claimantRows, genericRows,
    indiaScriptRows, indiaLanguageRows, indiaCheckerScriptRows,
    indiaStateRows, indiaElectionRows, indiaCheckerRows, evidenceRows,
    latencyRows, countryRows, checkerCoverageRows, languageCoverageRows,
    genealogySummaryRows,
  ] = await Promise.all([
    q(`SELECT count(*)::int AS total,
              count(*) FILTER (WHERE ingest_method='historical')::int AS historical,
              count(*) FILTER (WHERE ingest_method LIKE 'auto-%')::int AS auto_ingested,
              count(DISTINCT NULLIF(country,''))::int AS countries,
              count(DISTINCT NULLIF(verdict_source,''))::int AS checkers,
              max(source_date) FILTER (WHERE ${VALID_DATE}) AS latest_check,
              min(source_date) FILTER (WHERE ${VALID_DATE}) AS earliest_check
       FROM claims`),
    q(`SELECT count(*)::int AS total,
              count(*) FILTER (WHERE nullif(topic_tag,'') IS NOT NULL)::int AS with_topic,
              count(*) FILTER (WHERE nullif(platform,'') IS NOT NULL)::int AS with_platform,
              count(*) FILTER (WHERE nullif(post_url,'') IS NOT NULL)::int AS with_post_url,
              count(*) FILTER (WHERE nullif(archived_url,'') IS NOT NULL)::int AS with_archive,
              count(*) FILTER (WHERE views IS NOT NULL)::int AS with_views,
              count(*) FILTER (WHERE ${VALID_DATE})::int AS with_valid_source_date,
              count(*) FILTER (WHERE source_type='state_official')::int AS state_official
       FROM claims`),
    q(`SELECT source, display_name, status, licence, last_attempt_at,
              last_success_at, last_snapshot_tag, details
       FROM ingestion_sources ORDER BY source`),
    q(`SELECT substring(c.source_date from 1 for 7) AS month, label,
              count(*)::int AS n
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       CROSS JOIN LATERAL unnest(i.narrative_labels) AS label
       WHERE c.${VALID_DATE} AND c.source_date >= to_char(now() - interval '36 months','YYYY-MM-DD')
       GROUP BY 1,2 ORDER BY 1,3 DESC`),
    q(`SELECT label, count(*)::int AS n,
              count(DISTINCT c.country)::int AS countries,
              count(DISTINCT NULLIF(c.verdict_source,''))::int AS checkers,
              min(c.source_date) FILTER (WHERE c.${VALID_DATE}) AS first_checked,
              max(c.source_date) FILTER (WHERE c.${VALID_DATE}) AS last_checked,
              count(*) FILTER (WHERE c.${VALID_DATE} AND c.source_date >= to_char(now()-interval '90 days','YYYY-MM-DD'))::int AS last_90d
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       CROSS JOIN LATERAL unnest(i.narrative_labels) AS label
       GROUP BY label ORDER BY n DESC`),
    q(`SELECT label, c.country, count(*)::int AS n
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       CROSS JOIN LATERAL unnest(i.narrative_labels) AS label
       WHERE c.country IS NOT NULL AND c.country <> ''
       GROUP BY label,c.country ORDER BY label,n DESC`),
    q(`SELECT a AS source, b AS target, count(*)::int AS weight
       FROM claim_intelligence i
       CROSS JOIN LATERAL unnest(i.narrative_labels) AS a
       CROSS JOIN LATERAL unnest(i.narrative_labels) AS b
       WHERE a < b
       GROUP BY a,b ORDER BY weight DESC LIMIT 40`),
    q(`SELECT c.verdict_source AS checker, i.verdict_bucket, count(*)::int AS n
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       WHERE c.verdict_source IN (
         SELECT verdict_source FROM claims WHERE nullif(verdict_source,'') IS NOT NULL
         GROUP BY verdict_source ORDER BY count(*) DESC LIMIT 14)
       GROUP BY c.verdict_source,i.verdict_bucket ORDER BY checker,n DESC`),
    q(`SELECT cluster_id, representative_text, claim_count, checker_count,
              country_count, language_count, first_checked, last_checked,
              verdict_buckets, countries, languages, confidence
       FROM genealogy_clusters WHERE disagreement=true
       ORDER BY last_checked DESC NULLS LAST, claim_count DESC LIMIT 20`),
    q(`SELECT cluster_id, representative_text, claim_count, checker_count,
              country_count, language_count, actor_count, first_checked,
              last_checked, max_gap_days, resurgence_score, disagreement,
              verdict_buckets, languages, countries, narrative_labels, confidence
       FROM genealogy_clusters
       ORDER BY claim_count DESC, last_checked DESC NULLS LAST LIMIT 24`),
    q(`SELECT cluster_id, representative_text, claim_count, checker_count,
              country_count, language_count, first_checked, last_checked,
              max_gap_days, resurgence_score, disagreement, verdict_buckets,
              languages, countries, narrative_labels, confidence
       FROM genealogy_clusters
       WHERE max_gap_days >= 180
       ORDER BY resurgence_score DESC, last_checked DESC NULLS LAST LIMIT 20`),
    q(`SELECT entity_key, canonical_name, entity_type, countries, claim_count,
              checker_count, first_checked, last_checked,
              false_or_misleading_count
       FROM claimant_entities
       WHERE entity_type NOT IN ('anonymous','platform_generic')
       ORDER BY claim_count DESC LIMIT 30`),
    q(`SELECT entity_type, sum(claim_count)::int AS n, count(*)::int AS entities
       FROM claimant_entities GROUP BY entity_type ORDER BY n DESC`),
    q(`SELECT i.script, count(*)::int AS n,
              count(DISTINCT NULLIF(c.verdict_source,''))::int AS checkers,
              max(c.source_date) FILTER (WHERE c.${VALID_DATE}) AS latest
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       WHERE c.country ILIKE 'India%'
       GROUP BY i.script ORDER BY n DESC`),
    q(`SELECT i.language, i.language_basis, count(*)::int AS n
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       WHERE c.country ILIKE 'India%'
       GROUP BY i.language,i.language_basis ORDER BY n DESC LIMIT 40`),
    q(`SELECT c.verdict_source AS checker, i.script, count(*)::int AS n
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       WHERE c.country ILIKE 'India%' AND c.verdict_source IN (
         SELECT verdict_source FROM claims WHERE country ILIKE 'India%'
         GROUP BY verdict_source ORDER BY count(*) DESC LIMIT 10)
       GROUP BY c.verdict_source,i.script ORDER BY checker,n DESC`),
    q(`SELECT state, substring(c.source_date from 1 for 4) AS year, count(*)::int AS n
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       CROSS JOIN LATERAL unnest(i.state_mentions) AS state
       WHERE c.country ILIKE 'India%' AND c.${VALID_DATE}
       GROUP BY state,year ORDER BY state,year`),
    q(`SELECT substring(c.source_date from 1 for 7) AS month,
              count(*)::int AS india_claims,
              count(*) FILTER (WHERE cardinality(i.election_terms)>0)::int AS election_watch
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       WHERE c.country ILIKE 'India%' AND c.${VALID_DATE}
         AND c.source_date >= to_char(now()-interval '36 months','YYYY-MM-DD')
       GROUP BY month ORDER BY month`),
    q(`SELECT c.verdict_source AS checker, count(*)::int AS n,
              count(DISTINCT i.script)::int AS scripts,
              count(DISTINCT i.language)::int AS languages,
              min(c.source_date) FILTER (WHERE c.${VALID_DATE}) AS first_checked,
              max(c.source_date) FILTER (WHERE c.${VALID_DATE}) AS latest
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id
       WHERE c.country ILIKE 'India%'
       GROUP BY c.verdict_source ORDER BY n DESC`),
    q(`SELECT capture_status, archive_status, count(*)::int AS n,
              count(*) FILTER (WHERE content_hash IS NOT NULL)::int AS content_hashed,
              count(*) FILTER (WHERE http_status BETWEEN 200 AND 399)::int AS reachable_sample,
              max(last_checked_at) AS last_checked_at
       FROM evidence_records GROUP BY capture_status,archive_status ORDER BY n DESC`),
    q(`SELECT count(*) FILTER (WHERE latency_days IS NOT NULL)::int AS n,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_days) AS median_days,
              percentile_cont(0.9) WITHIN GROUP (ORDER BY latency_days) AS p90_days,
              avg(latency_days) AS mean_days
       FROM claim_intelligence`),
    q(`SELECT country, count(*)::int AS n,
              count(DISTINCT NULLIF(verdict_source,''))::int AS checkers,
              count(DISTINCT NULLIF(actor,''))::int AS raw_actors,
              min(source_date) FILTER (WHERE ${VALID_DATE}) AS first_checked,
              max(source_date) FILTER (WHERE ${VALID_DATE}) AS latest
       FROM claims GROUP BY country ORDER BY n DESC`),
    q(`SELECT verdict_source AS checker, count(*)::int AS n,
              count(DISTINCT country)::int AS countries,
              min(source_date) FILTER (WHERE ${VALID_DATE}) AS first_checked,
              max(source_date) FILTER (WHERE ${VALID_DATE}) AS latest
       FROM claims WHERE nullif(verdict_source,'') IS NOT NULL
       GROUP BY verdict_source ORDER BY n DESC LIMIT 40`),
    q(`SELECT language, script, count(*)::int AS n
       FROM claim_intelligence GROUP BY language,script ORDER BY n DESC LIMIT 40`),
    q(`SELECT count(*) FILTER (WHERE claim_count>=2)::int AS clusters,
              COALESCE(sum(claim_count) FILTER (WHERE claim_count>=2),0)::int AS members,
              count(*) FILTER (WHERE claim_count>=2 AND disagreement)::int AS disagreement,
              count(*) FILTER (WHERE claim_count>=2 AND max_gap_days>=180)::int AS resurgent
       FROM genealogy_clusters`),
  ]);

  const summary = summaryRows[0] || {};
  const coverage = coverageRows[0] || {};
  const total = num(summary.total);
  const indiaTotal = countryRows.filter((r) => /^India/.test(r.country || ""))
    .reduce((s, r) => s + num(r.n), 0);
  const genericTotal = genericRows
    .filter((r) => ["anonymous", "platform_generic"].includes(r.entity_type))
    .reduce((s, r) => s + num(r.n), 0);
  const attributedTotal = Math.max(0, total - genericTotal);

  const narrativeGeo = {};
  for (const r of narrativeGeoRows) {
    narrativeGeo[r.label] = narrativeGeo[r.label] || [];
    if (narrativeGeo[r.label].length < 6) narrativeGeo[r.label].push({ country: r.country, n: num(r.n) });
  }

  const alerts = [];
  for (const r of resurgentRows.slice(0, 8)) {
    alerts.push({
      type: "resurgence", severity: num(r.resurgence_score) >= 3 ? "high" : "medium",
      title: "Claim family returned after a long gap",
      detail: `${r.claim_count} checked variants · ${r.max_gap_days}-day maximum gap · last checked ${r.last_checked || "unknown"}`,
      cluster_id: r.cluster_id, representative_text: r.representative_text,
    });
  }
  for (const r of disagreementRows.slice(0, 6)) {
    alerts.push({
      type: "checker_disagreement", severity: "medium",
      title: "Checkers disagree inside one claim family",
      detail: `${r.checker_count} checkers · verdict buckets: ${(r.verdict_buckets || []).join(", ")}`,
      cluster_id: r.cluster_id, representative_text: r.representative_text,
    });
  }
  const election = indiaElectionRows.map((r) => ({ ...r, india_claims: num(r.india_claims), election_watch: num(r.election_watch) }));
  if (election.length >= 7) {
    const latest = election[election.length - 1];
    const prior = election.slice(-7, -1);
    const avg = prior.reduce((s, r) => s + r.election_watch, 0) / prior.length;
    if (avg > 0 && latest.election_watch >= avg * 1.5) {
      alerts.push({
        type: "india_election_watch_spike", severity: "medium",
        title: "India election-watch mentions spiked",
        detail: `${latest.month}: ${latest.election_watch} vs ${avg.toFixed(1)} average over prior six months. Mention count, not prevalence.`,
      });
    }
  }
  for (const s of sourceRows) {
    if (/pending|failed|error/i.test(s.status)) {
      alerts.push({
        type: "ingestion_source", severity: "low",
        title: `${s.display_name}: ${s.status.replace(/_/g, " ")}`,
        detail: "Source is explicitly pending; no rows are fabricated to fill the gap.",
        source: s.source,
      });
    }
  }

  return {
    ok: true,
    generated_at: new Date().toISOString(),
    method_version: INTELLIGENCE_METHOD_VERSION,
    summary: {
      total_claims: total,
      historical: num(summary.historical),
      auto_ingested: num(summary.auto_ingested),
      countries: num(summary.countries),
      checkers: num(summary.checkers),
      india_claims: indiaTotal,
      earliest_check: summary.earliest_check,
      latest_check: summary.latest_check,
      genealogy_clusters: num(genealogySummaryRows[0]?.clusters),
      genealogy_members: num(genealogySummaryRows[0]?.members),
      singleton_claims: Math.max(0, total - num(genealogySummaryRows[0]?.members)),
      disagreement_clusters: num(genealogySummaryRows[0]?.disagreement),
      resurgent_clusters: num(genealogySummaryRows[0]?.resurgent),
    },
    ingestion: { sources: sourceRows },
    coverage: {
      ...Object.fromEntries(Object.entries(coverage).map(([k, v]) => [k, num(v)])),
      denominators: {
        topic: total, platform: total, post_url: total, archive: total,
        views: total, valid_source_date: total,
      },
      by_country: countryRows.map((r) => ({ ...r, n: num(r.n), checkers: num(r.checkers), raw_actors: num(r.raw_actors) })),
      top_checkers: checkerCoverageRows.map((r) => ({ ...r, n: num(r.n), countries: num(r.countries) })),
      languages: languageCoverageRows.map((r) => ({ ...r, n: num(r.n) })),
      note: "Country is the Ledger/checker scope recorded at ingest, not proof of where a claim originated. Checker selection determines coverage.",
    },
    river: riverRows.map((r) => ({ month: r.month, narrative: r.label, n: num(r.n) })),
    narratives: narrativeRows.map((r) => ({
      label: r.label, n: num(r.n), countries: num(r.countries),
      checkers: num(r.checkers), first_checked: r.first_checked,
      last_checked: r.last_checked, last_90d: num(r.last_90d),
      top_countries: narrativeGeo[r.label] || [],
      method: "transparent_keyword_rules_multilabel",
    })),
    network: {
      nodes: narrativeRows.filter((r) => r.label !== "Other / unclassified").map((r) => ({ id: r.label, n: num(r.n) })),
      edges: networkRows.map((r) => ({ source: r.source, target: r.target, weight: num(r.weight) })),
      note: "Edge = two narrative labels on the same checked claim. Co-occurrence, not coordination.",
    },
    checker_matrix: matrixRows.map((r) => ({ checker: r.checker, verdict_bucket: r.verdict_bucket, n: num(r.n) })),
    disagreement: disagreementRows,
    genealogies: { largest: genealogyRows, resurgent: resurgentRows },
    claimants: {
      total, attributed_total: attributedTotal, generic_or_anonymous_total: genericTotal,
      generic_share: total ? genericTotal / total : 0,
      by_type: genericRows.map((r) => ({ ...r, n: num(r.n), entities: num(r.entities) })),
      top_named: claimantRows.map((r) => ({
        ...r, claim_count: num(r.claim_count), checker_count: num(r.checker_count),
        false_or_misleading_count: num(r.false_or_misleading_count),
        share_of_all_checked: total ? num(r.claim_count) / total : 0,
        share_of_attributed_checked: attributedTotal ? num(r.claim_count) / attributedTotal : 0,
        false_or_misleading_share_of_checked: num(r.claim_count)
          ? num(r.false_or_misleading_count) / num(r.claim_count) : 0,
      })),
      denominator_note: "Shares use fact-checker-selected Ledger rows as denominator. They do not estimate how often a person lies, posts, or is believed.",
    },
    india: {
      total: indiaTotal,
      scripts: indiaScriptRows.map((r) => ({ ...r, n: num(r.n), checkers: num(r.checkers) })),
      languages: indiaLanguageRows.map((r) => ({ ...r, n: num(r.n) })),
      checker_script: indiaCheckerScriptRows.map((r) => ({ ...r, n: num(r.n) })),
      state_mentions: indiaStateRows.map((r) => ({ ...r, n: num(r.n) })),
      state_mention_note: "State names mentioned in claim text. This is not claim origin, audience geography, or WhatsApp circulation.",
      election_watch: election,
      checkers: indiaCheckerRows.map((r) => ({
        ...r, n: num(r.n), scripts: num(r.scripts), languages: num(r.languages),
      })),
      pib: {
        source_type: "state_official",
        rows_in_ledger: num(coverage.state_official),
        status: "separated; no public PIB Fact Check feed/API verified; manual public-post intake only",
        note: "PIB rebuttals about Government of India claims are first-party state responses, not independent fact-checks, and are never merged into independent-checker counts without a visible filter.",
      },
    },
    evidence: {
      by_status: evidenceRows.map((r) => ({
        ...r, n: num(r.n), content_hashed: num(r.content_hashed),
        reachable_sample: num(r.reachable_sample),
      })),
      note: "Metadata hash covers the canonical Ledger record. Content hash is present only where the source page was actually fetched and sampled; absence is shown, not filled.",
    },
    correction_latency: latencyRows[0] ? {
      n: num(latencyRows[0].n),
      median_days: latencyRows[0].median_days == null ? null : Number(latencyRows[0].median_days),
      p90_days: latencyRows[0].p90_days == null ? null : Number(latencyRows[0].p90_days),
      mean_days: latencyRows[0].mean_days == null ? null : Number(latencyRows[0].mean_days),
      basis: "positive source_date minus date_claimed gaps only; zero gaps are excluded because much of the historical corpus copies the check date into date_claimed, and auto-ingested rows may not supply a claim date",
    } : null,
    alerts,
    methodology: {
      compile_never_adjudicate: true,
      narrative_method: "Transparent multi-label keyword rules with matched terms stored per claim; not latent-topic modelling.",
      genealogy_method: "Exact normalised fingerprint plus MinHash-band candidates verified by shingle/token Jaccard. Clusters are probable claim families, not proof of a single origin.",
      attribution_method: "Generic/platform actors separated; named actors normalised and figure aliases resolved. Fuzzy person merges are not made silently.",
      language_method: "Script profile plus source URL/checker language where available. Ambiguous scripts remain ambiguous.",
      geography_method: "Country is ingest/checker scope. Indian state values are text mentions only.",
      limitations: [
        "Published fact-checks are a selected subset of disinformation; absence is not innocence and volume is not prevalence.",
        "Topic and platform fields are sparse in the historical corpus.",
        "Reach metrics exist for only a small minority of claim rows.",
        "Cross-language genealogy is weaker than same-language near-duplicate detection.",
        "PIB has no verified public feed/API and remains separated as a state source.",
        "Duke redistribution terms remain pending registration; it is a benchmark, not an ingest source.",
      ],
    },
  };
}

export async function saveIntelligenceSnapshot(sql, payload) {
  const [row] = await sql.query(
    `INSERT INTO intelligence_snapshots (corpus_total, latest_check, method_version, payload)
     VALUES ($1,$2,$3,$4::jsonb) RETURNING id, generated_at`,
    [payload.summary.total_claims, payload.summary.latest_check,
     payload.method_version, JSON.stringify(payload)],
  );
  await sql.query(
    `DELETE FROM intelligence_snapshots
     WHERE id NOT IN (SELECT id FROM intelligence_snapshots ORDER BY generated_at DESC LIMIT 10)`,
  );
  return row;
}

export async function latestIntelligenceSnapshot(sql) {
  const [row] = await sql.query(
    `SELECT payload, generated_at FROM intelligence_snapshots
     ORDER BY generated_at DESC LIMIT 1`,
  );
  return row || null;
}

export async function refreshGenealogyClusterStats(sql, clusterIds = null) {
  const filter = clusterIds?.length ? `WHERE gm.cluster_id = ANY($1::text[])` : "";
  const params = clusterIds?.length ? [clusterIds] : [];
  await sql.query(
    `WITH member_rows AS (
       SELECT gm.cluster_id, c.id, c.country, c.verdict_source, c.source_date,
              i.language, i.narrative_labels, i.verdict_bucket,
              i.actor_entity_key
       FROM genealogy_members gm
       JOIN claims c ON c.id=gm.claim_pk
       LEFT JOIN claim_intelligence i ON i.claim_pk=c.id
       ${filter}
     ), dated AS (
       SELECT cluster_id, source_date,
              lag(source_date) OVER (PARTITION BY cluster_id ORDER BY source_date) AS prev_date
       FROM member_rows
       WHERE source_date ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$'
     ), gaps AS (
       SELECT cluster_id,
              max((source_date::date - prev_date::date))::int AS max_gap_days
       FROM dated WHERE prev_date IS NOT NULL GROUP BY cluster_id
     ), agg AS (
       SELECT m.cluster_id,
              count(*)::int AS claim_count,
              count(DISTINCT NULLIF(m.verdict_source,''))::int AS checker_count,
              count(DISTINCT NULLIF(m.country,''))::int AS country_count,
              count(DISTINCT NULLIF(m.language,''))::int AS language_count,
              count(DISTINCT m.actor_entity_key)::int AS actor_count,
              min(m.source_date) FILTER (WHERE m.source_date ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$') AS first_checked,
              max(m.source_date) FILTER (WHERE m.source_date ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$') AS last_checked,
              COALESCE(array_agg(DISTINCT m.verdict_bucket) FILTER (WHERE m.verdict_bucket IS NOT NULL), '{}') AS verdict_buckets,
              COALESCE(array_agg(DISTINCT m.language) FILTER (WHERE m.language IS NOT NULL), '{}') AS languages,
              COALESCE(array_agg(DISTINCT m.country) FILTER (WHERE m.country IS NOT NULL AND m.country<>''), '{}') AS countries,
              COALESCE((SELECT array_agg(DISTINCT label)
                        FROM member_rows m2
                        CROSS JOIN LATERAL unnest(COALESCE(m2.narrative_labels,'{}')) AS label
                        WHERE m2.cluster_id=m.cluster_id), '{}') AS narrative_labels
       FROM member_rows m GROUP BY m.cluster_id
     )
     UPDATE genealogy_clusters g SET
       claim_count=a.claim_count, checker_count=a.checker_count,
       country_count=a.country_count, language_count=a.language_count,
       actor_count=a.actor_count, first_checked=a.first_checked,
       last_checked=a.last_checked, max_gap_days=gp.max_gap_days,
       resurgence_score=round((COALESCE(gp.max_gap_days,0)/365.0
         + log(GREATEST(a.claim_count,1))
         + CASE WHEN a.last_checked >= to_char(now()-interval '365 days','YYYY-MM-DD') THEN 1 ELSE 0 END)::numeric,3),
       disagreement=(SELECT count(*)>=2 FROM unnest(a.verdict_buckets) AS b
                     WHERE b NOT LIKE 'Unverified%' AND b<>'Other rating'),
       verdict_buckets=a.verdict_buckets, languages=a.languages,
       countries=a.countries, narrative_labels=a.narrative_labels,
       updated_at=now()
     FROM agg a LEFT JOIN gaps gp ON gp.cluster_id=a.cluster_id
     WHERE g.cluster_id=a.cluster_id`,
    params,
  );
}

// Incremental genealogy for newly ingested rows. Full-corpus clustering is in
// scripts/build_intelligence.mjs; this keeps daily rows attached to existing
// families or creates a new family without rebuilding 108k rows in cron.
export async function attachGenealogy(sql, claimPks) {
  if (!claimPks?.length) return { attached: 0, created: 0 };
  let attached = 0, created = 0;
  const touched = new Set();
  for (const pk of claimPks) {
    const [row] = await sql.query(
      `SELECT c.id, c.claim_verbatim, c.source_date, c.country, c.verdict_source,
              i.fingerprint, i.shingles, i.bands, i.language, i.narrative_labels,
              i.token_count, i.normalized_text,
              i.verdict_bucket, i.actor_entity_key
       FROM claims c JOIN claim_intelligence i ON i.claim_pk=c.id WHERE c.id=$1`,
      [pk],
    );
    if (!row) continue;
    if (Number(row.token_count || 0) < 4 ||
        String(row.normalized_text || "").length < 12 ||
        String(row.normalized_text || "") === "url") continue;
    const candidates = await sql.query(
      `SELECT c.id, c.claim_verbatim, i.shingles, i.token_count, gm.cluster_id
       FROM claim_intelligence i
       JOIN claims c ON c.id=i.claim_pk
       LEFT JOIN genealogy_members gm ON gm.claim_pk=c.id
       WHERE c.id <> $1 AND i.token_count >= 4
         AND (i.fingerprint=$2 OR i.bands && $3::text[])
       LIMIT 80`,
      [pk, row.fingerprint, row.bands || []],
    );
    let best = null;
    for (const cand of candidates) {
      const sim = Math.max(
        jaccard(row.shingles || [], cand.shingles || []),
        jaccard(tokens(row.claim_verbatim), tokens(cand.claim_verbatim)) * 0.92,
      );
      if (!best || sim > best.sim) best = { ...cand, sim };
    }
    if (best && best.sim >= 0.58 && best.cluster_id) {
      await sql.query(
        `INSERT INTO genealogy_members (cluster_id, claim_pk, similarity, match_type)
         VALUES ($1,$2,$3,'incremental_near_duplicate')
         ON CONFLICT (cluster_id, claim_pk) DO UPDATE SET similarity=EXCLUDED.similarity`,
        [best.cluster_id, pk, best.sim],
      );
      attached++;
      touched.add(best.cluster_id);
    } else if (best && best.sim >= 0.58) {
      const pair = [Number(best.id), Number(pk)].sort((a, b) => a - b).join(",");
      const clusterId = `G-${sha256(pair).slice(0, 16)}`;
      await sql.query(
        `INSERT INTO genealogy_clusters (
           cluster_id, representative_claim_pk, representative_text, claim_count,
           checker_count, country_count, language_count, actor_count,
           first_checked, last_checked, verdict_buckets, languages, countries,
           narrative_labels, confidence, method, updated_at)
         VALUES ($1,$2,$3,2,1,1,1,1,$4,$4,$5::text[],$6::text[],$7::text[],
                 $8::text[],'probable_near_duplicate_family',
                 'incremental_near_duplicate',now())
         ON CONFLICT (cluster_id) DO NOTHING`,
        [clusterId, best.id, best.claim_verbatim, row.source_date,
         [row.verdict_bucket], [row.language], [row.country].filter(Boolean),
         row.narrative_labels || []],
      );
      await sql.query(
        `INSERT INTO genealogy_members (cluster_id, claim_pk, similarity, match_type)
         VALUES ($1,$2,1,'seed'),($1,$3,$4,'incremental_near_duplicate')
         ON CONFLICT DO NOTHING`,
        [clusterId, best.id, pk, best.sim],
      );
      attached++;
      created++;
      touched.add(clusterId);
    } else {
      // No probable family yet: leave the claim as an implicit singleton.
      // Creating one-member clusters would inflate family/member counts.
    }
  }
  if (touched.size) await refreshGenealogyClusterStats(sql, [...touched]);
  return { attached, created, touched_clusters: touched.size };
}

export function claimProvenance(row, extra = {}) {
  return {
    source_domain: sourceDomain(row.source_url),
    canonical_source_url: canonicalUrl(row.source_url),
    ...extra,
  };
}
