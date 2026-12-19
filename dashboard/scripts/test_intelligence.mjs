#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  canonicalUrl, verdictBucket, languageProfile, narrativeProfile,
  canonicalActor, correctionLatency, enrichClaim, jaccard, shingles,
} from "../api/_intelligence.js";
import {
  mapClaimReviewRecord, normalizedLabel, JsonArrayObjectScanner,
  parseZipCentralDirectory,
} from "../api/_claimreview.js";

assert.equal(
  canonicalUrl("http://www.example.com/a/?utm_source=x&b=1#frag"),
  "https://example.com/a?b=1",
);
assert.equal(verdictBucket("Pants on Fire"), "False / non-credible");
assert.equal(verdictBucket("", "not_credible"), "False / non-credible");
assert.equal(verdictBucket("Needs context"), "Misleading / partial");

const devanagari = languageProfile({
  claim_verbatim: "यह दावा चुनाव के बारे में है",
  source_url: "https://example.com/check",
});
assert.equal(devanagari.script, "Devanagari");
assert.match(devanagari.language, /Hindi\/Marathi\/Nepali/);
assert.equal(devanagari.language_basis, "script_ambiguous");

const tamil = languageProfile({
  claim_verbatim: "இந்த கூற்று தேர்தல் பற்றியது",
  source_url: "https://example.com/tamil/check",
});
assert.equal(tamil.language, "Tamil");
assert.equal(tamil.language_basis, "source_url_path");

assert.equal(
  canonicalUrl("https://www.facebook.com/watch/?ref=search&#038;v=123&#038;q=test"),
  "https://facebook.com/watch?v=123&q=test",
);
const english = languageProfile({
  claim_verbatim: "The video shows the president speaking with officials in the capital",
  source_url: "https://example.com/check",
});
assert.equal(english.language, "English");
assert.equal(english.language_basis, "text_stopwords");
const narrative = narrativeProfile({
  claim_verbatim: "EVM voter list claim spreads during election",
  topic_tag: null,
});
assert.ok(narrative.labels.includes("Elections & voting"));
assert.ok(narrative.terms["Elections & voting"].length > 0);

assert.equal(canonicalActor("Facebook posts").type, "platform_generic");
assert.equal(canonicalActor("Unattributed / viral").type, "anonymous");
const aliases = new Map([["modi", "Narendra Modi"]]);
assert.equal(canonicalActor("Modi", "", aliases).name, "Narendra Modi");
assert.equal(canonicalActor("example.com").type, "domain");
assert.equal(canonicalActor("Użytkownik Facebooka").type, "platform_generic");
assert.equal(canonicalActor("post na Facebooku").type, "platform_generic");
assert.equal(canonicalActor("Wiele źródeł").type, "anonymous");
assert.equal(canonicalActor("Threads posts").type, "platform_generic");
assert.equal(canonicalActor("Truth or Fiction", "", new Map(), "Truth or Fiction").type, "organisation");

assert.equal(correctionLatency({
  date_claimed: "2026-01-01", source_date: "2026-01-11",
  ingest_method: "historical",
}).days, 10);
assert.equal(correctionLatency({
  date_claimed: "2026-01-01", source_date: "2026-01-01",
  ingest_method: "auto-claimreview",
}).days, null);
assert.equal(correctionLatency({
  date_claimed: "2026-01-01", source_date: "2026-01-01",
  ingest_method: "historical",
}).basis, "claim_date_not_distinct_from_check_date");

const enriched = enrichClaim({
  claim_id: "x", actor: "Social Media Users", country: "India",
  claim_verbatim: "Old video of EVM polling booth in Uttar Pradesh",
  verdict: "False", verdict_source: "Alt News",
  source_url: "https://example.com/check?utm_source=x",
  source_date: "2026-01-02", date_claimed: "2026-01-01",
  ingest_method: "historical",
});
assert.ok(enriched.narrative_labels.includes("Elections & voting"));
assert.ok(enriched.state_mentions.includes("Uttar Pradesh"));
assert.equal(enriched.actor_entity_type, "platform_generic");
assert.equal(enriched.evidence_hash.length, 64);
assert.ok(jaccard(shingles("one two three four"), shingles("one two three four")) === 1);

assert.equal(normalizedLabel("not_credible"), "non_credible");
assert.equal(normalizedLabel("not_verifiable"), "uncertain");

const mapped = mapClaimReviewRecord({
  claim_text: ["short", "a longer claim about a court case"],
  label: "not_credible",
  review_url: "https://pib.gov.in/factcheck/1?utm_source=x",
  fact_checker: {
    name: "PIB Fact Check", country: "India", language: "English",
    domain: "pib.gov.in", ifcn_url: null,
  },
  appearances: ["https://example.org/post"],
  reviews: [{
    label: "not_credible", original_label: "False",
    date_published: "2026-12-18",
  }],
}, { snapshotTag: "2026_12_18", retrievedAt: "2026-12-19T00:00:00Z" });
assert.equal(mapped.date_claimed, null);
assert.equal(mapped.source_type, "state_official");
assert.equal(mapped.claim_status, "pending_review");
assert.equal(mapped.verdict, null);
assert.equal(mapped.country_basis, "checker_country");
assert.equal(mapped.provenance.licence, "CC BY-NC-SA 4.0");

const scanner = new JsonArrayObjectScanner();
const payload = JSON.stringify([
  { a: "brace } and quote \\\" inside", nested: { b: [1, 2, { c: "x" }] } },
  { d: "second" },
]);
let objects = [];
for (let i = 0; i < payload.length; i += 7) {
  objects.push(...scanner.push(payload.slice(i, i + 7)));
}
assert.equal(objects.length, 2);
assert.equal(JSON.parse(objects[0]).nested.b[2].c, "x");

// Minimal synthetic central directory: one stored entry + EOCD.
const name = Buffer.from("2026_12_18/claim_reviews.json");
const central = Buffer.alloc(46 + name.length);
central.writeUInt32LE(0x02014b50, 0);
central.writeUInt16LE(8, 10);
central.writeUInt32LE(123, 20);
central.writeUInt32LE(456, 24);
central.writeUInt16LE(name.length, 28);
central.writeUInt32LE(999, 42);
name.copy(central, 46);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(1, 10);
eocd.writeUInt32LE(central.length, 12);
eocd.writeUInt32LE(1000, 16);
const tail = Buffer.concat([central, eocd]);
const entries = parseZipCentralDirectory(tail, 1000 + tail.length);
assert.equal(entries.length, 1);
assert.equal(entries[0].name, "2026_12_18/claim_reviews.json");
assert.equal(entries[0].compressedSize, 123);
assert.equal(entries[0].localOffset, 999);

console.log("intelligence tests passed");
