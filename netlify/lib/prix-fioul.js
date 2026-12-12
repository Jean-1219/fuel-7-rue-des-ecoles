// Récupère le prix du fioul domestique et l'enregistre dans Supabase (table prix_fioul_dgec).
// Partagé par la fonction planifiée (chaque jour) et la fonction du bouton « Actualiser ».
//
// Source principale : fioulmarket.fr, page Corrèze. Prix moyen TTC pour 1000 L de fioul
// ordinaire, un prix par jour ouvré ; le tableau montre les 7 derniers jours ouvrés.
// Leur HTML est minifié et ne ferme pas les balises (<tr><td>… <td>… sans </td> ni </tr>) :
// on découpe donc sur les balises ouvrantes.
//
// Secours : Weekly Oil Bulletin de la Commission européenne (prix national hebdomadaire DGEC),
// utilisé seulement si fioulmarket ne répond pas. On n'ajoute alors que les semaines plus
// récentes que le dernier prix enregistré, pour ne pas mélanger deux séries sur une même période.

const fetch = require('node-fetch');
const XLSX = require('xlsx');

const SUPABASE_URL = 'https://tqurezznmkhvzbktwnnz.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRxdXJlenpubWtodnpia3R3bm56Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA2MTg5ODAsImV4cCI6MjA5NjE5NDk4MH0.uBhhMzibGzWmiXoSxfZwLSPiORCjrGmO1TFbtoCWzeU';
const HEADERS_SB = {
  'apikey': SUPABASE_KEY,
  'Authorization': 'Bearer ' + SUPABASE_KEY,
  'Content-Type': 'application/json',
  'Prefer': 'resolution=merge-duplicates'
};

const PAGE_FIOULMARKET = 'https://www.fioulmarket.fr/prix-du-fioul-correze';

const PAGE_WOB = 'https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en';
const FICHIER_WOB = 'https://energy.ec.europa.eu/document/download/906e60ca-8b6a-44e7-8589-652854d2fd3f_en?filename=Weekly_Oil_Bulletin_Prices_History_maticni_4web.xlsx';
const FEUILLE = 'Prices with taxes';
const COLONNE = 'FR_price_with_tax_heating_oil';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json'
};

const arrondi = v => Math.round(v * 10000) / 10000;

// ── fioulmarket.fr ──────────────────────────────────────────

const MOIS = { janvier:0, 'février':1, fevrier:1, mars:2, avril:3, mai:4, juin:5, juillet:6,
               'août':7, aout:7, septembre:8, octobre:9, novembre:10, 'décembre':11, decembre:11 };

// "Vendredi 11 décembre 2026" ou "Lundi 1er juin 2026" → "2026-12-11"
function dateFR(texte) {
  const m = texte.toLowerCase().match(/(\d{1,2})(?:er)?\s+(\p{L}+)\s+(\d{4})/u);
  if (!m || MOIS[m[2]] === undefined) return null;
  const d = new Date(Date.UTC(+m[3], MOIS[m[2]], +m[1]));
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

const texteSeul = html => html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ').trim();

function lireFioulmarket(html) {
  const debut = html.search(/<tbody/i);
  if (debut < 0) return [];
  const fin = html.indexOf('</table', debut);
  const corps = html.slice(debut, fin > 0 ? fin : undefined);

  const prix = [];
  for (const ligne of corps.split(/<tr\b[^>]*>/i).slice(1)) {
    const cellules = ligne.split(/<td\b[^>]*>/i).slice(1).map(texteSeul);
    if (cellules.length < 2) continue;
    const date = dateFR(cellules[0]);
    const euros1000 = parseFloat(cellules[1].replace(/[^\d,.]/g, '').replace(',', '.'));
    if (!date || !(euros1000 > 300 && euros1000 < 5000)) continue; // garde-fou contre une lecture aberrante
    prix.push({ date, prix_litre: arrondi(euros1000 / 1000) });
  }
  return prix.sort((a, b) => a.date.localeCompare(b.date));
}

async function prixFioulmarket() {
  const r = await fetch(PAGE_FIOULMARKET, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'fr-FR,fr;q=0.9'
    },
    timeout: 15000
  });
  if (!r.ok) throw new Error(`fioulmarket.fr a répondu HTTP ${r.status}`);
  const prix = lireFioulmarket(await r.text());
  if (!prix.length) throw new Error('tableau des prix introuvable sur fioulmarket.fr');
  return prix;
}

// ── Weekly Oil Bulletin (secours) ───────────────────────────

async function telechargerWOB() {
  let r = await fetch(FICHIER_WOB, { timeout: 20000 });
  if (r.ok) return r.buffer();
  const page = await (await fetch(PAGE_WOB, { timeout: 10000 })).text();
  const m = page.match(/href="([^"]*maticni[^"]*\.xlsx[^"]*)"/i);
  if (!m) throw new Error(`fichier du Weekly Oil Bulletin introuvable (HTTP ${r.status})`);
  const url = new URL(m[1].replace(/&amp;/g, '&'), PAGE_WOB).href;
  r = await fetch(url, { timeout: 20000 });
  if (!r.ok) throw new Error(`téléchargement du Weekly Oil Bulletin refusé (HTTP ${r.status})`);
  return r.buffer();
}

function lireWOB(buffer, apres) {
  const wb = XLSX.read(buffer, { type: 'buffer', sheets: [FEUILLE] });
  const ws = wb.Sheets[FEUILLE];
  if (!ws) throw new Error(`feuille « ${FEUILLE} » absente du fichier`);
  const lignes = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true });
  const col = lignes[0] ? lignes[0].indexOf(COLONNE) : -1;
  if (col < 0) throw new Error(`colonne ${COLONNE} absente du fichier`);
  const prix = [];
  for (const l of lignes) {
    const serie = l[0], val = l[col];
    if (typeof serie !== 'number' || typeof val !== 'number' || val <= 0) continue;
    const date = new Date(Math.round((serie - 25569) * 86400000)).toISOString().slice(0, 10); // date Excel → ISO
    if (date > apres) prix.push({ date, prix_litre: arrondi(val / 1000) });
  }
  return prix.sort((a, b) => a.date.localeCompare(b.date));
}

// ── Supabase ────────────────────────────────────────────────

async function dernierPrixEnregistre() {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/prix_fioul_dgec?select=date&order=date.desc&limit=1`, { headers: HEADERS_SB });
  if (!r.ok) throw new Error(`lecture Supabase refusée (HTTP ${r.status})`);
  const lignes = await r.json();
  return lignes.length ? lignes[0].date : '0000-00-00';
}

async function enregistrer(prix) {
  // on_conflict=date : une date déjà présente est mise à jour au lieu de provoquer une erreur 409
  const r = await fetch(`${SUPABASE_URL}/rest/v1/prix_fioul_dgec?on_conflict=date`, {
    method: 'POST', headers: HEADERS_SB, body: JSON.stringify(prix)
  });
  if (!r.ok) throw new Error(`enregistrement Supabase refusé (HTTP ${r.status}) : ${(await r.text()).slice(0, 200)}`);
}

// ── Point d'entrée ──────────────────────────────────────────

async function majPrixFioul() {
  const reponse = corps => ({ statusCode: 200, headers: corsHeaders, body: JSON.stringify(corps) });
  let erreurFM;
  try {
    const prix = await prixFioulmarket();
    await enregistrer(prix);
    console.log(`fioulmarket Corrèze : ${prix.length} prix, dernier ${prix[prix.length - 1].date}`);
    return reponse({ source: 'fioulmarket_correze', data: prix, count: prix.length });
  } catch (e) {
    erreurFM = e.message;
    console.warn('fioulmarket indisponible :', erreurFM);
  }

  try {
    const prix = lireWOB(await telechargerWOB(), await dernierPrixEnregistre());
    if (prix.length) await enregistrer(prix);
    console.log(`secours Weekly Oil Bulletin : ${prix.length} nouvelle(s) semaine(s)`);
    return reponse({ source: 'weekly_oil_bulletin', data: prix, count: prix.length, avertissement: `fioulmarket indisponible (${erreurFM})` });
  } catch (e) {
    console.error('Secours impossible :', e.message);
    return reponse({ source: 'supabase_cache', data: [], error: `${erreurFM} ; secours : ${e.message}` });
  }
}

module.exports = { majPrixFioul, lireFioulmarket, dateFR };
