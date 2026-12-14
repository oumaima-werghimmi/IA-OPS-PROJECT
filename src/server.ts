import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateText, generateObject, stepCountIs, type ModelMessage } from 'ai';
import { google } from '@ai-sdk/google';
import { commandeSkill, DB_COMMANDES, resetDb } from './skill.js';
import { ExtractionCommandeSchema } from './schemas.js';

// ---- Charge backend/.env tout seul (indépendant du script lancé et de la version de Node)
const ENV_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
let ENV_STATUS = 'absent';
if (fs.existsSync(ENV_FILE)) {
  const buf = fs.readFileSync(ENV_FILE);
  // Notepad / PowerShell ('echo x > .env') écrivent parfois en UTF-16 ou avec un BOM : on gère les deux
  const raw = (buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8')).replace(/^\uFEFF/, '').replace(/\u0000/g, '');
  const found: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*?)\s*$/);
    if (!m) continue;
    const v = m[2].replace(/^(['"`])(.*)\1$/, '$2');
    found.push(m[1] + (v ? '' : ' (vide)'));
    if (!process.env[m[1]] && v) process.env[m[1]] = v; // une variable déjà définie dans le terminal reste prioritaire
  }
  ENV_STATUS = found.length ? `chargé, variables lues : ${found.join(', ')}` : `fichier trouvé mais AUCUNE variable lisible (${buf.length} octets) - format ou nom incorrect`;
}

const MODEL = process.env.MODEL ?? 'gemini-3.5-flash-lite';
const MAX_MESSAGES = Number(process.env.MAX_MESSAGES ?? 20);
const PORT = Number(process.env.PORT ?? 3000);
const DEMO = !process.env.GOOGLE_GENERATIVE_AI_API_KEY; // sans clé : mode démo (sans LLM)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
// Sert le build du frontend (../frontend/dist) si présent ; sinon l'API seule fonctionne (frontend en mode dev sur :5173)
app.use(express.static(path.join(__dirname, '..', '..', 'frontend', 'dist')));

// ---- État : vit dans le backend, jamais dans le modèle (Redis/Postgres en production)
const sessionStore = new Map<string, ModelMessage[]>();

// Fenêtre glissante qui ne casse jamais un couple tool-call / tool-result
function trim(history: ModelMessage[]): ModelMessage[] {
  if (history.length <= MAX_MESSAGES) return history;
  let out = history.slice(-MAX_MESSAGES);
  while (out.length && out[0].role !== 'user') out = out.slice(1);
  return out;
}

type StepLog = { n: number; calls: { id?: string; tool: string; input: unknown }[]; results: { id?: string; tool: string; output: unknown }[] };

const SYSTEM = `Tu es un assistant service client autonome et rigoureux.\n${commandeSkill.instructions}`;

// ---- Mode démo : joue le scénario sans appeler de LLM, pour tester l'interface
async function demoAgent(message: string, history: ModelMessage[] = []) {
  const steps: StepLog[] = [];
  const run = async (tool: string, input: any) => {
    const output = await commandeSkill.tools[tool].execute(input, { toolCallId: 'demo', messages: [] });
    return { id: `demo-${tool}-${Math.random().toString(36).slice(2, 7)}`, tool, input, output };
  };
  const m = message.toLowerCase();
  const detectNom = (t: string) => (t.includes('lucas') ? 'Lucas Bernard' : t.includes('sophie') ? 'Sophie Martin' : null);
  // mémoire de session : si le message courant ne nomme personne, on reprend le dernier client cité plus haut
  const previous = history.slice(0, -1).reverse().find((h) => h.role === 'user' && typeof h.content === 'string' && detectNom(h.content.toLowerCase()));
  const nom = detectNom(m) ?? (previous ? detectNom(String(previous.content).toLowerCase()) : null);
  if (!nom) {
    return { reply: "[MODE DÉMO] Dites-moi votre nom (Sophie Martin ou Lucas Bernard) et je consulte vos commandes.", steps };
  }
  const r1 = await run('rechercherClient', { requete: nom });
  steps.push({ n: 1, calls: [{ id: r1.id, tool: r1.tool, input: r1.input }], results: [{ id: r1.id, tool: r1.tool, output: r1.output }] });
  const id = (r1.output as any).client.id;
  const r2 = await run('listerCommandesClient', { clientId: id });
  steps.push({ n: 2, calls: [{ id: r2.id, tool: r2.tool, input: r2.input }], results: [{ id: r2.id, tool: r2.tool, output: r2.output }] });
  const cmds: any[] = (r2.output as any).commandes;
  if (!/annul/.test(m)) {
    return { reply: `[MODE DÉMO] ${nom} a ${cmds.length} commande(s) : ${cmds.map((c) => `${c.id} (${c.statut})`).join(', ')}.`, steps };
  }
  const rs = await Promise.all(cmds.map((c) => run('annulerCommande', { commandeId: c.id, motif: 'Demande du client' })));
  steps.push({ n: 3, calls: rs.map((r) => ({ id: r.id, tool: r.tool, input: r.input })), results: rs.map((r) => ({ id: r.id, tool: r.tool, output: r.output })) });
  const ok = rs.filter((r) => (r.output as any).status === 'success').length;
  const ko = rs.length - ok;
  return {
    reply: `[MODE DÉMO] ${ok} commande(s) annulée(s). ${ko ? `${ko} commande(s) déjà expédiée(s) : impossible de les annuler, voici la procédure de retour.` : ''}`,
    steps,
  };
}

// ---- Mode démo : extraction par expressions régulières (sans LLM)
function demoExtract(text: string) {
  const num = (s: string) => Number(s.replace(',', '.'));
  const clientNom = text.match(/(?:pour|Client\s*:|de)\s+(\p{Lu}[\p{L}'-]+\s+\p{Lu}[\p{L}'-]+)/u)?.[1] ?? 'Client inconnu';
  const statut = /annul/i.test(text) ? 'annulée' : /attente/i.test(text) ? 'en_attente' : 'payée';
  const articles = [...text.matchAll(/(\d+)\s+([^.:—€]+?)\s+à\s+(\d+(?:[.,]\d+)?)\s*€/g)].map((m) => ({
    nomProduit: m[2].trim(), quantite: Number(m[1]), prixUnitaire: num(m[3]),
  }));
  const montantTotal = Math.round(articles.reduce((a, l) => a + l.quantite * l.prixUnitaire, 0) * 100) / 100;
  return { clientNom, statut, articles, montantTotal } as const;
}

// ---- POST /api/chat : boucle stateful + agent à outils
app.post('/api/chat', async (req, res) => {
  const { sessionId, message } = req.body ?? {};
  if (typeof sessionId !== 'string' || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'sessionId et message (texte non vide) sont requis.' });
  }
  const history = sessionStore.get(sessionId) ?? [];
  history.push({ role: 'user', content: message });

  try {
    if (DEMO) {
      const d = await demoAgent(message, history);
      history.push({ role: 'assistant', content: d.reply });
      sessionStore.set(sessionId, trim(history));
      return res.json({ reply: d.reply, steps: d.steps, usage: null, historyLength: sessionStore.get(sessionId)!.length, demo: true });
    }
    const steps: StepLog[] = [];
    const { text, response, usage } = await generateText({
      model: google(MODEL),
      system: SYSTEM,
      messages: history,
      tools: commandeSkill.tools,
      stopWhen: stepCountIs(6),
      onStepFinish: (step) => {
        steps.push({
          n: steps.length + 1,
          calls: step.toolCalls.map((c: any) => ({ id: c.toolCallId, tool: c.toolName, input: c.input })),
          results: step.toolResults.map((r: any) => ({ id: r.toolCallId, tool: r.toolName, output: r.output })),
        });
      },
    });
    history.push(...response.messages);
    sessionStore.set(sessionId, trim(history));
    res.json({
      reply: text,
      steps,
      usage: { input: usage.inputTokens, output: usage.outputTokens, total: usage.totalTokens },
      historyLength: sessionStore.get(sessionId)!.length,
      demo: false,
    });
  } catch (e: any) {
    console.error(e);
    res.status(500).json({ error: e?.message ?? 'Erreur interne' });
  }
});

// ---- POST /api/extract : sorties structurées (Zod -> generateObject)
app.post('/api/extract', async (req, res) => {
  const { text } = req.body ?? {};
  if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'text est requis.' });
  if (DEMO) {
    const object = demoExtract(text);
    if (!object.articles.length) {
      return res.status(422).json({ error: "[MODE DÉMO] Aucun article détecté. Format attendu : « 2 claviers à 85,50€ et 1 souris à 40€ »." });
    }
    return res.json({ demo: true, object });
  }
  try {
    const { object } = await generateObject({
      model: google(MODEL),
      schema: ExtractionCommandeSchema,
      system: 'Extrais les données structurées de la facture fournie.',
      prompt: text,
    });
    res.json({ demo: false, object });
  } catch (e: any) {
    console.error(e);
    res.status(500).json({ error: e?.message ?? 'Erreur interne' });
  }
});

// ---- Utilitaires
app.post('/api/reset-db', (_req, res) => { resetDb(); res.json(DB_COMMANDES); });
app.get('/api/commandes', (_req, res) => res.json(DB_COMMANDES));
app.get('/api/session/:id', (req, res) => res.json(sessionStore.get(req.params.id) ?? []));
app.delete('/api/session/:id', (req, res) => { sessionStore.delete(req.params.id); res.json({ ok: true }); });
app.get('/api/health', (_req, res) => res.json({ ok: true, demo: DEMO, model: MODEL }));

app.listen(PORT, () => {
  console.log(`http://localhost:${PORT}  (${DEMO ? 'MODE DÉMO : pas de clé API' : 'modèle ' + MODEL})`);
  console.log(`.env : ${ENV_STATUS} (${ENV_FILE})`);
  if (DEMO) console.log('→ Pour le mode réel, créez ' + ENV_FILE + ' avec GOOGLE_GENERATIVE_AI_API_KEY=votre_clé puis relancez.');
});