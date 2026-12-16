/**
 * Name normalization for client identity matching.
 *
 * Two levels:
 *  - basicNormalize: case, whitespace, punctuation, "&" -> "and". Mirrors the SQL
 *    function normalize_name() and is used for uniqueness.
 *  - cleanClientName: removes things that are clearly *not* part of the client
 *    name (campaign month/year, HOT, product words, job numbers) but only when they
 *    appear as separate segments or as trailing/leading tokens. Words in the middle
 *    of a name are never removed, and protected phrases (e.g. "Hot Springs") are kept.
 */

export const MONTHS = [
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
];
const MONTH_ABBR = ["jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec"];

/**
 * Product / workflow words that are noise when they trail a client name. Configurable.
 * Kept deliberately conservative: words that often belong to real business names
 * ("Sales", "Service", "Motors", "Group") are NOT on this list.
 */
export const DEFAULT_NOISE_WORDS = [
  "hot", "rush", "urgent", "asap", "reprint", "revision", "rev", "resubmit", "copy", "duplicate",
  "dm", "direct", "mail", "mailer", "mailers", "postcard", "postcards", "letter", "letters", "flyer",
  "email", "emails", "eblast", "display", "ctv", "ott", "audio", "streaming", "retargeting",
  "social", "ppc", "sem", "seo", "digital", "conquest", "campaign", "campaigns", "order", "job",
  "promo", "creative", "proof", "proofs", "drop", "drops", "multicultural", "hispanic", "bdc",
  "q1", "q2", "q3", "q4", "eom", "mtd",
];

/** Phrases that contain a noise word but are legitimate parts of a name. */
export const DEFAULT_PROTECTED_PHRASES = [
  "hot springs", "direct auto", "mail order", "service center", "sales and service", "digital motors",
];

const STOPWORDS = new Set(["of", "the", "at", "and", "inc", "llc", "co", "corp", "ltd", "dealership", "auto", "automotive", "motors", "motor"]);

export function basicNormalize(input: string | null | undefined): string {
  return (input ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isYear(tok: string) {
  return /^(19|20)\d{2}$/.test(tok) || /^'?\d{2}$/.test(tok);
}
function isMonth(tok: string) {
  return MONTHS.includes(tok) || MONTH_ABBR.includes(tok);
}
function isJobId(tok: string) {
  // #12345, 12345, J-1234 style identifiers, numeric dates like 01/2027 (already split)
  return /^#?\d{3,}$/.test(tok) || /^[a-z]{1,3}\d{3,}$/.test(tok) || /^\d{1,2}$/.test(tok);
}

export interface CleanOptions {
  noiseWords?: string[];
  protectedPhrases?: string[];
}

export interface CleanResult {
  cleaned: string;            // display-cased cleaned name
  removed: string[];          // what was stripped, for evidence
  month?: { month: number; year?: number };
}

/** Split a task name into segments on common separators. */
function segments(name: string): string[] {
  return name
    .split(/\s+[-–—|:]\s+|\s*\|\s*|\s*[()[\]]\s*|\s+\/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tokenIsNoise(tok: string, noise: Set<string>) {
  const t = tok.toLowerCase().replace(/[^a-z0-9#']/g, "");
  if (!t) return true;
  return noise.has(t) || isMonth(t) || isYear(t) || isJobId(t);
}

export function cleanClientName(raw: string, opts: CleanOptions = {}): CleanResult {
  const noise = new Set(opts.noiseWords ?? DEFAULT_NOISE_WORDS);
  const protectedPhrases = (opts.protectedPhrases ?? DEFAULT_PROTECTED_PHRASES).map(basicNormalize);
  const removed: string[] = [];
  let month: CleanResult["month"];

  const detectMonth = (text: string) => {
    const lower = text.toLowerCase();
    const m = lower.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b[\s,.'-]*((?:19|20)?\d{2})?\b/);
    if (m && !month) {
      const idx = [...MONTHS].findIndex((mm) => mm.startsWith(m[1].slice(0, 3)));
      let year: number | undefined;
      if (m[2]) year = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
      month = { month: idx + 1, year };
    }
    const n = lower.match(/\b(0?[1-9]|1[0-2])[/.-]((?:19|20)\d{2}|\d{2})\b/);
    if (n && !month) month = { month: Number(n[1]), year: n[2].length === 2 ? 2000 + Number(n[2]) : Number(n[2]) };
  };

  detectMonth(raw);

  // 1. Drop whole segments made only of noise (e.g. "Horne Kia - January 2027 - HOT")
  const segs = segments(raw.replace(/\s+\d{1,2}\/\d{2,4}\b/g, (m) => ` - ${m.trim()}`));
  const kept: string[] = [];
  for (const seg of segs) {
    const toks = seg.split(/\s+/);
    const isProtected = protectedPhrases.some((p) => basicNormalize(seg).includes(p));
    if (!isProtected && toks.every((t) => tokenIsNoise(t, noise))) removed.push(seg);
    else kept.push(seg);
  }
  // If everything looked like noise, keep the first segment rather than return nothing.
  let primary = kept.length ? kept[0] : segs[0] ?? raw;
  for (const extra of kept.slice(1)) removed.push(extra); // secondary segments are evidence, not name

  // 2. Strip trailing and leading noise tokens from the primary segment, respecting protected phrases.
  const toks = primary.split(/\s+/);
  const protectedAt = (i: number) => {
    const norm = basicNormalize(toks.slice(i).join(" "));
    const normBefore = basicNormalize(toks.slice(0, i + 1).join(" "));
    return protectedPhrases.some((p) => norm.startsWith(p) || normBefore.endsWith(p));
  };
  let end = toks.length;
  while (end > 1 && tokenIsNoise(toks[end - 1], noise) && !protectedAt(end - 1)) {
    removed.push(toks[end - 1]);
    end--;
  }
  let start = 0;
  while (start < end - 1 && (isMonth(toks[start].toLowerCase()) || isYear(toks[start]) || /^#?\d{3,}$/.test(toks[start]))) {
    removed.push(toks[start]);
    start++;
  }
  primary = toks.slice(start, end).join(" ").replace(/[\s,.-]+$/, "");

  return { cleaned: tidyCase(primary), removed, month };
}

/** Title-case names that were typed in ALL CAPS; leave mixed case alone. */
export function tidyCase(name: string): string {
  if (name !== name.toUpperCase()) return name.trim();
  const keepUpper = new Set(["BMW", "GMC", "RAM", "VW", "USA", "CDJR", "CJDR", "LLC", "II", "III", "IV"]);
  return name
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (keepUpper.has(w.toUpperCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ")
    .trim();
}

/** Comparison key: normalized, with low-information words removed. */
export function comparisonKey(name: string): string {
  return basicNormalize(name)
    .split(" ")
    .filter((t) => t && !STOPWORDS.has(t))
    .join(" ");
}

export function extractDomain(input: string | null | undefined): string | undefined {
  if (!input) return undefined;
  const m = input.trim().toLowerCase().match(/(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)/);
  if (!m) return undefined;
  const host = m[1].replace(/\.$/, "");
  // Ignore generic platforms that do not identify a business
  if (/(^|\.)(asana\.com|google\.com|facebook\.com|dropbox\.com|box\.com|wetransfer\.com|gmail\.com|outlook\.com|yahoo\.com)$/.test(host)) return undefined;
  return host;
}

export const OEM_BRANDS: Record<string, string> = {
  acura: "Acura", alfa: "Alfa Romeo", audi: "Audi", bmw: "BMW", buick: "Buick", cadillac: "Cadillac",
  chevrolet: "Chevrolet", chevy: "Chevrolet", chrysler: "Chrysler", dodge: "Dodge", fiat: "Fiat", ford: "Ford",
  genesis: "Genesis", gmc: "GMC", honda: "Honda", hyundai: "Hyundai", infiniti: "Infiniti", jaguar: "Jaguar",
  jeep: "Jeep", kia: "Kia", land: "Land Rover", lexus: "Lexus", lincoln: "Lincoln", mazda: "Mazda",
  mercedes: "Mercedes-Benz", mini: "MINI", mitsubishi: "Mitsubishi", nissan: "Nissan", porsche: "Porsche",
  ram: "Ram", subaru: "Subaru", tesla: "Tesla", toyota: "Toyota", volkswagen: "Volkswagen", vw: "Volkswagen",
  volvo: "Volvo", cdjr: "Stellantis (CDJR)", cjdr: "Stellantis (CDJR)", harley: "Harley-Davidson",
  polaris: "Polaris", yamaha: "Yamaha", rivian: "Rivian", lucid: "Lucid", polestar: "Polestar",
};

/** Brands named in a client name, e.g. "Horne Kia" -> ["Kia"]. */
export function brandsInName(name: string): string[] {
  const out = new Set<string>();
  for (const tok of basicNormalize(name).split(" ")) if (OEM_BRANDS[tok]) out.add(OEM_BRANDS[tok]);
  return [...out];
}

export const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI",
  minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC",
  "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
  virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
  "puerto rico": "PR",
};

export function normalizeState(input: string | null | undefined): string | undefined {
  if (!input) return undefined;
  const s = basicNormalize(input);
  if (!s) return undefined;
  if (s.length === 2 && Object.values(US_STATES).includes(s.toUpperCase())) return s.toUpperCase();
  return US_STATES[s];
}

export function normalizeCity(input: string | null | undefined): string | undefined {
  const s = basicNormalize(input).replace(/\bst\b/g, "saint").replace(/\bft\b/g, "fort").replace(/\bmt\b/g, "mount");
  return s || undefined;
}
