import { prisma } from "./db";
import { queryItems, type ItemMatch, type ResultGroup } from "./search";

/**
 * AI layer for free-text queries (e.g. "jogurtitops fooliumkaanega").
 * The database search finds candidate rows; Claude only chooses among those rows
 * (or splits a multi-material item into parts). It never invents a category:
 * if no candidate fits, it answers that the item is not covered by the guide.
 */

const API_URL = "https://api.anthropic.com/v1/messages";
const MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5";
const TIMEOUT_MS = 15_000;
const MAX_CANDIDATES = 30;

export type AiResult = {
  results: ResultGroup[];
  notCovered: boolean;
};

export function aiEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

/** Use AI when the database found nothing, or the query has several words and no exact match. */
export function shouldUseAi(q: string, results: ResultGroup[]): boolean {
  if (!aiEnabled()) return false;
  if (results.length === 0) return true;
  const words = q.trim().split(/\s+/).filter((w) => w.length > 0);
  return words.length >= 2 && results[0].score < 100;
}

type Candidate = {
  id: number;
  name: string;
  synonyms: string[];
  condition: string | null;
  relation: string;
  categoryId: string;
  categoryName: string;
  whereToTake: string;
  isGeneralTerm: boolean;
  sourceUrl: string;
  sourcePageId: string;
  howToCollect: string;
  categoryWhereToTake: string;
  categorySourceUrl: string;
};

/** Candidate rows from the whole query and from each word of it (fuzzy, typo tolerant). */
async function candidates(q: string): Promise<Candidate[]> {
  const words = q
    .toLocaleLowerCase("et")
    .split(/[\s,.;:/()+-]+/)
    .filter((w) => w.length >= 3);
  // Estonian compounds: also try the first and last parts of long words (e.g. "fooliumkaanega").
  const parts = new Set<string>([q, ...words]);
  for (const w of words) {
    if (w.length >= 8) {
      parts.add(w.slice(0, Math.ceil(w.length / 2) + 1));
      parts.add(w.slice(Math.floor(w.length / 2) - 1));
    }
  }

  const best = new Map<number, number>();
  for (const p of parts) {
    const rows = await queryItems(p, 0.3, 15);
    for (const r of rows) best.set(r.id, Math.max(best.get(r.id) ?? 0, r.score));
  }
  const ids = [...best.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CANDIDATES)
    .map(([id]) => id);
  if (ids.length === 0) return [];

  const items = await prisma.item.findMany({ where: { id: { in: ids } }, include: { category: true } });
  return items.map((i) => ({
    id: i.id,
    name: i.name,
    synonyms: i.synonyms,
    condition: i.condition,
    relation: i.relation,
    categoryId: i.categoryId,
    categoryName: i.category.name,
    whereToTake: i.whereToTake,
    isGeneralTerm: i.isGeneralTerm,
    sourceUrl: i.sourceUrl,
    sourcePageId: i.sourcePageId,
    howToCollect: i.category.howToCollect,
    categoryWhereToTake: i.category.whereToTake,
    categorySourceUrl: i.category.sourceUrl,
  }));
}

const SYSTEM = `Sa oled Eesti jäätmete sorteerimise abiline. Kasutaja kirjutab eseme nime vabas vormis (eesti keeles, võimalik kirjavigadega).
Sulle antakse nimekiri ridadest riikliku sorteerimisjuhendi tabelist. Iga rida on kujul: id | ese | sünonüümid | tingimus | kategooria.

Reeglid:
- Vali AINULT antud ridade hulgast. Ära kunagi mõtle ise kategooriat ega rida välja.
- Kui ese koosneb mitmest osast või materjalist (nt tops ja kaas), jaga see osadeks ja vali igale osale oma rida.
- Kui ühelgi real pole kasutaja esemele sobivat vastet, vasta notCovered: true ja jäta parts tühjaks.
- Eelista konkreetset eset üldmõistele.
- Vasta ainult JSON-ina, ilma muu tekstita, kujul:
{"parts":[{"label":"<osa nimi eesti keeles, nt jogurtitops>","itemId":<id>}],"notCovered":false}`;

function buildPrompt(q: string, cands: Candidate[]): string {
  const lines = cands.map(
    (c) =>
      `${c.id} | ${c.name} | ${c.synonyms.join(", ")} | ${c.condition ?? ""} | ${c.categoryName}${
        c.relation === "does_not_fit" ? " (märge: ei sobi lehel " + c.sourcePageId + ")" : ""
      }`,
  );
  return `Kasutaja otsing: "${q}"\n\nRead:\n${lines.join("\n")}`;
}

/** Extracts and validates Claude's JSON answer. Exported for tests. */
export function parseAnswer(
  text: string,
  validIds: Set<number>,
): { parts: { label: string; itemId: number }[]; notCovered: boolean } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const data = JSON.parse(text.slice(start, end + 1));
    const parts = Array.isArray(data.parts) ? data.parts : [];
    const clean = parts
      .filter((p: unknown): p is { label: unknown; itemId: unknown } => typeof p === "object" && p !== null)
      .map((p: { label: unknown; itemId: unknown }) => ({
        label: String(p.label ?? "").slice(0, 80),
        itemId: Number(p.itemId),
      }))
      .filter((p: { label: string; itemId: number }) => validIds.has(p.itemId))
      .slice(0, 5);
    return { parts: clean, notCovered: clean.length === 0 };
  } catch {
    return null;
  }
}

function toMatch(c: Candidate, names: Map<string, string>): ItemMatch {
  return {
    id: c.id,
    condition: c.condition,
    relation: c.relation === "does_not_fit" ? "does_not_fit" : "fits",
    whereToTake: c.whereToTake,
    isGeneralTerm: c.isGeneralTerm,
    sourceUrl: c.sourceUrl,
    category: {
      id: c.categoryId,
      name: c.categoryName,
      howToCollect: c.howToCollect,
      whereToTake: c.categoryWhereToTake,
      sourceUrl: c.categorySourceUrl,
    },
    notAllowedIn:
      c.relation === "does_not_fit" ? { id: c.sourcePageId, name: names.get(c.sourcePageId) ?? c.sourcePageId } : null,
  };
}

/** Returns null when the AI call fails, so the caller can fall back to the plain database result. */
export async function aiSearch(q: string): Promise<AiResult | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;

  const cands = await candidates(q);
  if (cands.length === 0) return { results: [], notCovered: true };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let text = "";
  try {
    const res = await fetch(API_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 400,
        temperature: 0,
        system: SYSTEM,
        messages: [{ role: "user", content: buildPrompt(q, cands) }],
      }),
    });
    if (!res.ok) {
      console.error("AI search failed", res.status, (await res.text()).slice(0, 300));
      return null;
    }
    const data = await res.json();
    text = (data.content ?? []).map((b: { type: string; text?: string }) => (b.type === "text" ? b.text : "")).join("");
  } catch (error) {
    console.error("AI search failed", error);
    return null;
  } finally {
    clearTimeout(timer);
  }

  const byId = new Map(cands.map((c) => [c.id, c]));
  const answer = parseAnswer(text, new Set(byId.keys()));
  if (!answer) return null;
  if (answer.parts.length === 0) return { results: [], notCovered: true };

  const cats = await prisma.category.findMany({ select: { id: true, name: true } });
  const names = new Map<string, string>(cats.map((c) => [c.id, c.name] as [string, string]));
  const results: ResultGroup[] = answer.parts.map((p) => {
    const c = byId.get(p.itemId)!;
    const label = p.label && p.label.toLocaleLowerCase("et") !== c.name.toLocaleLowerCase("et") ? `${p.label} (${c.name})` : c.name;
    return { name: label, score: 0, matches: [toMatch(c, names)] };
  });
  return { results, notCovered: false };
}
