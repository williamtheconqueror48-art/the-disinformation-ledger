// Shared, deterministic intelligence helpers.
//
// The Ledger compiles third-party fact-checks; it never adjudicates. Every
// derived field produced here is therefore labelled by method and confidence
// in the database/API. Narrative labels are transparent keyword rules, not a
// claim that an embedding model discovered latent topics. Language is only
// named where the evidence supports it; script alone is reported as script.

import crypto from "node:crypto";

export const INTELLIGENCE_METHOD_VERSION = "ledger-intelligence-1.1.0";

export const LEDGER_COUNTRIES = new Set([
  "United States", "India", "India (Media)", "Poland", "United Kingdom",
  "Spain", "Russia", "Israel", "China", "Germany", "Iran", "France",
  "North Korea", "Italy",
]);

export const GENERIC_ACTOR_PATTERNS = [
  [/^(unattributed|unknown|anonymous|viral|no attribution)/i, "Unattributed / viral", "anonymous"],
  [/^(social media|social-media|online users?|internet users?)/i, "Social media users", "platform_generic"],
  [/^(facebook|fb)( users?| posts?| pages?| handles?)?([,. ]|$)/i, "Facebook users/posts", "platform_generic"],
  [/^(x|twitter)( users?| posts?| handles?)?([,. ]|$)/i, "X/Twitter users/posts", "platform_generic"],
  [/^instagram( users?| posts?| handles?)?/i, "Instagram users/posts", "platform_generic"],
  [/^tiktok( users?| posts?| handles?)?/i, "TikTok users/posts", "platform_generic"],
  [/^youtube( users?| posts?| channels?)?/i, "YouTube users/channels", "platform_generic"],
  [/^whats ?app( users?| forwards?| messages?)?/i, "WhatsApp-attributed public claims", "platform_generic"],
  [/^tipline users?/i, "Tipline users", "anonymous"],
  [/^(viral )?(image|video|photo|post|message|forward)s?$/i, "Viral media/post", "anonymous"],
  [/^chain e-?mails?/i, "Chain email", "anonymous"],
  [/^bloggers?/i, "Bloggers", "platform_generic"],
  [/^(multiple|various|several) (sources|users|accounts|posts)/i, "Multiple unattributed sources", "anonymous"],
];

const DOMAIN_ACTOR = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

export function canonicalUrl(value) {
  if (!value) return null;
  try {
    const decoded = String(value).trim()
      .replace(/&#0*38;|&amp;/gi, "&")
      .replace(/&#0*39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"');
    const u = new URL(decoded);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.protocol = "https:";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$|source$)/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    u.pathname = u.pathname.replace(/\/{2,}/g, "/");
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/$/, "");
    return u.toString();
  } catch {
    return null;
  }
}

export function sourceDomain(value) {
  const c = canonicalUrl(value);
  if (!c) return null;
  try { return new URL(c).hostname; } catch { return null; }
}

export function normalizeText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " url ")
    .replace(/&(?:#\d+|#x[0-9a-f]+|[a-z]+);/gi, " ")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is",
  "are", "was", "were", "be", "been", "this", "that", "it", "as", "at", "by",
  "from", "has", "have", "had", "not", "no", "yes", "shows", "show", "video",
  "image", "photo", "viral", "claim", "claims", "fact", "check", "said", "says",
  "hai", "hain", "ka", "ki", "ke", "mein", "aur", "nahi", "yeh", "yah", "is",
]);

export function tokens(value) {
  return normalizeText(value)
    .split(" ")
    .filter((t) => t.length >= 2 && !STOP.has(t));
}

export function shingles(value, size = 3) {
  const t = tokens(value);
  if (!t.length) return [];
  if (t.length < size) return [t.join(" ")];
  const out = [];
  for (let i = 0; i <= t.length - size; i++) out.push(t.slice(i, i + size).join(" "));
  return [...new Set(out)];
}

export function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

export function fingerprint(value) {
  return sha256(normalizeText(value));
}

function hash32(value, seed = 0) {
  let h = 2166136261 ^ seed;
  const s = String(value);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function minhashBandsFromShingles(grams, hashes = 32, bands = 16) {
  if (!grams?.length) return [];
  const mins = Array(hashes).fill(0xffffffff);
  for (const gram of grams) {
    for (let i = 0; i < hashes; i++) {
      const h = hash32(gram, i * 2654435761);
      if (h < mins[i]) mins[i] = h;
    }
  }
  const per = hashes / bands;
  const out = [];
  for (let b = 0; b < bands; b++) {
    out.push(`${b}:${mins.slice(b * per, (b + 1) * per).join("-")}`);
  }
  return out;
}

export function minhashBands(value, hashes = 32, bands = 16) {
  return minhashBandsFromShingles(shingles(value), hashes, bands);
}

export function jaccard(a, b) {
  const A = new Set(a), B = new Set(b);
  if (!A.size && !B.size) return 1;
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

export function verdictBucket(verdict, normalizedLabel = "") {
  const n = String(normalizedLabel || "").toLowerCase();
  if (n === "non_credible" || n === "not_credible") return "False / non-credible";
  if (n === "mostly_non_credible") return "Misleading / partial";
  if (n === "uncertain" || n === "not_verifiable") return "Uncertain / unverifiable";
  if (n === "mostly_credible") return "Mostly credible";
  if (n === "credible") return "Credible";
  const v = String(verdict || "").toLowerCase().trim();
  if (!v || /unverified|no published|no verdict|pending/.test(v)) return "Unverified / pending";
  if (/pants on fire|fabricat|hoax|baseless|four pinocchio|full flop/.test(v)) return "False / non-credible";
  if (/mostly true|mostly correct|correct attribution|^true$|^correct$|accurate/.test(v)) return "Credible";
  if (/half|mostly false|mislead|needs context|exaggerat|partly|partial|unsubstantiat|unsupported|distort|old video|old image|outdated|missing context/.test(v)) return "Misleading / partial";
  if (/false|fake|incorrect|inaccurate|untrue|debunk|falso|fałsz|faux|falsch/.test(v)) return "False / non-credible";
  if (/uncertain|unproven|not verifiable|no evidence/.test(v)) return "Uncertain / unverifiable";
  if (/satire/.test(v)) return "Satire";
  return "Other rating";
}

const SCRIPT_RANGES = [
  ["Devanagari", /[\u0900-\u097F]/g],
  ["Bengali-Assamese", /[\u0980-\u09FF]/g],
  ["Gurmukhi", /[\u0A00-\u0A7F]/g],
  ["Gujarati", /[\u0A80-\u0AFF]/g],
  ["Odia", /[\u0B00-\u0B7F]/g],
  ["Tamil", /[\u0B80-\u0BFF]/g],
  ["Telugu", /[\u0C00-\u0C7F]/g],
  ["Kannada", /[\u0C80-\u0CFF]/g],
  ["Malayalam", /[\u0D00-\u0D7F]/g],
  ["Sinhala", /[\u0D80-\u0DFF]/g],
  ["Arabic", /[\u0600-\u06FF]/g],
  ["Hebrew", /[\u0590-\u05FF]/g],
  ["Cyrillic", /[\u0400-\u04FF]/g],
  ["Greek", /[\u0370-\u03FF]/g],
  ["Han", /[\u4E00-\u9FFF]/g],
  ["Hiragana", /[\u3040-\u309F]/g],
  ["Katakana", /[\u30A0-\u30FF]/g],
  ["Hangul", /[\uAC00-\uD7AF]/g],
  ["Latin", /[A-Za-zÀ-ÖØ-öø-ÿĀ-ž]/g],
];

export function scriptProfile(value) {
  const text = String(value || "");
  const counts = {};
  let total = 0;
  for (const [name, re] of SCRIPT_RANGES) {
    const n = (text.match(re) || []).length;
    if (n) { counts[name] = n; total += n; }
  }
  const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return {
    script: ranked[0]?.[0] || "Unknown",
    script_share: total ? Number((ranked[0][1] / total).toFixed(4)) : 0,
    scripts: counts,
  };
}

const URL_LANGUAGE = [
  [/\/(hindi|hin)\//i, "Hindi"], [/\/(tamil|tam)\//i, "Tamil"],
  [/\/(telugu|tel)\//i, "Telugu"], [/\/(malayalam|mal)\//i, "Malayalam"],
  [/\/(kannada|kan)\//i, "Kannada"], [/\/(bengali|bangla|ben)\//i, "Bengali"],
  [/\/(assamese|asm)\//i, "Assamese"], [/\/(punjabi|pan)\//i, "Punjabi"],
  [/\/(gujarati|guj)\//i, "Gujarati"], [/\/(odia|oriya|ori)\//i, "Odia"],
  [/\/(marathi|mar)\//i, "Marathi"], [/\/(urdu|urd)\//i, "Urdu"],
  [/\/(sinhala|sin)\//i, "Sinhala"],
];

const SCRIPT_LANGUAGE = {
  Gurmukhi: "Punjabi", Gujarati: "Gujarati", Odia: "Odia", Tamil: "Tamil",
  Telugu: "Telugu", Kannada: "Kannada", Malayalam: "Malayalam", Sinhala: "Sinhala",
  Hebrew: "Hebrew", Greek: "Greek", Hangul: "Korean",
};

const LATIN_LANGUAGE_STOPWORDS = [
  ["English", ["the","and","of","to","in","is","are","was","were","for","with","that","this","from","has","have","not","said","shows","video","image"]],
  ["Hindi (Latin transliteration)", ["hai","hain","ka","ki","ke","mein","aur","nahi","yeh","yah","kya","bhi","tha","thi","kar","raha","rahi"]],
  ["Spanish", ["el","la","los","las","de","en","que","una","un","por","con","para","del","se","es","video","imagen"]],
  ["Polish", ["i","w","nie","się","na","z","do","że","jak","po","od","za","jest","są","film","zdjęcie"]],
  ["French", ["le","la","les","de","des","en","que","une","un","pour","avec","est","dans","sur","vidéo","image"]],
  ["German", ["der","die","das","und","in","ist","ein","eine","mit","für","von","den","sich","nicht","video","bild"]],
];

function latinLanguage(text) {
  const words = normalizeText(text).split(" ").filter(Boolean);
  if (words.length < 4) return null;
  const set = new Set(words);
  let best = null;
  for (const [language, stops] of LATIN_LANGUAGE_STOPWORDS) {
    const hits = stops.filter((w) => set.has(normalizeText(w))).length;
    if (!best || hits > best.hits) best = { language, hits };
  }
  return best && best.hits >= 3 ? best.language : null;
}

export function languageProfile(row) {
  const profile = scriptProfile(row.claim_verbatim || row.claim || "");
  const url = `${row.source_url || ""} ${row.post_url || ""}`;
  for (const [re, lang] of URL_LANGUAGE) {
    if (re.test(url)) return { ...profile, language: lang, language_basis: "source_url_path" };
  }
  const checkerLanguage = row.checker_language || row.language || null;
  if (checkerLanguage && profile.script !== "Latin") {
    return { ...profile, language: checkerLanguage, language_basis: "checker_language+script" };
  }
  if (SCRIPT_LANGUAGE[profile.script] && profile.script_share >= 0.35) {
    return { ...profile, language: SCRIPT_LANGUAGE[profile.script], language_basis: "script" };
  }
  if (profile.script === "Devanagari") return { ...profile, language: checkerLanguage || "Hindi/Marathi/Nepali (Devanagari)", language_basis: checkerLanguage ? "checker_language+script" : "script_ambiguous" };
  if (profile.script === "Bengali-Assamese") return { ...profile, language: checkerLanguage || "Bengali/Assamese", language_basis: checkerLanguage ? "checker_language+script" : "script_ambiguous" };
  if (profile.script === "Arabic") return { ...profile, language: checkerLanguage || "Urdu/Arabic/Persian (Arabic script)", language_basis: checkerLanguage ? "checker_language+script" : "script_ambiguous" };
  if (checkerLanguage) return { ...profile, language: checkerLanguage, language_basis: "checker_language" };
  if (profile.script === "Latin") {
    const identified = latinLanguage(row.claim_verbatim || row.claim || "");
    if (identified) return { ...profile, language: identified, language_basis: "text_stopwords" };
  }
  return { ...profile, language: "Unknown", language_basis: "unknown" };
}

export const NARRATIVES = [
  ["Elections & voting", ["election", "vote", "voter", "ballot", "polling", "evm", "vvpat", "electoral", "candidate", "campaign", "booth", "sir", "voter list", "president", "prime minister", "parliament", "minister", "government", "opposition", "rally", "elecciones", "votar", "votaron", "wybory", "głosowanie", "élection", "wahl", "चुनाव आयोग", "रैली", "भाजपा", "कांग्रेस", "चुनाव", "मतदान", "मतदाता"]],
  ["Communal & religious identity", ["muslim", "hindu", "christian", "sikh", "mosque", "temple", "church", "communal", "jihad", "conversion", "cow", "beef", "pope", "priest", "religion", "religious", "musulmanes", "musulman", "muzułmanie", "kościół", "meczet", "धर्म", "गाय", "मुस्लिम", "हिंदू", "मंदिर", "मस्जिद"]],
  ["Health & medicine", ["vaccine", "covid", "virus", "cancer", "doctor", "hospital", "medicine", "disease", "health", "ayurveda", "graphene", "hiv", "abortion", "pregnant", "mask", "lockdown", "szczepionki", "covid-19", "vacuna", "salud", "impfung", "vaccin", "दवा", "मरीज", "टीका", "वैक्सीन", "बीमारी", "अस्पताल"]],
  ["War, borders & security", ["war", "army", "soldier", "border", "missile", "attack", "terror", "military", "china", "pakistan", "ukraine", "russia", "israel", "gaza", "soldiers", "troops", "bomb", "bombing", "drone", "aircraft", "navy", "żołnierzy", "wojsko", "granicy", "ukrainie", "rosji", "bombardear", "aviones", "सैनिकों", "युद्ध", "सेना", "सैनिक", "सीमा", "हमला"]],
  ["Immigration & citizenship", ["immigrant", "immigration", "migrant", "refugee", "citizenship", "deport", "border wall", "asylum", "inmigrantes", "immigrants", "uchodźcy", "migranci", "flüchtlinge", "réfugiés", "घुसपैठ", "शरणार्थी", "नागरिकता"]],
  ["Climate & disasters", ["climate", "flood", "earthquake", "cyclone", "landslide", "fire", "drought", "temperature", "tsunami", "terremoto", "inundación", "huracán", "powódź", "trzęsienie", "upały", "ocieplenia", "séisme", "inondation", "hochwasser", "चक्रवात", "भूकंप", "बाढ़", "भूकंप", "आग", "तूफान"]],
  ["Economy, jobs & welfare", ["jobs", "unemployment", "inflation", "price", "tax", "gst", "subsidy", "pension", "ration", "economy", "gdp", "bank", "allowance", "salary", "wages", "prices", "market", "trade", "tariff", "vat", "zarobków", "podatek", "economía", "comercio", "turismo", "precio", "नौकरी", "बेरोजगारी", "रोजगार", "महंगाई", "टैक्स", "पेंशन"]],
  ["Crime & public order", ["murder", "rape", "police", "arrest", "crime", "killed", "encounter", "riot", "protest", "assassinated", "assassination", "death", "died", "vandals", "damaged", "śmierć", "zabójstwo", "asesinato", "muerte", "मौत", "मृत्यु", "हत्या", "पुलिस", "गिरफ्तार", "प्रदर्शन"]],
  ["Synthetic & manipulated media", ["ai-generated", "deepfake", "doctored", "edited video", "old video", "old image", "morphed", "photoshopped", "ai video", "ai image", "artificial intelligence", "generated image", "generated video", "fake image", "fake video", "manipulated", "out of context", "miscaptioned", "एआई वीडियो", "पुरानी तस्वीर", "पुराना वीडियो", "एआई"]],
  ["History, nation & identity", ["history", "ancient", "freedom fighter", "constitution", "national anthem", "flag", "independence", "partition", "statue of liberty", "lincoln memorial", "national flag", "tiranga", "तिरंगा", "राष्ट्रीय ध्वज", "इतिहास", "संविधान", "झंडा"]],
  ["Celebrity, sport & entertainment", ["cricket", "actor", "actress", "film", "movie", "football", "olympic", "celebrity", "footballer", "world cup", "mundial", "futbolista", "cristiano ronaldo", "salman khan", "फुटबॉल", "विश्व कप", "क्रिकेट", "अभिनेता", "फिल्म"]],
  ["Conspiracy & hidden control", ["conspiracy", "secret", "hidden", "globalist", "microchip", "5g", "chemtrail", "satanic", "illuminati", "satanic ritual", "mind control", "weather control", "haarp", "adrenochrome", "साजिश", "गुप्त"]],
];

const TOPIC_TO_NARRATIVE = [
  [/election|voter|fraud/i, "Elections & voting"],
  [/communal|muslim|religion|race/i, "Communal & religious identity"],
  [/health|covid|vaccine/i, "Health & medicine"],
  [/conflict|war|military|ukraine|bucha|mh17|skripal|mariupol|taiwan|nato/i, "War, borders & security"],
  [/immigration/i, "Immigration & citizenship"],
  [/climate/i, "Climate & disasters"],
  [/economy|trade|welfare/i, "Economy, jobs & welfare"],
  [/crime|riot/i, "Crime & public order"],
  [/synthetic|doctored|old-video|fabricated/i, "Synthetic & manipulated media"],
  [/history/i, "History, nation & identity"],
  [/conspiracy|demographics/i, "Conspiracy & hidden control"],
];

export function narrativeProfile(row) {
  const text = ` ${normalizeText(`${row.claim_verbatim || row.claim || ""} ${row.topic_tag || ""}`)} `;
  const labels = new Set();
  const terms = {};
  for (const [label, words] of NARRATIVES) {
    const hits = words.filter((w) => {
      const n = normalizeText(w);
      return n && (text.includes(` ${n} `) || text.includes(` ${n}`));
    });
    if (hits.length) { labels.add(label); terms[label] = hits.slice(0, 8); }
  }
  for (const [re, label] of TOPIC_TO_NARRATIVE) {
    if (re.test(row.topic_tag || "")) {
      labels.add(label);
      terms[label] = [...new Set([...(terms[label] || []), `topic:${row.topic_tag}`])];
    }
  }
  if (!labels.size) labels.add("Other / unclassified");
  return { labels: [...labels], terms };
}

export const INDIA_STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa",
  "Gujarat", "Haryana", "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala",
  "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland",
  "Odisha", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura",
  "Uttar Pradesh", "Uttarakhand", "West Bengal", "Delhi", "Jammu and Kashmir",
  "Ladakh", "Puducherry", "Chandigarh", "Andaman and Nicobar", "Lakshadweep",
];

export function indiaMentions(row) {
  const text = ` ${normalizeText(row.claim_verbatim || row.claim || "")} `;
  return INDIA_STATES.filter((s) => text.includes(` ${normalizeText(s)} `) || text.includes(` ${normalizeText(s)}`));
}

export const ELECTION_WATCH_TERMS = [
  "election commission", "eci", "evm", "vvpat", "voter list", "electoral roll",
  "special intensive revision", "sir", "polling booth", "booth level officer",
  "model code of conduct", "candidate", "nomination", "counting day",
  "bjp", "congress", "aap", "tmc", "dmk", "aiadmk", "samajwadi", "bsp", "rjd",
  "jdu", "shiv sena", "ncp", "brs", "ysrcp", "tdp", "narendra modi",
  "rahul gandhi", "amit shah", "arvind kejriwal", "mamata banerjee",
  "mk stalin", "yogi adityanath", "चुनाव आयोग", "मतदाता सूची", "ईवीएम",
];

export function electionTerms(row) {
  const text = ` ${normalizeText(row.claim_verbatim || row.claim || "")} `;
  return ELECTION_WATCH_TERMS.filter((t) => {
    const n = normalizeText(t);
    return text.includes(` ${n} `) || text.includes(` ${n}`);
  });
}

export function canonicalActor(actor, category = "", figureAliases = new Map(), verdictSource = "") {
  const raw = String(actor || "").trim().replace(/\s+/g, " ");
  if (!raw) return { name: "Unattributed / viral", key: "unattributed-viral", type: "anonymous", confidence: "generic" };
  for (const [re, name, type] of GENERIC_ACTOR_PATTERNS) {
    if (re.test(raw)) return { name, key: normalizeText(name).replace(/ /g, "-"), type, confidence: "generic" };
  }
  const normalizedActor = normalizeText(raw);
  if (/^(wiele|różne|rozne) (źródeł|zrodel|źródła|zrodla)$/i.test(raw) ||
      /^(multiple|various|several) sources$/i.test(raw)) {
    return { name: "Multiple unattributed sources", key: "multiple-unattributed-sources", type: "anonymous", confidence: "generic_multilingual" };
  }
  const platforms = [
    ["facebook", "Facebook users/posts"], ["instagram", "Instagram users/posts"],
    ["tiktok", "TikTok users/posts"], ["youtube", "YouTube users/channels"],
    ["twitter", "X/Twitter users/posts"], ["threads", "Threads users/posts"],
    ["whatsapp", "WhatsApp-attributed public claims"], ["reddit", "Reddit users/posts"],
    ["imgur", "Imgur users/posts"],
  ].filter(([needle]) => normalizedActor.includes(needle));
  const genericDescriptor = /(user|users|post|posts|page|pages|handle|handles|account|accounts|użytkownik|użytkownicy|uzytkownik|uzytkownicy|wpis|usuario|usuarios|publicación|publicacion|no longer available|video|image|photo|on|na|de|en|i|and|,)/i.test(raw);
  if (platforms.length && genericDescriptor) {
    const name = platforms.length > 1 ? "Multiple platform users/posts" : platforms[0][1];
    return { name, key: normalizeText(name).replace(/ /g, "-"), type: "platform_generic", confidence: "generic_platform" };
  }
  if (verdictSource && normalizedActor && normalizedActor === normalizeText(verdictSource)) {
    return { name: raw, key: normalizedActor.replace(/ /g, "-"), type: "organisation", confidence: "checker_named_as_actor" };
  }
  const alias = figureAliases.get(normalizeText(raw));
  if (alias) return { name: alias, key: normalizeText(alias).replace(/ /g, "-"), type: "tracked_figure", confidence: "figure_alias" };
  if (DOMAIN_ACTOR.test(raw)) {
    return { name: raw.toLowerCase(), key: `domain-${raw.toLowerCase()}`, type: "domain", confidence: "normalized" };
  }
  const clean = raw.replace(/[.\s]+$/, "");
  const type = /party|ministry|government|commission|police|army|news|times|post|channel|media|foundation|institute|university/i.test(clean)
    ? "organisation" : (/account|handle|page|user/i.test(clean) ? "account" : "named_actor");
  return {
    name: clean,
    key: normalizeText(clean).replace(/ /g, "-") || "unknown",
    type,
    confidence: category ? "normalized_with_category" : "normalized",
  };
}

export function validDate(value) {
  const s = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  const y = Number(s.slice(0, 4));
  if (y < 1990 || y > 2100) return null;
  return s;
}

export function correctionLatency(row) {
  const claimed = validDate(row.date_claimed);
  const checked = validDate(row.source_date);
  if (!claimed || !checked) return { days: null, basis: "missing_or_invalid_date" };
  const days = Math.round((Date.parse(checked) - Date.parse(claimed)) / 86400000);
  if (days < 0 || days > 36500) return { days: null, basis: "implausible_date_order" };
  if (days === 0) {
    return {
      days: null,
      basis: String(row.ingest_method || "").startsWith("auto-")
        ? "claim_date_not_supplied_by_ingest"
        : "claim_date_not_distinct_from_check_date",
    };
  }
  return { days, basis: "positive_source_date_minus_date_claimed" };
}

export function evidenceHash(row) {
  const canonical = {
    claim_id: row.claim_id || null,
    date_claimed: row.date_claimed || null,
    actor: row.actor || null,
    country: row.country || null,
    claim_verbatim: row.claim_verbatim || row.claim || null,
    verdict: row.verdict || null,
    verdict_source: row.verdict_source || null,
    source_url: canonicalUrl(row.source_url),
    source_date: row.source_date || null,
    post_url: canonicalUrl(row.post_url),
    archived_url: canonicalUrl(row.archived_url),
    ingest_method: row.ingest_method || null,
  };
  return sha256(JSON.stringify(canonical));
}

export function enrichClaim(row, figureAliases = new Map()) {
  const lang = languageProfile(row);
  const narrative = narrativeProfile(row);
  const actor = canonicalActor(row.actor, row.actor_category, figureAliases, row.verdict_source);
  const latency = correctionLatency(row);
  const normalized = normalizeText(row.claim_verbatim || row.claim || "");
  return {
    fingerprint: sha256(normalized),
    normalized_text: normalized,
    token_count: tokens(row.claim_verbatim || row.claim || "").length,
    shingles: shingles(row.claim_verbatim || row.claim || ""),
    bands: minhashBands(row.claim_verbatim || row.claim || ""),
    narrative_labels: narrative.labels,
    narrative_terms: narrative.terms,
    actor_entity_key: actor.key,
    actor_entity_name: actor.name,
    actor_entity_type: actor.type,
    attribution_confidence: actor.confidence,
    language: lang.language,
    language_basis: lang.language_basis,
    script: lang.script,
    script_share: lang.script_share,
    state_mentions: indiaMentions(row),
    election_terms: electionTerms(row),
    verdict_bucket: verdictBucket(row.verdict, row.normalized_label),
    latency_days: latency.days,
    latency_basis: latency.basis,
    evidence_hash: evidenceHash(row),
    method_version: INTELLIGENCE_METHOD_VERSION,
  };
}
