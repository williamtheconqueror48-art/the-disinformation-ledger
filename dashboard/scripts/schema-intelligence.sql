-- Disinformation Ledger intelligence layer.
-- Additive only: historical claim rows and the original dashboard contract are
-- preserved. Derived analytics live in separate tables with method/version and
-- confidence fields so a reader can distinguish evidence from inference.

ALTER TABLE claims ADD COLUMN IF NOT EXISTS canonical_source_url TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS source_domain TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS checker_country TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS checker_language TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS country_basis TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS source_type TEXT DEFAULT 'independent_fact_checker';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS normalized_label TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS raw_record_hash TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS provenance JSONB DEFAULT '{}'::jsonb;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS appearances JSONB DEFAULT '[]'::jsonb;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS snapshot_tag TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS claims_canonical_source_url_idx ON claims (canonical_source_url);
CREATE INDEX IF NOT EXISTS claims_source_domain_idx ON claims (source_domain);
CREATE INDEX IF NOT EXISTS claims_source_type_idx ON claims (source_type);
CREATE INDEX IF NOT EXISTS claims_snapshot_tag_idx ON claims (snapshot_tag);

CREATE TABLE IF NOT EXISTS claim_intelligence (
  claim_pk BIGINT PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  normalized_text TEXT NOT NULL,
  token_count INT NOT NULL DEFAULT 0,
  shingles TEXT[] NOT NULL DEFAULT '{}',
  bands TEXT[] NOT NULL DEFAULT '{}',
  narrative_labels TEXT[] NOT NULL DEFAULT '{}',
  narrative_terms JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_entity_key TEXT NOT NULL,
  actor_entity_name TEXT NOT NULL,
  actor_entity_type TEXT NOT NULL,
  attribution_confidence TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'Unknown',
  language_basis TEXT NOT NULL DEFAULT 'unknown',
  script TEXT NOT NULL DEFAULT 'Unknown',
  script_share NUMERIC(6,4) NOT NULL DEFAULT 0,
  state_mentions TEXT[] NOT NULL DEFAULT '{}',
  election_terms TEXT[] NOT NULL DEFAULT '{}',
  verdict_bucket TEXT NOT NULL,
  latency_days INT,
  latency_basis TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  method_version TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_intelligence_fingerprint_idx ON claim_intelligence (fingerprint);
CREATE INDEX IF NOT EXISTS claim_intelligence_actor_idx ON claim_intelligence (actor_entity_key);
CREATE INDEX IF NOT EXISTS claim_intelligence_language_idx ON claim_intelligence (language);
CREATE INDEX IF NOT EXISTS claim_intelligence_script_idx ON claim_intelligence (script);
CREATE INDEX IF NOT EXISTS claim_intelligence_verdict_bucket_idx ON claim_intelligence (verdict_bucket);
CREATE INDEX IF NOT EXISTS claim_intelligence_bands_gin ON claim_intelligence USING GIN (bands);
CREATE INDEX IF NOT EXISTS claim_intelligence_narratives_gin ON claim_intelligence USING GIN (narrative_labels);
CREATE INDEX IF NOT EXISTS claim_intelligence_states_gin ON claim_intelligence USING GIN (state_mentions);

CREATE TABLE IF NOT EXISTS claimant_entities (
  entity_key TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}',
  countries TEXT[] NOT NULL DEFAULT '{}',
  claim_count INT NOT NULL DEFAULT 0,
  checker_count INT NOT NULL DEFAULT 0,
  first_checked TEXT,
  last_checked TEXT,
  false_or_misleading_count INT NOT NULL DEFAULT 0,
  denominator_note TEXT NOT NULL DEFAULT 'Share of claims selected and published by fact-checkers in the Ledger; not a population prevalence rate.',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claimant_entities_count_idx ON claimant_entities (claim_count DESC);
CREATE INDEX IF NOT EXISTS claimant_entities_type_idx ON claimant_entities (entity_type);

CREATE TABLE IF NOT EXISTS genealogy_clusters (
  cluster_id TEXT PRIMARY KEY,
  representative_claim_pk BIGINT REFERENCES claims(id) ON DELETE SET NULL,
  representative_text TEXT NOT NULL,
  claim_count INT NOT NULL,
  checker_count INT NOT NULL DEFAULT 0,
  country_count INT NOT NULL DEFAULT 0,
  language_count INT NOT NULL DEFAULT 0,
  actor_count INT NOT NULL DEFAULT 0,
  first_checked TEXT,
  last_checked TEXT,
  max_gap_days INT,
  resurgence_score NUMERIC(8,3) NOT NULL DEFAULT 0,
  disagreement BOOLEAN NOT NULL DEFAULT false,
  verdict_buckets TEXT[] NOT NULL DEFAULT '{}',
  languages TEXT[] NOT NULL DEFAULT '{}',
  countries TEXT[] NOT NULL DEFAULT '{}',
  narrative_labels TEXT[] NOT NULL DEFAULT '{}',
  confidence TEXT NOT NULL,
  method TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS genealogy_clusters_count_idx ON genealogy_clusters (claim_count DESC);
CREATE INDEX IF NOT EXISTS genealogy_clusters_resurgence_idx ON genealogy_clusters (resurgence_score DESC);
CREATE INDEX IF NOT EXISTS genealogy_clusters_last_idx ON genealogy_clusters (last_checked DESC);

CREATE TABLE IF NOT EXISTS genealogy_members (
  cluster_id TEXT NOT NULL REFERENCES genealogy_clusters(cluster_id) ON DELETE CASCADE,
  claim_pk BIGINT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  similarity NUMERIC(6,4) NOT NULL,
  match_type TEXT NOT NULL,
  PRIMARY KEY (cluster_id, claim_pk)
);
CREATE INDEX IF NOT EXISTS genealogy_members_claim_idx ON genealogy_members (claim_pk);

CREATE TABLE IF NOT EXISTS evidence_records (
  claim_pk BIGINT PRIMARY KEY REFERENCES claims(id) ON DELETE CASCADE,
  source_url TEXT,
  canonical_source_url TEXT,
  post_url TEXT,
  archived_url TEXT,
  appearances JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata_hash TEXT NOT NULL,
  raw_record_hash TEXT,
  content_hash TEXT,
  http_status INT,
  content_type TEXT,
  bytes_sampled INT,
  last_checked_at TIMESTAMPTZ,
  capture_status TEXT NOT NULL DEFAULT 'source_link_only',
  archive_status TEXT NOT NULL DEFAULT 'not_archived_in_ledger',
  provenance JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evidence_records_status_idx ON evidence_records (capture_status);
CREATE INDEX IF NOT EXISTS evidence_records_checked_idx ON evidence_records (last_checked_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS ingestion_sources (
  source TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL,
  licence TEXT,
  last_attempt_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_snapshot_tag TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS snapshot_tag TEXT;
ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS status TEXT;
ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS fetched INT DEFAULT 0;
ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS updated INT DEFAULT 0;
ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS skipped_scope INT DEFAULT 0;
ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;
ALTER TABLE ingestion_log ADD COLUMN IF NOT EXISTS details JSONB DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS ingestion_log_source_run_idx ON ingestion_log (source, run_at DESC);

CREATE TABLE IF NOT EXISTS intelligence_snapshots (
  id BIGSERIAL PRIMARY KEY,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  corpus_total INT NOT NULL,
  latest_check TEXT,
  method_version TEXT NOT NULL,
  payload JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS intelligence_snapshots_generated_idx ON intelligence_snapshots (generated_at DESC);

CREATE TABLE IF NOT EXISTS watchlist_terms (
  term TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO ingestion_sources (source, display_name, status, licence, details) VALUES
  ('claimreview-data', 'MartinoMensio ClaimReview daily snapshot', 'configured', 'CC BY-NC-SA 4.0', '{"role":"primary_daily_delta","scope":"Ledger countries/checker editions only"}'::jsonb),
  ('google-factcheck', 'Google Fact Check Tools API', 'pending_api_key', 'Google API Terms', '{"role":"incremental_gap_filler"}'::jsonb),
  ('duke-fact-check-insights', 'Duke Fact-Check Insights', 'pending_registration', 'registration terms not yet verified', '{"role":"coverage_benchmark_only_until_terms_verified"}'::jsonb),
  ('pib-fact-check', 'PIB Fact Check Unit', 'state_source_no_public_feed_verified', 'Government of India; manual public-post intake only', '{"source_type":"state_official","separated_from_independent_checkers":true}'::jsonb)
ON CONFLICT (source) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  licence = EXCLUDED.licence,
  details = ingestion_sources.details || EXCLUDED.details,
  updated_at = now();

INSERT INTO watchlist_terms (term, category, notes) VALUES
  ('election commission', 'india_election', 'Institution mention; not claimant attribution'),
  ('evm', 'india_election', 'Voting technology mention'),
  ('vvpat', 'india_election', 'Voting technology mention'),
  ('voter list', 'india_election', 'Electoral-roll mention'),
  ('electoral roll', 'india_election', 'Electoral-roll mention'),
  ('special intensive revision', 'india_election', 'SIR mention'),
  ('polling booth', 'india_election', 'Polling-place mention'),
  ('model code of conduct', 'india_election', 'Election-code mention')
ON CONFLICT (term) DO NOTHING;
