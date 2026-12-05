// Volt Electronics – Klantinzicht-dashboard: API + statische pagina.
// Data: Postgres (DATABASE_URL). AI: Claude API (ANTHROPIC_API_KEY).
import http from "node:http";
import { readFile } from "node:fs/promises";
import pg from "pg";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";

const PORT = process.env.PORT || 3000;
const MODEL = "claude-opus-5-5";
const CATS = ["Levering", "Product", "Terugbetaling", "Overig"];
const STATUSES = ["Open", "Opgelost"];

const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true }, max: 5 })
  : null;
const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

/* ---------- helpers ---------- */
function send(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20000) throw Object.assign(new Error("Verzoek te groot"), { status: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error("Ongeldige JSON"), { status: 400 }); }
}
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// Eenvoudige rate limit voor AI-aanroepen (kosten beschermen): per IP en globaal.
const hits = new Map();
function rateLimit(ip) {
  const now = Date.now(), win = 60_000;
  const list = (hits.get(ip) || []).filter((t) => now - t < win);
  const all = [...hits.values()].flat().filter((t) => now - t < win).length;
  if (list.length >= 5 || all >= 20) return false;
  list.push(now); hits.set(ip, list); return true;
}

async function allItems() {
  const { rows } = await pool.query("SELECT id, tekst, categorie, status, bron, aangemaakt FROM vragen ORDER BY id");
  return rows;
}

function stats(list) {
  const byCat = Object.fromEntries(CATS.map((c) => [c, 0]));
  list.forEach((i) => byCat[CATS.includes(i.categorie) ? i.categorie : "Overig"]++);
  const groups = {};
  for (const i of list) {
    const key = i.tekst.trim().toLowerCase();
    const g = (groups[key] ||= { probleem: i.tekst.trim(), cats: {}, ids: [] });
    g.ids.push(i.id); g.cats[i.categorie] = (g.cats[i.categorie] || 0) + 1;
  }
  const problemen = Object.values(groups)
    .map((g) => ({ probleem: g.probleem, aantal: g.ids.length, ids: g.ids.sort(), categorie: Object.entries(g.cats).sort((a, b) => b[1] - a[1])[0][0] }))
    .sort((a, b) => b.aantal - a.aantal);
  return { aantal: list.length, perCategorie: byCat, open: list.filter((i) => i.status !== "Opgelost").length, problemen };
}

/* ---------- AI ---------- */
const RULES = "Regels: gebruik UITSLUITEND de meegegeven gegevens. Verzin geen cijfers, klanten, oorzaken als feit, of klantvragen. Noem alleen ids die in de gegevens staan. Als de gegevens te beperkt zijn voor een conclusie, zeg dat expliciet. Mogelijke oorzaken formuleer je als hypothese ('mogelijk'). Schrijf in het Nederlands, zakelijk en bondig.";

const Classificatie = z.object({ categorie: z.enum(CATS), reden: z.string() });
const Analyse = z.object({
  samenvatting: z.string(),
  patronen: z.array(z.object({ titel: z.string(), beschrijving: z.string(), ernst: z.enum(["hoog", "middel", "laag"]), ids: z.array(z.string()) })),
  beperkingen: z.string(),
});
const Rapport = z.object({
  samenvatting: z.string(),
  aanbevelingen: z.array(z.object({ prioriteit: z.enum(["Hoog", "Middel", "Laag"]), actie: z.string(), onderbouwing: z.string(), effect: z.string(), ids: z.array(z.string()) })),
  meetpunten: z.array(z.string()),
});

async function askClaude(prompt, schema, effort, maxTokens) {
  const response = await anthropic.beta.messages.parse({
    model: MODEL,
    max_tokens: maxTokens,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort, format: betaZodOutputFormat(schema) },
    messages: [{ role: "user", content: prompt }],
  });
  if (response.stop_reason === "refusal") throw Object.assign(new Error("De AI weigerde dit verzoek."), { status: 502 });
  if (response.stop_reason === "max_tokens") throw Object.assign(new Error("Het AI-antwoord was te lang en is afgebroken."), { status: 502 });
  if (!response.parsed_output) throw Object.assign(new Error("Het AI-antwoord kon niet worden gelezen."), { status: 502 });
  return response.parsed_output;
}

function aiData(items) {
  return { ...stats(items), klantvragen: items.map((i) => ({ id: i.id, tekst: i.tekst, categorie: i.categorie, status: i.status })) };
}

async function runAnalyse(items) {
  const ids = new Set(items.map((i) => i.id));
  const r = await askClaude(
    `Je bent data-analist bij Volt Electronics (elektronica-webshop). Analyseer deze klantvragen en herken patronen (maximaal 5).\n${RULES}\nGegevens (JSON):\n${JSON.stringify(aiData(items))}`,
    Analyse, "medium", 8000);
  return { ...r, patronen: r.patronen.slice(0, 5).map((p) => ({ ...p, ids: p.ids.filter((x) => ids.has(x)) })) };
}
async function runRapport(items) {
  const ids = new Set(items.map((i) => i.id));
  const r = await askClaude(
    `Je bent bedrijfsadviseur voor Volt Electronics (elektronica-webshop). Schrijf een kort managementrapport: een samenvatting van 3 zinnen, 3 tot 5 concrete aanbevelingen gesorteerd op prioriteit (met onderbouwing met cijfers uit de data en verwacht effect als hypothese), en KPI's om te volgen.\n${RULES}\nGegevens (JSON):\n${JSON.stringify(aiData(items))}`,
    Rapport, "medium", 10000);
  return { ...r, aanbevelingen: r.aanbevelingen.slice(0, 5).map((a) => ({ ...a, ids: a.ids.filter((x) => ids.has(x)) })), meetpunten: r.meetpunten.slice(0, 5) };
}

/* ---------- routes ---------- */
async function api(req, res, path) {
  if (path === "/api/status" && req.method === "GET") {
    let db = false;
    if (pool) { try { await pool.query("SELECT 1"); db = true; } catch {} }
    return send(res, 200, { db, ai: !!anthropic, model: anthropic ? MODEL : null });
  }
  if (!pool) return send(res, 503, { error: "Database is niet ingesteld (DATABASE_URL ontbreekt)." });

  if (path === "/api/vragen" && req.method === "GET") return send(res, 200, { items: await allItems() });

  if (path === "/api/vragen" && req.method === "POST") {
    const b = await readJson(req);
    const tekst = String(b.tekst || "").trim();
    if (tekst.length < 3 || tekst.length > 300) throw bad("Omschrijving moet 3 tot 300 tekens zijn.");
    if (!CATS.includes(b.categorie)) throw bad("Ongeldige categorie.");
    const { rows } = await pool.query(
      `INSERT INTO vragen (id, tekst, categorie, status, bron)
       VALUES (lpad((COALESCE((SELECT max(id::int) FROM vragen WHERE id ~ '^[0-9]+$'),0)+1)::text, 3, '0'), $1, $2, 'Open', 'handmatig')
       RETURNING id, tekst, categorie, status, bron, aangemaakt`, [tekst, b.categorie]);
    return send(res, 201, rows[0]);
  }

  const m = path.match(/^\/api\/vragen\/([0-9A-Za-z_-]{1,20})$/);
  if (m && req.method === "PATCH") {
    const b = await readJson(req);
    if (!STATUSES.includes(b.status)) throw bad("Ongeldige status.");
    const { rowCount } = await pool.query("UPDATE vragen SET status=$1 WHERE id=$2", [b.status, m[1]]);
    return rowCount ? send(res, 200, { ok: true }) : send(res, 404, { error: "Niet gevonden." });
  }
  if (m && req.method === "DELETE") {
    const { rowCount } = await pool.query("DELETE FROM vragen WHERE id=$1", [m[1]]);
    return rowCount ? send(res, 200, { ok: true }) : send(res, 404, { error: "Niet gevonden." });
  }

  const ai = path.match(/^\/api\/ai\/(analyse|rapport)$/);
  if (ai && req.method === "GET") {
    const { rows } = await pool.query("SELECT data FROM ai_resultaten WHERE soort=$1", [ai[1]]);
    return send(res, 200, { result: rows[0]?.data || null });
  }
  // Resultaat van de regelgebaseerde analyse (berekend in de browser, zonder taalmodel) opslaan.
  if (ai && req.method === "PUT") {
    const b = await readJson(req);
    const r = b.result;
    const listKey = ai[1] === "analyse" ? "patronen" : "aanbevelingen";
    if (!r || typeof r !== "object" || r.methode !== "regels" || typeof r.samenvatting !== "string" || !Array.isArray(r[listKey])) throw bad("Ongeldig analyseresultaat.");
    const result = { ...r, gemaakt: new Date().toISOString() };
    await pool.query("INSERT INTO ai_resultaten (soort, data, gemaakt) VALUES ($1,$2,now()) ON CONFLICT (soort) DO UPDATE SET data=EXCLUDED.data, gemaakt=now()", [ai[1], result]);
    return send(res, 200, { result });
  }
  if ((ai || path === "/api/ai/classificeer") && req.method === "POST") {
    if (!anthropic) return send(res, 503, { error: "AI is niet ingesteld op de server (ANTHROPIC_API_KEY ontbreekt)." });
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (!rateLimit(ip)) return send(res, 429, { error: "Te veel AI-verzoeken. Probeer het over een minuut opnieuw." });
    if (path === "/api/ai/classificeer") {
      const b = await readJson(req);
      const tekst = String(b.tekst || "").trim().slice(0, 300);
      if (tekst.length < 3) throw bad("Typ eerst een omschrijving.");
      const r = await askClaude(`Classificeer deze klantvraag van een elektronica-webshop in precies één categorie: Levering, Product, Terugbetaling of Overig. Geef een reden van maximaal 15 woorden in het Nederlands.\nKlantvraag: """${tekst}"""`, Classificatie, "low", 2000);
      return send(res, 200, r);
    }
    const items = await allItems();
    if (!items.length) throw bad("Geen klantvragen om te analyseren.");
    const out = ai[1] === "analyse" ? await runAnalyse(items) : await runRapport(items);
    const result = { ...out, gemaakt: new Date().toISOString(), aantal: items.length, model: MODEL, methode: "claude" };
    await pool.query("INSERT INTO ai_resultaten (soort, data, gemaakt) VALUES ($1,$2,now()) ON CONFLICT (soort) DO UPDATE SET data=EXCLUDED.data, gemaakt=now()", [ai[1], result]);
    return send(res, 200, { result });
  }
  return send(res, 404, { error: "Onbekend adres." });
}

const page = await readFile(new URL("./dashboard/index.html", import.meta.url));
const ogImage = await readFile(new URL("./dashboard/og.png", import.meta.url));

http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  try {
    if (path.startsWith("/api/")) return await api(req, res, path);
    if (path === "/" || path === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(page);
    }
    if (path === "/og.png") {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" });
      return res.end(ogImage);
    }
    if (path === "/healthz") return send(res, 200, { ok: true });
    send(res, 404, { error: "Niet gevonden." });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return send(res, 429, { error: "De AI-dienst is even overbelast. Probeer het later opnieuw." });
    if (err instanceof Anthropic.AuthenticationError) return send(res, 503, { error: "De AI-sleutel op de server is ongeldig." });
    if (err instanceof Anthropic.APIError) { console.error("Claude API-fout", err.status, err.message); return send(res, 502, { error: "De AI-dienst gaf een fout. Er is geen resultaat opgeslagen." }); }
    if (err.status) return send(res, err.status, { error: err.message });
    console.error(err);
    send(res, 500, { error: "Serverfout." });
  }
}).listen(PORT, () => console.log(`Volt dashboard op poort ${PORT} — database: ${!!pool}, AI: ${!!anthropic}`));
