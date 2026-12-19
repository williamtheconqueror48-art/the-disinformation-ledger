import { useEffect, useMemo, useState } from 'react';
import { fmtInt, fmtCompact } from './lib.js';

const API_KEY = 'dl_live_bb0a86eadd276c14654f52f84f73470531b2bc3e';
const NARRATIVE_COLORS = [
  '#b91c1c', '#1a1a1a', '#b8730c', '#4b5563', '#7a1f1f', '#31572c',
  '#5b4b8a', '#8a5a2b', '#205e63', '#6b665d', '#a23b72', '#3f7a57',
];

function pct(n, d) {
  if (!d) return '—';
  return `${((n / d) * 100).toFixed(1)}%`;
}

function cleanText(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&apos;|&#0*39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function Panel({ title, sub, children, wide }) {
  return (
    <div className={'intel-panel' + (wide ? ' wide' : '')}>
      <h3 className="intel-panel-title">{title}</h3>
      {sub ? <p className="intel-panel-sub">{sub}</p> : null}
      {children}
    </div>
  );
}

function Bars({ rows, max }) {
  const top = max || Math.max(...rows.map((r) => r.n), 1);
  return (
    <div className="intel-bars">
      {rows.map((r) => (
        <div className="intel-bar-row" key={r.label}>
          <span className="intel-bar-label" title={r.label}>{r.label}</span>
          <span className="intel-bar-track">
            <span className="intel-bar-fill" style={{ width: `${Math.max(1, (r.n / top) * 100)}%` }} />
          </span>
          <b>{fmtInt(r.n)}</b>
        </div>
      ))}
    </div>
  );
}

function River({ river, narratives }) {
  const labels = narratives.filter((n) => n.label !== 'Other / unclassified').slice(0, 8).map((n) => n.label);
  const months = useMemo(() => {
    const map = new Map();
    for (const r of river || []) {
      if (!labels.includes(r.narrative)) continue;
      if (!map.has(r.month)) map.set(r.month, { month: r.month, total: 0 });
      const row = map.get(r.month);
      row[r.narrative] = r.n;
      row.total += r.n;
    }
    return [...map.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-30);
  }, [river, labels.join('|')]);
  const max = Math.max(...months.map((m) => m.total), 1);
  return (
    <>
      <div className="intel-river" role="img" aria-label="Monthly narrative-labelled fact-check volume">
        {months.map((m) => (
          <div className="intel-river-col" key={m.month} title={`${m.month}: ${fmtInt(m.total)} narrative labels`}>
            <div className="intel-river-stack" style={{ height: `${Math.max(3, (m.total / max) * 100)}%` }}>
              {labels.map((label, i) => m[label] ? (
                <span key={label} style={{
                  height: `${(m[label] / m.total) * 100}%`,
                  background: NARRATIVE_COLORS[i % NARRATIVE_COLORS.length],
                }} />
              ) : null)}
            </div>
            <small>{m.month.slice(2)}</small>
          </div>
        ))}
      </div>
      <div className="intel-legend">
        {labels.map((label, i) => (
          <span key={label}><i style={{ background: NARRATIVE_COLORS[i % NARRATIVE_COLORS.length] }} />{label}</span>
        ))}
      </div>
      <p className="intel-note">Multi-label keyword rules: one checked claim can carry several narrative labels, so the river counts labels, not unique claims. “Other / unclassified” is excluded from the stack and shown in the narrative table; it is a coverage limit, not a narrative.</p>
    </>
  );
}

function Network({ network }) {
  const nodes = (network?.nodes || []).slice(0, 12);
  const edges = (network?.edges || []).filter((e) =>
    nodes.some((n) => n.id === e.source) && nodes.some((n) => n.id === e.target)).slice(0, 36);
  const maxNode = Math.max(...nodes.map((n) => n.n), 1);
  const maxEdge = Math.max(...edges.map((e) => e.weight), 1);
  const pos = new Map(nodes.map((n, i) => {
    const angle = (i / Math.max(nodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
    return [n.id, { x: 320 + Math.cos(angle) * 235, y: 190 + Math.sin(angle) * 140 }];
  }));
  return (
    <>
      <svg className="intel-network" viewBox="0 0 640 380" role="img" aria-label="Narrative co-occurrence network">
        {edges.map((e, i) => {
          const a = pos.get(e.source), b = pos.get(e.target);
          return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
            stroke="var(--crimson)" strokeOpacity={0.12 + (e.weight / maxEdge) * 0.55}
            strokeWidth={0.7 + (e.weight / maxEdge) * 3.4} />;
        })}
        {nodes.map((n, i) => {
          const p = pos.get(n.id);
          const r = 7 + Math.sqrt(n.n / maxNode) * 17;
          return (
            <g key={n.id}>
              <circle cx={p.x} cy={p.y} r={r} fill={NARRATIVE_COLORS[i % NARRATIVE_COLORS.length]} stroke="var(--paper)" strokeWidth="2" />
              <text x={p.x} y={p.y + r + 13} textAnchor="middle">{n.id}</text>
            </g>
          );
        })}
      </svg>
      <p className="intel-note">{network?.note}</p>
    </>
  );
}

function HeatTable({ rows, rowKey, colKey, rowLabel, colLabel, limitRows = 12, limitCols = 8 }) {
  const rowNames = [...new Set(rows.map((r) => r[rowKey]))].slice(0, limitRows);
  const colTotals = {};
  for (const r of rows) colTotals[r[colKey]] = (colTotals[r[colKey]] || 0) + r.n;
  const colNames = Object.entries(colTotals).sort((a, b) => b[1] - a[1])
    .slice(0, limitCols).map(([k]) => k);
  const lookup = new Map(rows.map((r) => [`${r[rowKey]}|${r[colKey]}`, r.n]));
  const max = Math.max(...rows.map((r) => r.n), 1);
  return (
    <div className="intel-table-wrap">
      <table className="intel-table intel-heat">
        <thead><tr><th>{rowLabel}</th>{colNames.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>
          {rowNames.map((row) => (
            <tr key={row}>
              <th scope="row">{row}</th>
              {colNames.map((col) => {
                const n = lookup.get(`${row}|${col}`) || 0;
                return (
                  <td key={col} style={{ background: n ? `rgba(185,28,28,${0.08 + (n / max) * 0.72})` : undefined, color: n / max > 0.55 ? '#fff' : undefined }}>
                    {n ? fmtInt(n) : '—'}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="intel-note">{colLabel}</p>
    </div>
  );
}

function GenealogyCard({ cluster }) {
  const [open, setOpen] = useState(false);
  const [members, setMembers] = useState(null);
  const [error, setError] = useState(null);
  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (!next || members) return;
    try {
      const r = await fetch(`/api/v1/intelligence?view=genealogies&cluster_id=${encodeURIComponent(cluster.cluster_id)}&limit=100&key=${API_KEY}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'failed');
      setMembers(j.members || []);
    } catch (e) { setError(String(e.message || e)); }
  };
  return (
    <article className="intel-genealogy">
      <button className="intel-genealogy-head" onClick={toggle} aria-expanded={open}>
        <span>
          <b>{fmtInt(cluster.claim_count)} variants</b>
          <small>{cluster.first_checked || '—'} → {cluster.last_checked || '—'} · {cluster.checker_count} checkers · {cluster.country_count} countries · {cluster.language_count} languages</small>
        </span>
        <span className="intel-genealogy-toggle">{open ? '−' : '+'}</span>
      </button>
      <p>{cleanText(cluster.representative_text)}</p>
      <div className="intel-tags">
        {(cluster.narrative_labels || []).slice(0, 4).map((x) => <span key={x}>{x}</span>)}
        {cluster.disagreement ? <span className="danger">checker disagreement</span> : null}
        {cluster.max_gap_days >= 180 ? <span className="danger">{fmtInt(cluster.max_gap_days)}-day gap</span> : null}
        <span>{cluster.confidence?.replace(/_/g, ' ')}</span>
      </div>
      {open && (
        <div className="intel-members">
          {error ? <p className="intel-note">Could not load members: {error}</p> : null}
          {!members && !error ? <p className="intel-note">Loading checked variants…</p> : null}
          {(members || []).map((m) => (
            <div className="intel-member" key={m.claim_pk}>
              <div>
                <b>{m.source_date || 'undated'} · {m.verdict_source || 'unknown checker'}</b>
                <span>{m.verdict || 'no verdict'} · {m.country || 'unknown scope'} · {m.language || 'unknown language'} · similarity {Number(m.similarity).toFixed(2)}</span>
              </div>
              <p>{cleanText(m.claim_verbatim)}</p>
              <div className="intel-member-links">
                {m.source_url ? <a href={m.source_url} target="_blank" rel="noopener noreferrer">Fact-check ↗</a> : null}
                {m.post_url ? <a href={m.post_url} target="_blank" rel="noopener noreferrer">Appearance ↗</a> : null}
                <code title={m.evidence_hash}>{String(m.evidence_hash || '').slice(0, 12)}</code>
              </div>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

export default function Intelligence() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [genealogyTab, setGenealogyTab] = useState('largest');

  useEffect(() => {
    fetch('/api/intelligence', { headers: { accept: 'application/json' } })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.reason || `HTTP ${r.status}`);
        setData(j);
      })
      .catch((e) => setError(String(e.message || e)));
  }, []);

  if (error) {
    return (
      <section className="section" id="intelligence" style={{ paddingTop: 0 }}>
        <div className="shell"><div className="empty">Intelligence layer unavailable: {error}</div></div>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="section" id="intelligence" style={{ paddingTop: 0 }}>
        <div className="shell"><div className="loading">Building the intelligence picture…<div className="loading-bar" /></div></div>
      </section>
    );
  }

  const s = data.summary;
  const coverage = data.coverage;
  const india = data.india;
  const stateRows = (india.state_mentions || []).map((r) => ({
    state: r.state, year: r.year, n: r.n,
  }));
  const electionMax = Math.max(...(india.election_watch || []).map((r) => r.election_watch), 1);

  return (
    <section className="section anchor-target" id="intelligence" style={{ paddingTop: 0 }}>
      <div className="shell">
        <div className="sec-head">
          <div className="sec-kicker">Intelligence layer · {data.method_version}</div>
          <h2 className="sec-title">How a lie travels, mutates and returns</h2>
          <p className="sec-desc">
            Claim genealogies, narrative rules, claimant denominators, checker disagreement,
            India language/script coverage and evidence provenance across {fmtInt(s.total_claims)} checked claims.
            Derived labels are shown with their method and limits. We compile; we never adjudicate.
          </p>
        </div>

        <div className="intel-stat-strip">
          <div><b>{fmtInt(s.genealogy_clusters || 0)}</b><small>Claim families</small></div>
          <div><b>{fmtInt(s.genealogy_members || 0)}</b><small>Clustered variants</small></div>
          <div><b>{fmtInt(s.resurgent_clusters || 0)}</b><small>Returned after 180+ days</small></div>
          <div><b>{fmtInt(s.disagreement_clusters || 0)}</b><small>Checker-disagreement families</small></div>
          <div><b>{data.correction_latency?.median_days ?? '—'}</b><small>Median positive correction gap</small></div>
          <div><b>{pct(data.claimants.generic_or_anonymous_total, data.claimants.total)}</b><small>Generic / anonymous attribution</small></div>
        </div>

        <div className="intel-source-strip" aria-label="Ingestion source status">
          {(data.ingestion.sources || []).map((source) => (
            <div key={source.source}>
              <b>{source.display_name}</b>
              <span>{source.status.replace(/_/g, ' ')}</span>
              <small>{source.last_snapshot_tag || source.licence || ''}</small>
            </div>
          ))}
        </div>

        {data.alerts?.length ? (
          <Panel title="Alerts" sub="Resurgence, disagreement, election-watch movement and pending sources. Alerts are prompts to inspect exhibits, not findings of coordination." wide>
            <div className="intel-alerts">
              {data.alerts.slice(0, 12).map((a, i) => (
                <article key={i} className={`intel-alert ${a.severity}`}>
                  <span>{a.type.replace(/_/g, ' ')}</span>
                  <h4>{a.title}</h4>
                  <p>{a.detail}</p>
                  {a.representative_text ? <blockquote>{cleanText(a.representative_text)}</blockquote> : null}
                </article>
              ))}
            </div>
          </Panel>
        ) : null}

        <div className="intel-grid">
          <Panel title="Narrative river" sub="Monthly checked volume by transparent multi-label narrative rules." wide>
            <River river={data.river} narratives={data.narratives} />
          </Panel>

          <Panel title="Narrative clusters" sub="Rule-labelled themes with geography and checker spread. Top countries are ingest/checker scope.">
            <div className="intel-narratives">
              {data.narratives.map((n) => (
                <article key={n.label}>
                  <div><b>{n.label}</b><span>{fmtInt(n.n)}</span></div>
                  <small>{n.countries} countries · {n.checkers} checkers · {fmtInt(n.last_90d)} in last 90 days</small>
                  <p>{(n.top_countries || []).map((c) => `${c.country} ${fmtCompact(c.n)}`).join(' · ')}</p>
                </article>
              ))}
            </div>
          </Panel>

          <Panel title="Narrative network" sub="Co-occurrence on the same checked claim.">
            <Network network={data.network} />
          </Panel>

          <Panel title="Checker × verdict matrix" sub="Original checker verdicts grouped into comparable buckets. Bucketing is analysis; the source wording remains on each claim." wide>
            <HeatTable rows={data.checker_matrix} rowKey="checker" colKey="verdict_bucket"
              rowLabel="Checker" colLabel="Rows are the most-cited checkers. A checker’s mix reflects what it chose to check, not the truth rate of its country." />
          </Panel>
        </div>

        <Panel title="Claim genealogy explorer" sub="Probable claim families from exact fingerprints, appearance URLs and near-duplicate text. Open a family to inspect every checked variant, mutation, language, verdict and evidence hash." wide>
          <div className="intel-tabs" role="tablist" aria-label="Genealogy view">
            <button className={genealogyTab === 'largest' ? 'active' : ''} onClick={() => setGenealogyTab('largest')}>Largest families</button>
            <button className={genealogyTab === 'resurgent' ? 'active' : ''} onClick={() => setGenealogyTab('resurgent')}>Resurgent</button>
            <button className={genealogyTab === 'disagreement' ? 'active' : ''} onClick={() => setGenealogyTab('disagreement')}>Checker disagreement</button>
          </div>
          <div className="intel-genealogies">
            {(genealogyTab === 'largest' ? data.genealogies.largest
              : genealogyTab === 'resurgent' ? data.genealogies.resurgent
              : data.disagreement).slice(0, 16).map((cluster) => (
              <GenealogyCard key={cluster.cluster_id} cluster={cluster} />
            ))}
          </div>
        </Panel>

        <div className="intel-grid">
          <Panel title="Claimant attribution" sub={data.claimants.denominator_note} wide>
            <div className="intel-table-wrap">
              <table className="intel-table">
                <thead><tr>
                  <th>Claimant entity</th><th>Type</th><th>Checked</th><th>Share of all</th>
                  <th>Share of attributed</th><th>False/misleading among checked</th><th>Checkers</th><th>Span</th>
                </tr></thead>
                <tbody>
                  {data.claimants.top_named.slice(0, 24).map((c) => (
                    <tr key={c.entity_key}>
                      <th scope="row">{c.canonical_name}</th><td>{c.entity_type.replace(/_/g, ' ')}</td>
                      <td>{fmtInt(c.claim_count)}</td><td>{pct(c.claim_count, data.claimants.total)}</td>
                      <td>{pct(c.claim_count, data.claimants.attributed_total)}</td>
                      <td>{pct(c.false_or_misleading_count, c.claim_count)}</td>
                      <td>{c.checker_count}</td><td>{c.first_checked || '—'} → {c.last_checked || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="intel-note">
              Generic/anonymous rows: {fmtInt(data.claimants.generic_or_anonymous_total)} of {fmtInt(data.claimants.total)}.
              Named-entity resolution normalises names and tracked-figure aliases; fuzzy person merges are not made silently.
            </p>
          </Panel>

          <Panel title="India: script coverage" sub={`${fmtInt(india.total)} India-scope checked claims. Script is measured from claim text; language remains ambiguous where script is ambiguous.`}>
            <Bars rows={india.scripts.map((r) => ({ label: r.script, n: r.n }))} />
          </Panel>

          <Panel title="India: language evidence" sub="Language basis is stored per claim: source URL path, checker language, script, or ambiguous script.">
            <Bars rows={india.languages.slice(0, 16).map((r) => ({
              label: `${r.language} · ${r.language_basis.replace(/_/g, ' ')}`, n: r.n,
            }))} />
          </Panel>

          <Panel title="India checker × script" sub="Regional depth depends on ClaimReview markup from language editions; thin cells are coverage gaps, not absence of disinformation." wide>
            <HeatTable rows={india.checker_script} rowKey="checker" colKey="script"
              rowLabel="Checker" colLabel="Script measured from claim text. Devanagari may be Hindi, Marathi or Nepali; Bengali-Assamese script may be Bengali or Assamese." />
          </Panel>

          <Panel title="Indian state mentions" sub={india.state_mention_note} wide>
            <HeatTable rows={stateRows} rowKey="state" colKey="year"
              rowLabel="State mentioned" colLabel="Mention geography only. No private WhatsApp data, no inferred origin, no audience map."
              limitRows={18} limitCols={10} />
          </Panel>

          <Panel title="India election watch" sub="Monthly India-scope checks and the subset mentioning election institutions, voting technology, rolls, parties or named electoral actors.">
            <div className="intel-election">
              {(india.election_watch || []).slice(-24).map((r) => (
                <div key={r.month} title={`${r.month}: ${r.election_watch} election-watch of ${r.india_claims} India checks`}>
                  <span style={{ height: `${Math.max(3, (r.election_watch / electionMax) * 100)}%` }} />
                  <small>{r.month.slice(2)}</small>
                </div>
              ))}
            </div>
            <p className="intel-note">Mention spike ≠ prevalence. Checker attention rises around elections; denominators are in the API.</p>
          </Panel>

          <Panel title="PIB Fact Check — separated state source" sub={india.pib.note}>
            <div className="intel-pib">
              <b>{fmtInt(india.pib.rows_in_ledger)}</b>
              <span>state-official rows in Ledger</span>
              <p>{india.pib.status}</p>
            </div>
          </Panel>

          <Panel title="Coverage denominators" sub={coverage.note} wide>
            <div className="intel-coverage">
              {[
                ['Valid source date', coverage.with_valid_source_date],
                ['Topic tag', coverage.with_topic],
                ['Platform', coverage.with_platform],
                ['Original post URL', coverage.with_post_url],
                ['Archived URL', coverage.with_archive],
                ['Reach metric', coverage.with_views],
              ].map(([label, n]) => (
                <div key={label}>
                  <div><b>{label}</b><span>{fmtInt(n)} · {pct(n, coverage.total)}</span></div>
                  <span className="intel-coverage-track"><i style={{ width: pct(n, coverage.total) }} /></span>
                </div>
              ))}
            </div>
            <p className="intel-note">
              Correction latency: {fmtInt(data.correction_latency?.n || 0)} rows with usable claim/check dates;
              median {data.correction_latency?.median_days ?? '—'} days, p90 {data.correction_latency?.p90_days ?? '—'} days.
              Auto-ingested rows without a supplied claim date are excluded rather than counted as zero-day corrections.
            </p>
          </Panel>

          <Panel title="Evidence archive" sub={data.evidence.note} wide>
            <div className="intel-table-wrap">
              <table className="intel-table">
                <thead><tr><th>Capture status</th><th>Archive status</th><th>Rows</th><th>Content hashed</th><th>Reachable sample</th></tr></thead>
                <tbody>
                  {data.evidence.by_status.map((r, i) => (
                    <tr key={i}><th scope="row">{r.capture_status.replace(/_/g, ' ')}</th>
                      <td>{r.archive_status.replace(/_/g, ' ')}</td><td>{fmtInt(r.n)}</td>
                      <td>{fmtInt(r.content_hashed)}</td><td>{fmtInt(r.reachable_sample)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="intel-downloads">
              <a href={`/api/v1/snapshot?format=ndjson&gzip=1&key=${API_KEY}`}>Current corpus NDJSON.gz ↓</a>
              <a href={`/api/v1/snapshot?format=csv&gzip=1&key=${API_KEY}`}>Current corpus CSV.gz ↓</a>
              <a href={`/api/v1/snapshot?format=ndjson&gzip=1&country=India&key=${API_KEY}`}>India snapshot ↓</a>
              <a href="/dataset/all.ndjson.gz">Frozen historical snapshot ↓</a>
            </div>
            <p className="intel-note">Dataset CC BY-NC 4.0; ClaimReview-derived rows CC BY-NC-SA 4.0. Attribute the Ledger and cite each checker’s source URL.</p>
          </Panel>
        </div>

        <Panel title="Method, limits and what this does not prove" wide>
          <div className="intel-method">
            <p><b>Narratives:</b> {data.methodology.narrative_method}</p>
            <p><b>Genealogies:</b> {data.methodology.genealogy_method}</p>
            <p><b>Attribution:</b> {data.methodology.attribution_method}</p>
            <p><b>Language:</b> {data.methodology.language_method}</p>
            <p><b>Geography:</b> {data.methodology.geography_method}</p>
            <ul>{data.methodology.limitations.map((x) => <li key={x}>{x}</li>)}</ul>
          </div>
        </Panel>
      </div>
    </section>
  );
}
