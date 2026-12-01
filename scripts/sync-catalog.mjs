/**
 * Sincroniza estoque + novos produtos (Imarat + Brand filtrado)
 * Envia os dados para o GitHub Gist
 * Versão: Kit 9=Vulcan, anti-dup Armaf, óleos→Óleos, Tabaco, precoManual protegido, BODY SPLASH.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { toPublicCatalog } from './public-catalog.mjs';
import { sanitizePublicImageUrl } from './public-image-url.mjs';
import { resolveImaratImageUrl } from './imarat-image-url.mjs';
import { normalProductKey, normalProductNameVolumeKey, miniIdentityBaseKey, miniIdentityNameVolumeKey, isDuplicateMiniSource, exactCatalogFingerprint, isExcludedImaratAtherri } from './catalog-identity.mjs';
import { dedupeConfirmedSourceProducts } from './source-identity-dedupe.mjs';
import { shouldRemoveUnmatchedSourceItem, canMergeLegacyClothesClone } from './source-preservation.mjs';
import { isFourPiecePerfumeKit, calculateFourPiecePerfumeKitPrices } from './four-piece-perfume-kit-pricing.mjs';
import { preservePublicPrice, shouldProtectManualPrice } from './manual-price-protection.mjs';
import { decodeHtmlEntities } from './html-entities.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataPath = path.join(__dirname, '..', 'js', 'data.js');
const IMARAT_API = process.env.IMARAT_API_URL;
const IMARAT_ORIGIN = process.env.IMARAT_ORIGIN_URL;
const BRAND_BASE = process.env.BRAND_BASE_URL;
const CDN_IMAGE_BASE = process.env.CDN_IMAGE_BASE_URL;
const BRAND_SELLER = 'darlanaugusto';

const BRAND_ALLOWED_SESSIONS = [
  'ARABIC COLLECTION', 'BEAUTY BRAND', 'BODY SPLASH',
  'COLEÇÂO DREAM', 'COLECAO DREAM', 'COLEÇÃO BRAND', 'COLECAO BRAND',
  'DREAM BRAND 80/100ML', 'DREAM BRAND', 'FLACONETE BRAND',
  'FLACONETE  BRAND', 'SAPATINHO GOOD GIRL',
];

const SYNC_DRY_RUN = process.env.SYNC_DRY_RUN === '1';
const SYNC_SKIP_DETAILS = process.env.SYNC_SKIP_DETAILS === '1';
const SYNC_IMARAT_ONLY = process.env.SYNC_IMARAT_ONLY === '1';
const SYNC_DANDE_ONLY = process.env.SYNC_DANDE_ONLY === '1';
const GIST_ID = "11918b7196b3ee6a0d8a91739167b312";
let LIVE_GIST_DATA = null;

function publicPriceNumber(value) {
  const raw = String(value ?? "").trim().replace(/[^0-9,.-]/g, "");
  if (!raw) return NaN;
  return Number(raw.includes(",") ? raw.replaceAll(".", "").replace(",", ".") : raw);
}
function publicBaseIdentity(line, group, item) {
  return [norm(line), norm(group?.brand), norm(group?.cat), norm(item?.nome), volumeMatch(item?.volume, item?.nome)].join("|");
}
function publicPhotoFingerprint(item) {
  const list = Array.isArray(item?.fotos) && item.fotos.length ? item.fotos : (item?.foto ? [item.foto] : []);
  return [...new Set(list.map(x => String(x || "").trim()).filter(Boolean))].sort().join("~");
}
function publicLooseIdentity(group, item) {
  return [norm(group?.brand), norm(item?.nome)].join("|");
}
function publicVariantMatch(item, publicItem) {
  const photos = publicPhotoFingerprint(item);
  return norm(item?.nome) === norm(publicItem?.nome) &&
    volumeMatch(item?.volume, item?.nome) === volumeMatch(publicItem?.volume, publicItem?.nome) &&
    photos !== "" &&
    photos === publicPhotoFingerprint(publicItem);
}
const CONFIRMED_IMARAT_LEGACY_IDS = new Map([
  ["isis makeup|body spray", "719"],
  ["isis makeup|esfoliante corporal bum bum", "832"],
  ["isis makeup|esfoliante corporal pitaya", "830"]
]);
function restoreConfirmedImaratProvenance(DATA) {
  let restored = 0;
  for (const groups of Object.values(DATA || {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const item of Array.isArray(group?.items) ? group.items : []) {
        const key = [norm(group?.brand), norm(item?.nome)].join("|");
        const id = CONFIRMED_IMARAT_LEGACY_IDS.get(key);
        if (!id) continue;
        item.fonte = "imarat";
        item.id_origem = id;
        restored++;
      }
    }
  }
  console.log(`IMARAT_PROVENANCE_RESTORED_FROM_VERIFIED_ALLOWLIST=${restored}`);
  return restored;
}
function preserveLivePublicFields(DATA, liveDATA) {
  if (!liveDATA) return { matched: 0, prices: 0, photos: 0, ambiguous: 0 };
  const publicData = toPublicCatalog(DATA);
  const liveByPublicId = new Map();
  const liveByStockRef = new Map();
  const liveByOriginRef = new Map();
  const liveByBase = new Map();
  const liveByLooseIdentity = new Map();
  const used = new Set();
  for (const [line, groups] of Object.entries(liveDATA)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const item of Array.isArray(group?.items) ? group.items : []) {
        if (item.public_id) {
          const id = String(item.public_id);
          if (!liveByPublicId.has(id)) liveByPublicId.set(id, []);
          liveByPublicId.get(id).push(item);
        }
        if (item.stock_ref) {
          if (!liveByStockRef.has(String(item.stock_ref))) liveByStockRef.set(String(item.stock_ref), []);
          liveByStockRef.get(String(item.stock_ref)).push(item);
        }
        if (item.origin_ref) {
          if (!liveByOriginRef.has(String(item.origin_ref))) liveByOriginRef.set(String(item.origin_ref), []);
          liveByOriginRef.get(String(item.origin_ref)).push({ item, group, line });
        }
        const key = publicBaseIdentity(line, group, item);
        if (!liveByBase.has(key)) liveByBase.set(key, []);
        liveByBase.get(key).push(item);
        const looseKey = publicLooseIdentity(group, item);
        if (!liveByLooseIdentity.has(looseKey)) liveByLooseIdentity.set(looseKey, []);
        liveByLooseIdentity.get(looseKey).push(item);
      }
    }
  }
  const publicQueues = new Map();
  for (const [line, groups] of Object.entries(publicData)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const item of Array.isArray(group?.items) ? group.items : []) {
        const key = publicBaseIdentity(line, group, item);
        if (!publicQueues.has(key)) publicQueues.set(key, []);
        publicQueues.get(key).push(item);
      }
    }
  }

  let matched = 0, prices = 0, photos = 0, ambiguous = 0;
  for (const [line, groups] of Object.entries(DATA)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const item of Array.isArray(group?.items) ? group.items : []) {
        const key = publicBaseIdentity(line, group, item);
        const publicItem = publicQueues.get(key)?.shift();
        if (!publicItem) continue;
        let liveItem = null;
        if (publicItem.origin_ref) {
          const origins = liveByOriginRef.get(String(publicItem.origin_ref)) || [];
          // O mesmo produto pode aparecer legitimamente em mais de uma categoria.
          // Reutiliza a representação viva apenas quando a marca também coincide;
          // IDs/origens de marcas diferentes nunca são cruzados.
          const sameBrandOrigins = origins.filter(row => norm(row.group?.brand) === norm(group?.brand));
          if (sameBrandOrigins.length) liveItem = sameBrandOrigins[0].item;
          else if (origins.length === 1) liveItem = origins[0].item;
          else if (origins.length > 1) ambiguous++;
        }
        if (!liveItem && item.public_id) {
          const publicMatches = (liveByPublicId.get(String(item.public_id)) || []).filter(x => !used.has(x));
          if (publicMatches.length === 1) liveItem = publicMatches[0];
        }
        if (!liveItem && publicItem.stock_ref) {
          const refs = (liveByStockRef.get(String(publicItem.stock_ref)) || []).filter(x => !used.has(x));
          if (refs.length === 1) liveItem = refs[0];
        }
        if (!liveItem) {
          const candidates = (liveByBase.get(key) || []).filter(x => !used.has(x));
          if (candidates.length === 1) liveItem = candidates[0];
          else if (candidates.length > 1) {
            const exact = candidates.filter(x => publicVariantMatch(publicItem, x));
            if (exact.length === 1) liveItem = exact[0];
            else ambiguous++;
          }
        }
        if (!liveItem) {
          const looseCandidates = (liveByLooseIdentity.get(publicLooseIdentity(group, item)) || []).filter(x => !used.has(x));
          if (looseCandidates.length === 1) liveItem = looseCandidates[0];
          else if (looseCandidates.length > 1) {
            const photo = publicPhotoFingerprint(publicItem);
            const byPhoto = photo ? looseCandidates.filter(x => publicPhotoFingerprint(x) === photo) : [];
            if (byPhoto.length === 1) liveItem = byPhoto[0];
            else ambiguous++;
          }
        }
        if (!liveItem) continue;
        used.add(liveItem);
        matched++;

        // Não restaurar preços do Gist em acessórios Dande nem em kits 4 peças
        const lineKey = String(line || '').toLowerCase();
        const fonteItem = String(item?.fonte || '').toLowerCase();
        const nomeItem = String(item?.nome || '').toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const isFourKit = /\bkit\b/.test(nomeItem) && (
          /\b4\s*(?:pecas?|pcs?|unidades?|frascos?)\b/.test(nomeItem) ||
          /\b4\s*x\s*\d+/.test(nomeItem) ||
          /\bx\s*4\s*pcs?\b/.test(nomeItem)
        );
        const skipPricePreserve = isFourKit || lineKey === 'acessorios' || lineKey === 'acessórios' ||
          fonteItem === 'acessorios' || fonteItem === 'dande' || fonteItem === 'dandê';
        if (!skipPricePreserve && preservePublicPrice(item, liveItem)) prices++;

        const existingPhotos = [
          ...(Array.isArray(item.fotos) ? item.fotos : []), item.foto || ""
        ];
        const livePhotos = [
          ...(Array.isArray(liveItem.fotos) ? liveItem.fotos : []), liveItem.foto || ""
        ];
        const mergedPhotos = [...new Set([...existingPhotos, ...livePhotos]
          .map(sanitizePublicImageUrl).filter(Boolean))];
        if (mergedPhotos.length > existingPhotos.filter(Boolean).length) photos++;
        if (mergedPhotos.length) item.fotos = mergedPhotos;
        else delete item.fotos;
        const preferredPhoto = sanitizePublicImageUrl(liveItem.foto) ||
          sanitizePublicImageUrl(item.foto) || mergedPhotos[0] || "";
        if (preferredPhoto) item.foto = preferredPhoto;
        else delete item.foto;
        if (liveItem.notas) item.notas = decodeHtmlEntities(String(liveItem.notas));
        if (liveItem.badge) item.badge = liveItem.badge;
        if (liveItem.novoDesde) item.novoDesde = liveItem.novoDesde;
        if (Array.isArray(liveItem.variacoes) && liveItem.variacoes.length) item.variacoes = [...liveItem.variacoes];
        if (liveItem.stock_ref && item.stock_ref !== liveItem.stock_ref) item.stock_ref = liveItem.stock_ref;
        if (liveItem.stock_route && item.stock_route !== liveItem.stock_route) item.stock_route = liveItem.stock_route;
        // O public_id já persistido na base interna é a identidade estável do produto.
        // O Gist pode conter uma chave reemitida durante migração de origem; nunca
        // substitua uma chave interna válida por essa cópia viva.
        if (!/^p_[a-f0-9]{20}$/.test(String(item.public_id || "").trim()) &&
            /^p_[a-f0-9]{20}$/.test(String(liveItem.public_id || "").trim()) &&
            item._preserve_public_id !== true) item.public_id = liveItem.public_id;
      }
    }
  }
  console.log(`LIVE_PUBLIC_MATCHED=${matched} LIVE_PUBLIC_PRICES_PROTECTED=${prices} LIVE_PUBLIC_GALLERIES_MERGED=${photos} LIVE_PUBLIC_AMBIGUOUS=${ambiguous}`);
  return { matched, prices, photos, ambiguous };
}

async function fetchLiveGistBaseline() {
  const token = process.env.GIST_TOKEN;
  if (!token) throw new Error("GIST_TOKEN não configurado para validar a base viva do catálogo.");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "EmporioAR-Sync-Baseline-Guard/1.0"
  };
  const response = await fetch(`https://api.github.com/gists/${GIST_ID}`, { headers });
  if (!response.ok) throw new Error(`Falha ao validar Gist vivo: HTTP ${response.status}`);
  const gist = await response.json();
  const file = gist.files?.["catalogo.json"];
  if (!file) throw new Error("Gist vivo sem catalogo.json; sincronização bloqueada por segurança.");
  let raw = file.content;
  if (file.truncated || !raw) {
    if (!file.raw_url) throw new Error("Gist truncado sem raw_url; sincronização bloqueada.");
    const rawResponse = await fetch(file.raw_url, { headers });
    if (!rawResponse.ok) throw new Error(`Falha ao baixar Gist vivo: HTTP ${rawResponse.status}`);
    raw = await rawResponse.text();
  }
  const snapshot = JSON.parse(String(raw).replace(/^\uFEFF/, ""));
  const DATA = snapshot.DATA || snapshot;
  if (!DATA || typeof DATA !== "object" || Array.isArray(DATA)) {
    throw new Error("Estrutura DATA inválida no Gist vivo; sincronização bloqueada.");
  }
  return DATA;
}

function countCatalogPublicIds(DATA, alreadyPublic = false) {
  // O Gist já contém a projeção pública: não regenere seus IDs, pois isso pode
  // mascarar colisões históricas. Na base interna, gere IDs pela projeção oficial.
  const publicDATA = alreadyPublic ? (DATA || {}) : toPublicCatalog(DATA || {});
  const keys = new Set();
  let items = 0, missingIds = 0;
  for (const groups of Object.values(publicDATA || {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const item of Array.isArray(group?.items) ? group.items : []) {
        if (!item?.nome) continue;
        items++;
        const id = String(item?.public_id || "").trim();
        if (!id) { missingIds++; continue; }
        keys.add(id);
      }
    }
  }
  return { count: keys.size, items, missingIds, keys };
}
const ADD_IMARAT_NEW = process.env.ADD_IMARAT_NEW !== '0';
const ADD_BRAND_NEW = process.env.ADD_BRAND_NEW !== '0';
const PREFIXOS_MINI_IMARAT = ['mini armaf', 'miniatura armaf', 'miniatura', 'mini'];

// Marcas no NOME que geravam duplicata (Mini Marshmellow vs Mini Armaf Marshmellow)
const MARCAS_NO_NOME_MINI = [
  'armaf', 'lattafa', 'orientica', 'afeer', 'clive dorris',
  'french avenue', 'maison alhambra', 'al wataniah', 'only you', 'mais you', 'meryam',
];

// --- TABELA DE LIMPEZA PESADA ---
const substituicoes = {
  'ÃƒÂ±': 'ñ', 'ÃƒÂ§': 'ç', 'ÃƒÂ£': 'ã', 'ÃƒÂµ': 'õ', 'ÃƒÂ¡': 'á', 'ÃƒÂ©': 'é', 'ÃƒÂ­': 'í', 'ÃƒÂ³': 'ó', 'ÃƒÂº': 'ú',
  'ÃƒÆ’Ã‚Â': 'Í', 'Ãƒâ€š': 'Â', 'ÃƒÆ’': '',
  'Ã±': 'ñ', 'Ã§': 'ç', 'Ã£': 'ã', 'Ãµ': 'õ', 'Ã¡': 'á', 'Ã©': 'é', 'Ã­': 'í', 'Ã³': 'ó', 'Ãº': 'ú',
  'Ã ': 'à', 'Ã¢': 'â', 'Ãª': 'ê', 'Ã´': 'ô', 'Ã»': 'û', 'Ã¼': 'ü', 'Ã¤': 'ä', 'Ã«': 'ë', 'Ã¯': 'ï', 'Ã¶': 'ö',
  'ÃÁ': 'Á', 'ÃÀ': 'À', 'ÃÂ': 'Â', 'ÃÃ': 'Ã', 'ÃÄ': 'Ä', 'ÃÉ': 'É', 'ÃÈ': 'È', 'ÃÊ': 'Ê', 'ÃË': 'Ë',
  'ÃÍ': 'Í', 'ÃÌ': 'Ì', 'ÃÎ': 'Î', 'ÃÏ': 'Ï', 'ÃÓ': 'Ó', 'ÃÒ': 'Ò', 'ÃÔ': 'Ô', 'ÃÕ': 'Õ', 'ÃÖ': 'Ö',
  'ÃÚ': 'Ú', 'ÃÙ': 'Ù', 'ÃÛ': 'Û', 'ÃÜ': 'Ü', 'ÃÇ': 'Ç', 'ÃÑ': 'Ñ',
  'EmpÃƒÂ³rio': 'Empório', 'EmpÃ"RIO': 'EMPÓRIO', 'CafÃƒÂ©': 'Café', 'PiÃƒÂ±a': 'Piña', 'CoraÃƒÂ§ÃƒÂ£o': 'Coração',
  'ÃƒÂ': 'Á', 'ÃƒÂ': 'É', 'ÃƒÂ': 'Ó'
};

function limparTexto(str) {
  if (typeof str !== 'string') return str;
  let resultado = str;
  for (let i = 0; i < 5; i++) {
    let mudou = false;
    for (const [chave, valor] of Object.entries(substituicoes)) {
      if (resultado.includes(chave)) {
        resultado = resultado.split(chave).join(valor);
        mudou = true;
      }
    }
    if (!mudou) break; 
  }
  return resultado;
}
// --------------------------------

function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]s\b/gi, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function volumeMatch(value, name) {
  let raw = String(value || '').trim();
  if (raw && /^\d+(?:[.,]\d+)?$/.test(raw)) raw += 'ml';
  const match = raw.match(/(\d+(?:[.,]\d+)?)\s*(ml|g)\b/i) ||
    String(name || '').match(/(\d+(?:[.,]\d+)?)\s*(ml|g)\b/i);
  return match ? String(Number(match[1].replace(',', '.'))) + match[2].toLowerCase() : '';
}

function titleMatchKey(name, category, brand) {
  let value = norm(name).replace(/\b\d+(?:[.,]\d+)?\s*(ml|g)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const brandKey = norm(brand);
  if (brandKey && value.startsWith(brandKey + ' ')) value = value.slice(brandKey.length).trim();
  if (norm(category).includes('mini')) {
    value = value.replace(/^(miniatura|mini)\s+/, '');
    value = value.replace(/\s+(afeer|only you|lattafa|armaf|meryam|orientica)$/, '');
  }
  // "Óleo" identifica a categoria em alguns títulos legados, mas não integra
  // o nome comercial quando a API raiz publica somente a fragrância.
  if (norm(category).includes('oleo')) value = value.replace(/^oleo\s+/, '');
  return value;
}

function titleEditDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

function titleTokenSimilarity(a, b) {
  const left = new Set(a.split(' ').filter(Boolean));
  const right = new Set(b.split(' ').filter(Boolean));
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

function titleSimilarity(a, b) {
  if (!a || !b) return { score: 0, tokens: 0 };
  return {
    score: 1 - titleEditDistance(a, b) / Math.max(a.length, b.length),
    tokens: titleTokenSimilarity(a, b)
  };
}

// Remove apenas volumes, MANTENDO a palavra "caixa" e outras nomenclaturas.
function limparParaComparacao(s) { 
    return norm(s)
      .replace(/\s*\d+\s*(ml|g)\b/gi, '')
      .replace(/\s+/g, ' ').trim(); 
}

function removerPrefixosMini(s) {
  let resultado = norm(s);
  const prefixos = [...PREFIXOS_MINI_IMARAT].sort((a, b) => b.length - a.length);
  for (const prefixo of prefixos) {
    const p = norm(prefixo);
    if (resultado.startsWith(p + ' ')) resultado = resultado.slice(p.length).trim();
    else if (resultado === p) resultado = '';
  }
  return resultado;
}

function removerMarcaDoNome(s) {
  let resultado = norm(s);
  const marcas = [...MARCAS_NO_NOME_MINI].sort((a, b) => b.length - a.length);
  for (const marca of marcas) {
    const m = norm(marca);
    if (resultado.startsWith(m + ' ')) resultado = resultado.slice(m.length).trim();
    if (resultado.endsWith(' ' + m)) resultado = resultado.slice(0, -(m.length + 1)).trim();
  }
  return resultado;
}

// Mini Marshmellow === Mini Armaf Marshmellow → "marshmellow"
function chaveComparacaoMini(nome) {
  const nomeNormalizado = limparParaComparacao(nome);
  // Corrige a variação de digitação conhecida da miniatura Afeer:
  // "Miniatura Atheri Afeer" e "Miniatura Atherri Afeer" são o mesmo produto.
  if (nomeNormalizado === 'miniatura atheri afeer' || nomeNormalizado === 'miniatura atherri afeer') return 'atherri';
  return removerMarcaDoNome(removerPrefixosMini(nomeNormalizado));
}

function isOleo(nome) {
  const n = norm(nome);
  return n.startsWith('oleo') || n.includes(' oleo ');
}

function sanitizarNotas(s) {
  if (!s) return '';
  let t = limparTexto(String(s));
  t = t.replace(/\bnotas?\s+de\s+tabaco\b/gi, 'notas amadeiradas defumadas');
  t = t.replace(/\btabaco\b/gi, 'nota amadeirada defumada');
  t = t.replace(/\btobacco\b/gi, 'smoky woody note');
  return t;
}

function fmtBRL(n) { if (n == null || isNaN(n)) return '—'; return n.toFixed(2).replace('.', ','); }
function parseOrig(s) { if (s == null) return 0; const n = parseFloat(String(s).replace(/[R$\s]/g, '').replace(',', '.')); return isNaN(n) ? 0 : n; }

function parseVolumeMl(volume, nome) {
  const s = `${String(volume || '')} ${String(nome || '')}`;
  const m = s.match(/(\d+(?:[.,]\d+)?)\s*ml/i);
  return m ? parseFloat(m[1].replace(',', '.')) : NaN;
}

/** Cosméticos / cuidados que NÃO devem entrar em Miniaturas (só perfume ≤50ml). */
function isNonPerfumeCosmetic(nome) {
  const n = norm(nome);
  if (isOleo(nome)) return true;
  const blocked = [
    'hidrat', 'creme', 'locao', 'body splash', 'body spray', 'shampoo', 'condicion',
    'sabonete', 'esfoliante', 'maquiag', 'batom', 'sombra', 'blush', 'delineador',
    'primer', 'gloss', 'serum', 'serum facial', 'fixador', 'leave in', 'difusor',
    'vela', 'esmalte', 'demaquil', 'pore +', 'retinol shot', 'hyaluronic', 'kojic',
    'peptide serum', 'niacinamide', 'pdrn'
  ];
  return blocked.some(k => n.includes(k));
}

/** Kits explicitamente nomeados como miniatura (ex.: Kit Pride Miniatura) ficam em Miniaturas mesmo se o volume rotulado for >50ml. */
function isKitMiniaturaNamed(nome) {
  const n = norm(nome);
  return n.includes('kit') && n.includes('miniatura');
}

function isMiniatura(nome, volume, categoria) {
  // Sessão Miniaturas: perfumes até 50ml (+ kits nomeados "miniatura")
  if (isNonPerfumeCosmetic(nome)) return false;
  const v = parseVolumeMl(volume, nome);
  if (Number.isFinite(v) && v > 50 && !isKitMiniaturaNamed(nome)) return false;
  const n = norm(nome); const cat = norm(categoria || '');
  if (n.includes('mini ') || n.includes('miniatura') || n.includes('mini-')) return true;
  if (cat.includes('miniatura')) return true;
  if (Number.isFinite(v) && v <= 50) return true;
  return false;
}

function isOleoCliveDorris(nome, brand) { return norm(brand).includes('clive') && norm(nome).includes('oleo'); }
function isKitLattafa(nome, brand) { return norm(brand).includes('lattafa') && norm(nome).includes('kit'); }
function isKitMusaman(nome) { return norm(nome).includes('kit musaman'); }
function isKitVulcanOuMiniatura9(nome) { 
  const n = norm(nome); 
  // Kit Vulcan, Kit Miniatura 9 e Kit Miniatura Sabah — mesma regra (+130 / +125)
  return n.includes('kit vulcan') || (n.includes('vulcan') && n.includes('kit'))
    || n.includes('kit miniatura 9')
    || (n.includes('kit miniatura') && n.includes('sabah'))
    || (n.includes('kit') && n.includes('sabah') && (n.includes('miniatura') || n.includes('mini')));
}
function isKit2em1(nome) { return norm(nome).includes('kit 2 em 1'); }
function isMiniaturaBolsa(nome) { return norm(nome).includes('bolsa'); }

function calcularPrecoMiniatura(nome, brand, volume, categoria, precoVarejoOrig, precoAtacadoOrig) {
  // Kits de perfume com quatro peças usam a regra de acréscimo do Kit Vulcan,
  // sempre sobre a base original da fonte e sem copiar preços de outro SKU.
  if (isFourPiecePerfumeKit(nome, categoria)) {
    return calculateFourPiecePerfumeKitPrices(precoVarejoOrig, precoAtacadoOrig);
  }

  // Brand Collection (Imarat ou API Brand): SEMPRE a mesma regra priceBrand —
  // evita diferença de preço no catálogo entre as duas fontes.
  if (isBrandCollectionProduct(nome, brand, categoria)) {
    const session = brandSessionFromMeta(nome, brand, categoria);
    const arabicMini = session === 'ARABIC COLLECTION' && /25\s*ML/i.test(String(nome || ''));
    // priceBrand usa um único "orig"; para Imarat há varejo e atacado de origem —
    // aplicamos a regra sobre cada base quando não for preço fixo de sessão.
    if (session === 'TUBETES BRAND' || arabicMini) {
      return priceBrand(Number(precoVarejoOrig) || 0, arabicMini, session);
    }
    const ov = Number(precoVarejoOrig) || 0;
    const oa = Number(precoAtacadoOrig) || 0;
    // Mesma lógica de faixas do priceBrand, espelhada em varejo e atacado de origem
    if (ov <= 100) {
      return { varejo: fmtBRL(ov + 60), atacado: fmtBRL((oa || ov) + 40) };
    }
    return { varejo: fmtBRL(ov + 90), atacado: fmtBRL((oa || ov) + 70) };
  }

  if (!isMiniatura(nome, volume, categoria)) return { varejo: fmtBRL(precoVarejoOrig + 30), atacado: fmtBRL(precoAtacadoOrig + 30) };
  
  const n = norm(nome); const b = norm(brand);
  
  // --- REGRAS DE PREÇO FIXO ---
  if (isKit2em1(nome)) return { varejo: fmtBRL(85), atacado: fmtBRL(55) };
  if (isMiniaturaBolsa(nome)) return { varejo: fmtBRL(65), atacado: fmtBRL(45) };
  if (isOleoCliveDorris(nome, brand)) return { varejo: fmtBRL(55), atacado: fmtBRL(44) };
  
  // --- REGRAS DE ACRÉSCIMO ---
  if (isKitVulcanOuMiniatura9(nome)) return { varejo: fmtBRL(precoVarejoOrig + 130), atacado: fmtBRL(precoAtacadoOrig + 125) };
  if (isKitMusaman(nome)) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 65) };
  if (isKitLattafa(nome, brand)) return { varejo: fmtBRL(precoVarejoOrig + 110), atacado: fmtBRL(precoAtacadoOrig + 90) };
  
  if (b.includes('orientica')) return { varejo: fmtBRL(precoVarejoOrig + 75), atacado: fmtBRL(precoAtacadoOrig + 45) };
  // Afeer pode vir sem a marca estruturada na API; reconhecer também pelo nome do produto.
  if (b.includes('afeer') || n.includes('afeer')) return { varejo: fmtBRL(precoVarejoOrig + 40), atacado: fmtBRL(precoAtacadoOrig + 30) }; 
  if (b.includes('clive')) return { varejo: fmtBRL(precoVarejoOrig + 70), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('only')) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('armaf')) return { varejo: fmtBRL(precoVarejoOrig + 70), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('lattafa')) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('mais you')) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('maison')) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('meryam') || n.includes('meryam')) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('french')) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('al wataniah')) return { varejo: fmtBRL(precoVarejoOrig + 70), atacado: fmtBRL(precoAtacadoOrig + 45) };
  if (b.includes('arabic')) return { varejo: fmtBRL(precoVarejoOrig + 70), atacado: fmtBRL(precoAtacadoOrig + 40) };
  if (b.includes('club woman') || n.includes('club woman')) return { varejo: fmtBRL(precoVarejoOrig + 75), atacado: fmtBRL(precoAtacadoOrig + 45) };
  
  if (b.includes('outros') || b.includes('outra')) return { varejo: fmtBRL(precoVarejoOrig + 60), atacado: fmtBRL(precoAtacadoOrig + 40) };

  return { varejo: fmtBRL(precoVarejoOrig + 30), atacado: fmtBRL(precoAtacadoOrig + 30) };
}

function volumeFrom(sizeMl, nome) {
  if (sizeMl) return `${sizeMl}ml`;
  const m = String(nome).toUpperCase().match(/(\d+(?:[.,]\d+)?)\s*ML\b/);
  if (m) return m[1].replace(',', '.') + 'ml';
  const g = String(nome).toUpperCase().match(/(\d+)\s*G\b/);
  if (g) return g[1] + 'g';
  return '—';
}

function genderLine(g) {
  const x = String(g || '').toLowerCase();
  if (x.includes('fem')) return 'feminino';
  if (x.includes('masc') || x === 'men' || x === 'masculino') return 'masculino';
  return 'unissex';
}

function notesToText(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') return notes.trim();
  const top = (notes.top || notes.saida || []).join(', ');
  const heart = (notes.heart || notes.coracao || []).join(', ');
  const base = (notes.base || notes.fundo || []).join(', ');
  const parts = [];
  if (top) parts.push('Saída: ' + top);
  if (heart) parts.push('Coração: ' + heart);
  if (base) parts.push('Fundo: ' + base);
  return parts.join(' | ');
}

// No catálogo público, a marca genérica "Imarat" deve ser apresentada como Empório A.R.
// Normalização final: remove espaços externos de todas as marcas públicas.
function marcaPublicaImarat(brand) {
  const valor = limparTexto(brand || 'Outros').trim();
  return norm(valor) === 'imarat' ? 'Empório A.R' : valor;
}

function ensureBrandGroup(DATA, line, brand, cat) {
  DATA[line] = DATA[line] || [];
  let g = DATA[line].find((x) => x.brand === brand && x.cat === cat);
  if (!g) { g = { cat, brand, items: [] }; DATA[line].push(g); }
  return g;
}


/** Remove da sessão Miniaturas tudo que não é perfume ≤50ml e realoca. */
function sanitizeMiniaturasSession(DATA) {
  let moved = 0;
  for (const [line, groups] of Object.entries(DATA || {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      if (!norm(g.cat).includes('miniatura')) continue;
      const stay = [];
      const leave = [];
      for (const it of Array.isArray(g.items) ? g.items : []) {
        const v = parseVolumeMl(it.volume, it.nome);
        const okMini = isMiniatura(it.nome, it.volume, g.cat)
          && !isNonPerfumeCosmetic(it.nome)
          && (!Number.isFinite(v) || v <= 50 || isKitMiniaturaNamed(it.nome));
        if (okMini) stay.push(it);
        else leave.push(it);
      }
      g.items = stay;
      for (const it of leave) {
        const destCat = isOleo(it.nome) ? 'Óleos' : 'Perfumes';
        const dest = ensureBrandGroup(DATA, line, g.brand, destCat);
        dest.items = Array.isArray(dest.items) ? dest.items : [];
        dest.items.push(it);
        moved++;
        console.log('MINIATURA REALOCADA: ' + JSON.stringify({
          de: g.cat, para: destCat, marca: g.brand, nome: it.nome, volume: it.volume
        }));
      }
    }
  }
  console.log(`Itens realocados fora de Miniaturas (não-perfume ou >50ml): ${moved}`);
  return moved;
}


function mapBrandSession(raw) {
  const n = norm(raw);
  if (!n) return null;
  if (n.includes('arabic collection') || n === 'arabic') return 'ARABIC COLLECTION';
  if (n.includes('sapatinho')) return 'SAPATINHO GOOD GIRL';
  if (n.includes('flaconete')) return 'FLACONETE BRAND';
  if (n.includes('tubete')) return 'TUBETES BRAND';
  if (n.includes('dream brand') || (n.includes('dream') && n.includes('80'))) return 'DREAM BRAND 80/100ML';
  if (n.includes('colecao dream') || n.includes('coleçao dream') || n === 'colecao dream') return 'COLEÇÂO DREAM';
  if (n.includes('colecao brand') || n.includes('coleçao brand')) return 'COLEÇÃO BRAND';
  if (n.includes('beauty brand')) return 'BEAUTY BRAND';
  if (n.includes('body splah') || n.includes('body splash')) {
    if (n.includes('dream') || n.includes('maison') || n.includes('brand body')) return null;
    return 'BODY SPLASH';
  }
  // nome do produto às vezes traz tubete sem categoria
  return null;
}

function isAllowedBrandProduct(p) {
  if (mapBrandSession(p.categoria_nome || p.categoria || '') != null) return true;
  const nome = norm(p.nome || p.name || '');
  return nome.includes('tubete');
}
function brandDisponivel(p) {
  if (p.status === false) return 'Não';
  if (p.controlar_estoque && p.total_estoque != null && Number(p.total_estoque) <= 0) return 'Não';
  return 'Sim';
}
function isArabicMiniBrand(p, session) { return session === 'ARABIC COLLECTION' && /25\s*ML/i.test(String(p.nome || '')); }


/** Produtos Brand Collection (Imarat ou API Brand) — mesma regra de preço. */
function isBrandCollectionProduct(nome, brand, categoria) {
  const b = norm(String(brand || ''));
  const n = norm(String(nome || ''));
  const c = norm(String(categoria || ''));
  if (c === 'brand' || c.startsWith('brand ')) return true;
  if (b.includes('brand collection') || b.includes('colecao brand') || b.includes('coleção brand')) return true;
  if (b === 'brand' || b.startsWith('brand ')) return true;
  // Imarat: "Miniatura Brand 005", "Brand Collection 116", etc.
  if (/\bminiatura\s+brand\b/.test(n) || /\bbrand\s+collection\b/.test(n)) return true;
  if (/^brand\s+\d{2,4}\b/.test(n) || /\bbrand\s+\d{2,4}\b/.test(n)) return true;
  // Flaconete / tubete brand tratados por session em priceBrand
  if (b.includes('flaconete brand') || b.includes('tubetes brand') || b.includes('dream brand')) return true;
  return false;
}

function brandSessionFromMeta(nome, brand, categoria) {
  const b = String(brand || '');
  const n = String(nome || '');
  const c = String(categoria || '');
  if (/tubete/i.test(b) || /tubete/i.test(n) || /tubete/i.test(c)) return 'TUBETES BRAND';
  if (/arabic/i.test(b) || /arabic/i.test(c)) return 'ARABIC COLLECTION';
  if (/flaconete/i.test(b) || /flaconete/i.test(n)) return 'FLACONETE BRAND';
  if (/dream/i.test(b) && /brand/i.test(b)) return 'DREAM BRAND';
  return 'COLEÇÃO BRAND';
}

function priceBrand(orig, isArabicMini, session) {
  // Regra única Brand Collection (API Brand e, via calcularPrecoMiniatura, Imarat)
  // Tubetes: preço fixo
  if (session === 'TUBETES BRAND' || (typeof session === 'string' && /tubete/i.test(session))) {
    return { varejo: '82,00', atacado: '58,00' };
  }
  if (isArabicMini) return { varejo: '125,00', atacado: '85,00' };
  if (orig <= 100) return { varejo: fmtBRL(orig + 60), atacado: fmtBRL(orig + 40) };
  return { varejo: fmtBRL(orig + 90), atacado: fmtBRL(orig + 70) };
}

async function fetchImaratList() {
  const all = [];
  let page = 1, total = 0, fetched = 0, prefixosMarcaRemovidos = 0, miniAfeerGrafiasNormalizadas = 0;
  for (let g = 0; g < 40; g++) {
    const res = await fetch(`${IMARAT_API}?page=${page}&perPage=60`, {
      headers: { 'User-Agent': 'EmporioAR-Sync/1.0', 'Accept': 'application/json', 'Accept-Charset': 'utf-8' },
    });
    if (!res.ok) throw new Error(`Imarat list HTTP ${res.status}`);
    const text = await res.text();
    const data = JSON.parse(text);
    total = data.total || total;
    const products = data.products || [];
    if (!products.length) break;
    for (const p of products) {
        p.name = limparTexto(p.name);
        if (p.brand) p.brand = limparTexto(p.brand);
        // O site raiz separa marca e nome comercial. Na linha Arabiyat Prestige,
        // "Prestige" não integra o nome Noiré Absolu: remover apenas quando vier
        // como prefixo redundante e a marca confirmar Arabiyat Prestige.
        if (norm(p.brand).includes('arabiyat prestige') && /^prestige\s+/i.test(String(p.name || ''))) {
          p.name = String(p.name).replace(/^prestige\s+/i, '').trim();
          prefixosMarcaRemovidos++;
        }
        // Grafia comercial confirmada pelo responsável: a variante "Atheri" é
        // incorreta; ambas as entradas da API devem convergir para Atherri.
        if (norm(p.brand).includes('afeer') && norm(p.name) === 'miniatura atheri afeer') {
          p.name = 'Miniatura Atherri Afeer';
          miniAfeerGrafiasNormalizadas++;
        }
        if (p.shortDesc) p.shortDesc = limparTexto(p.shortDesc);
        if (p.description) p.description = limparTexto(p.description);
    }
    all.push(...products);
    fetched += products.length;
    if (fetched >= total || products.length < 60) break;
    page++;
  }
  if (total && fetched < total) {
    throw new Error(`Paginação Imarat incompleta: recebidos ${fetched} de ${total} produtos. Sincronização interrompida para evitar limpeza com lista parcial.`);
  }
  console.log(`Prefixos de marca removidos do nome Imarat (Arabiyat Prestige): ${prefixosMarcaRemovidos}`);
  console.log(`Grafias Atheri Afeer normalizadas para Miniatura Atherri Afeer: ${miniAfeerGrafiasNormalizadas}`);
  return all;
}

function imaratImagesFrom(p, detail) {
  const out = [];
  const push = (u) => {
    if (!u) return;
    let s = String(u.url || u.src || u || '').trim();
    if (!s) return;
    if (!s.startsWith('http')) s = resolveImaratImageUrl(s, IMARAT_ORIGIN);
    if (!out.includes(s)) out.push(s);
  };
  if (detail && Array.isArray(detail.images)) detail.images.forEach(push);
  if (p) {
    push(p.image);
    push(p.hoverImage);
    if (Array.isArray(p.images)) p.images.forEach(push);
  }
  return out;
}


/** Extrai "combina com este" da API Imarat (detail.related) para o catálogo. */
function relacionadosFromImaratDetail(detail) {
  const list = Array.isArray(detail?.related) ? detail.related : [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const nome = limparTexto(r.name || r.nome || '');
    if (!nome) continue;
    const brandRaw = limparTexto(r.brand || r.brandName || '');
    const brand = norm(brandRaw) === 'imarat' ? 'Empório A.R' : (brandRaw || '').toUpperCase() || 'OUTROS';
    const volume = volumeFrom(r.sizeMl ?? r.volume, nome);
    const key = `${norm(nome)}|${volumeMatch(volume, nome)}|${norm(brand)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      nome,
      volume: volume || '—',
      brand,
      id_origem: r.id != null ? String(r.id) : undefined,
    });
    if (out.length >= 8) break;
  }
  return out;
}

async function fetchImaratDetail(slug) {
  try {
    const res = await fetch(`${IMARAT_API}/${encodeURIComponent(slug)}`, {
      headers: { 'User-Agent': 'EmporioAR-Sync/1.0', 'Accept': 'application/json', 'Accept-Charset': 'utf-8' },
    });
    if (!res.ok) return null;
    const text = await res.text();
    const detail = JSON.parse(text);
    if (detail) {
        detail.name = limparTexto(detail.name);
        if (detail.notes) detail.notes = { top: (detail.notes.top||[]).map(limparTexto), heart: (detail.notes.heart||[]).map(limparTexto), base: (detail.notes.base||[]).map(limparTexto) };
        if (detail.shortDesc) detail.shortDesc = limparTexto(detail.shortDesc);
        if (detail.description) detail.description = limparTexto(detail.description);
    }
    return detail;
  } catch { return null; }
}

async function fetchBrandRequest(url, options, retries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, options);
      if (response.status >= 500 && attempt < retries) {
        throw new Error(`Brand HTTP ${response.status}`);
      }
      return response;
    } catch (error) {
      lastErr = error;
      if (attempt === retries) break;
      const wait = 1200 * attempt;
      console.warn(`Brand retry ${attempt}/${retries} em ${wait}ms: ${error.message}`);
      await sleep(wait);
    }
  }
  throw lastErr;
}

async function fetchBrandList() {
  const all = [];
  const warm = await fetchBrandRequest(`${BRAND_BASE}/c/atacado/${BRAND_SELLER}`, { headers: { 'User-Agent': 'EmporioAR-Sync/1.0' } });
  const setCookie = warm.headers.get('set-cookie') || '';
  const cookie = setCookie.split(',').map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');

  let completed = false;
  for (let page = 1; page <= 80; page++) {
    const res = await fetchBrandRequest(`${BRAND_BASE}/c/atacado/carregar_produtos/${page}/todas/${BRAND_SELLER}`, {
      method: 'POST',
      headers: {
        'User-Agent': 'EmporioAR-Sync/1.0', 'Accept': 'application/json', 'Content-Type': 'application/json',
        Referer: `${BRAND_BASE}/c/atacado/${BRAND_SELLER}`, Origin: BRAND_BASE, 'X-Requested-With': 'XMLHttpRequest',
        'Accept-Charset': 'utf-8', ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({ pagina_especifica: '' }),
    });
    if (!res.ok) throw new Error(`Brand HTTP ${res.status} na página ${page}`);
    const text = await res.text();
    const data = JSON.parse(text);
    const products = Array.isArray(data) ? data : data.produtos || [];
    if (!products.length) { completed = true; break; }
    if (page === 80) throw new Error('Brand atingiu o limite de 80 páginas sem fim confirmado');
    for (const p of products) {
        p.nome = limparTexto(p.nome);
        if (p.descricao) p.descricao = limparTexto(p.descricao);
    }
    all.push(...products);
  }
  if (!completed) throw new Error('Paginação Brand incompleta; origem não foi percorrida até o fim.');
  return all;
}

// ========== SOPHIA MODA (ROUPAS) ==========
// Fallback: domínio próprio → FacilZap (resolveSophiaBase escolhe a que responde JSON)
const SOPHIA_CANDIDATES = [process.env.SOPHIA_PRIMARY_URL, process.env.SOPHIA_FALLBACK_URL].filter(Boolean);
const SOPHIA_FALLBACK_ORIGIN = process.env.SOPHIA_FALLBACK_ORIGIN;
let SOPHIA_BASE = SOPHIA_CANDIDATES[0];
const SOPHIA_LOJA = 'lojavendedoras';
const SOPHIA_CATEGORIES = [
  { id: '108042', nome: 'VESTIDOS' },
  { id: '108328', nome: 'MACACÃO/MACAQUINHOS' },
  { id: '108333', nome: 'CONJUNTOS' },
  { id: '108339', nome: 'BLUSA/CAMISA/CROPPED' },
  { id: '108338', nome: 'CALÇA/SHORT' },
  { id: '379539', nome: 'URBANA JEANS' },
];
const ADD_ROUPAS = process.env.ADD_ROUPAS !== '0';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function calcPrecosRoupas(precoBase) {
  const base = Number(String(precoBase).replace(',', '.')) || 0;
  let atacado, varejo;
  if (base > 50) {
    atacado = base + 50;
    varejo = base + 70;
  } else {
    atacado = base + 40;
    varejo = base + 60;
  }
  const fmt = (n) => n.toFixed(2).replace('.', ',');
  return { atacado: fmt(atacado), varejo: fmt(varejo), base };
}

function limparDescricaoSophia(html) {
  if (!html) return '';
  return decodeHtmlEntities(String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

async function fetchSophiaWithRetry(url, options, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, options);
      const text = await res.text();
      if (!text || text.trim().length < 10) {
        throw new Error('resposta vazia (bloqueio anti-robô)');
      }
      // HTML em vez de JSON = bloqueio
      if (text.trimStart().startsWith('<') || text.includes('<html') || text.includes('window.location')) {
        throw new Error('HTML recebido em vez de JSON (bloqueio anti-robô)');
      }
      const data = JSON.parse(text);
      return { res, data };
    } catch (e) {
      lastErr = e;
      const wait = 1500 * (i + 1) + Math.floor(Math.random() * 800);
      console.log(`  ⏳ Sophia retry ${i + 1}/${retries} em ${wait}ms: ${e.message}`);
      await sleep(wait);
    }
  }
  throw lastErr;
}


/** Escolhe base Sophia que devolve JSON (próprio ou FacilZap) */
async function resolveSophiaBase(UA) {
  for (const base of SOPHIA_CANDIDATES) {
    try {
      const warm = await fetch(`${base}/c/atacado/${SOPHIA_LOJA}`, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        },
      });
      let cookie = '';
      const setCookie = warm.headers.getSetCookie?.() || [];
      if (setCookie.length) {
        cookie = setCookie.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
      } else {
        const sc = warm.headers.get('set-cookie') || '';
        cookie = sc
          .split(/,(?=[^;]+?=)/)
          .map((c) => c.split(';')[0].trim())
          .filter(Boolean)
          .join('; ');
      }
      await warm.text().catch(() => {});

      const probeUrl = `${base}/c/atacado/carregar_produtos/1/108042/${SOPHIA_LOJA}?mobile=0`;
      const origin = base === SOPHIA_CANDIDATES[1] ? SOPHIA_FALLBACK_ORIGIN : base;
      const res = await fetch(probeUrl, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${base}/c/atacado/${SOPHIA_LOJA}`,
          Origin: origin,
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: '',
      });
      const text = await res.text();
      if (!text || text.trimStart().startsWith('<') || text.includes('window.location') || text.includes('<html')) {
        console.log(`  Sophia ${base}: HTML/redirect — próxima`);
        continue;
      }
      const data = JSON.parse(text);
      const n = Array.isArray(data.produtos) ? data.produtos.length : 0;
      if (!n) {
        console.log(`  Sophia ${base}: JSON sem produtos — próxima`);
        continue;
      }
      SOPHIA_BASE = base;
      console.log(`  ✓ Sophia base ativa: ${base} (probe ${n} produtos)`);
      return { base, cookie };
    } catch (e) {
      console.log(`  Sophia ${base}: ${e.message}`);
    }
  }
  throw new Error('Nenhuma base Sophia respondeu JSON (sophiamoda.com.br e FacilZap)');
}

async function fetchSophiaRoupas() {
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

  // Escolhe base viva (próprio ou FacilZap) + cookie
  const resolved = await resolveSophiaBase(UA);
  const cookie = resolved.cookie || '';
  const origin = SOPHIA_BASE === SOPHIA_CANDIDATES[1] ? SOPHIA_FALLBACK_ORIGIN : SOPHIA_BASE;

  const headers = {
    'User-Agent': UA,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
    Origin: origin,
    Referer: `${SOPHIA_BASE}/c/atacado/${SOPHIA_LOJA}`,
    'X-Requested-With': 'XMLHttpRequest',
    ...(cookie ? { Cookie: cookie } : {}),
  };

  const groups = [];

  for (const cat of SOPHIA_CATEGORIES) {
    console.log(`  Categoria Roupas: ${cat.nome}`);
    const items = [];
    let completed = false;
    for (let page = 1; page <= 8; page++) {
      const url = `${SOPHIA_BASE}/c/atacado/carregar_produtos/${page}/${cat.id}/${SOPHIA_LOJA}?mobile=0`;
      try {
        const { data } = await fetchSophiaWithRetry(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ pagina_especifica: 'categoria' }),
        });

        const produtos = data.produtos || [];
        if (!produtos.length) { completed = true; break; }

        for (const p of produtos) {
          const precoBase =
            p.preco_por ?? p.preco ?? p.preco_de ?? p.valor ?? 0;
          const { atacado, varejo } = calcPrecosRoupas(precoBase);

          const SOPHIA_IMG_BASE = CDN_IMAGE_BASE;
          const toAbsImg = (u) => {
            if (!u) return '';
            const s = String(u.url || u).trim();
            if (!s) return '';
            if (s.startsWith('http://') || s.startsWith('https://')) return s;
            return SOPHIA_IMG_BASE + s.replace(/^\//, '');
          };
          const imagens = Array.isArray(p.imagens)
            ? p.imagens.map(toAbsImg).filter(Boolean)
            : [];
          const foto = imagens[0] || toAbsImg(p.imagem) || toAbsImg(p.foto) || '';

          const estoqueMap = p.estoque || {};
          const varDict = p.variacoes || {};
          const variacoes = Object.entries(varDict).map(([vid, vinfo]) => ({
            id: String(vid),
            nome: limparTexto((vinfo && vinfo.nome) || '').trim() || String(vid),
            cor: (vinfo && vinfo.cor) || null,
            estoque: Number(estoqueMap[vid] ?? estoqueMap[String(vid)] ?? 0) || 0,
          }));
          const totalEstoque =
            Number(p.total_estoque) ||
            variacoes.reduce((s, v) => s + v.estoque, 0);

          const descricao = limparDescricaoSophia(
            p.descricao || p.descricao_completa || p.informacoes || ''
          );

          items.push({
            nome: limparTexto(p.nome || p.titulo || 'Produto'),
            volume: '—',
            varejo,
            atacado,
            disponivel: totalEstoque > 0 ? 'Sim' : 'Não',
            notas: descricao,
            foto,
            fotos: imagens.length ? imagens : foto ? [foto] : [],
            badge: '',
            fonte: 'roupas',
            id_origem: String(p.id || ''),
            total_estoque: totalEstoque,
            variacoes,
          });
        }

        console.log(`    página ${page}: +${produtos.length}`);
        if (data.acao === 'sem_mais_produtos') { completed = true; break; }
        if (page === 8) throw new Error(`limite de 8 páginas atingido em ${cat.nome} sem marcador de fim`);
        await sleep(600 + Math.floor(Math.random() * 400));
      } catch (e) {
        throw new Error(`Sophia ${cat.nome} página ${page} falhou: ${e.message}`);
      }
    }
    if (!completed) throw new Error(`paginação Sophia incompleta em ${cat.nome}`);

    if (items.length) {
      groups.push({
        cat: cat.nome,
        cat_id: cat.id,
        brand: 'Empório A.R',
        items,
      });
    }
    await sleep(800);
  }

  return groups;
}


// ========== FRANNY (ROUPAS) ==========
const FRANNY_BASE = process.env.FRANNY_BASE_URL;
const FRANNY_LOJA = '62999336607';
const FRANNY_CATEGORIES = [
  { id: '265229', nome: 'VESTIDOS' },
  { id: '265231', nome: 'CONJUNTOS' },
  { id: '347434', nome: 'BLUSA/CAMISA/CROPPED' },
  { id: '265225', nome: 'BLUSA/CAMISA/CROPPED' },
  { id: '304447', nome: 'CALÇA/SHORT' },
  { id: '265226', nome: 'CALÇA/SHORT' },
  { id: '265230', nome: 'CALÇA/SHORT' },
  { id: '265227', nome: 'SAIAS' },
  { id: '265228', nome: 'BODY' },
  { id: '266049', nome: 'JAQUETAS' },
];
const ADD_FRANNY = process.env.ADD_FRANNY !== '0';
const ADD_ACESSORIOS = process.env.ADD_ACESSORIOS !== '0';

const FACILZAP_IMG = CDN_IMAGE_BASE;

function toAbsFacilImg(u) {
  if (!u) return '';
  const s = String(u.url || u).trim();
  if (!s) return '';
  if (s.startsWith('http://') || s.startsWith('https://')) return s;
  return FACILZAP_IMG + s.replace(/^\//, '');
}

function limparDescricaoHtml(html) {
  if (!html) return '';
  return decodeHtmlEntities(String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

async function warmFacilZap(base, loja) {
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
  const res = await fetch(`${base}/c/atacado/${loja}`, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
  });
  const cookies = [];
  const list = res.headers.getSetCookie?.() || [];
  for (const c of list) cookies.push(c.split(';')[0]);
  if (!cookies.length) {
    const one = res.headers.get('set-cookie');
    if (one) cookies.push(one.split(';')[0]);
  }
  await res.text().catch(() => {});
  return cookies.join('; ');
}

async function fetchFacilZapPage(base, loja, catId, page, cookie) {
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
  const url = `${base}/c/atacado/carregar_produtos/${page}/${catId}/${loja}?mobile=0`;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: base,
          Referer: `${base}/c/atacado/${loja}`,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json, text/javascript, */*; q=0.01',
          Cookie: cookie || '',
        },
        body: '',
      });
      if (!res.ok) {
        const error = new Error(`HTTP ${res.status}`);
        if (res.status < 500 && res.status !== 429) throw error;
        throw error;
      }
      const text = await res.text();
      if (!text || text.trimStart().startsWith('<') || text.includes('window.location')) {
        throw new Error('HTML/redirect da Sophia (não JSON)');
      }
      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      const retryable = /HTTP 5\d\d|HTTP 429|fetch failed|network|timeout|ECONNRESET|ETIMEDOUT/i.test(String(error?.message || error));
      if (!retryable || attempt === 3) throw error;
      console.warn(`FacilZap HTTP instável; tentativa ${attempt + 1}/3 na página ${page}: ${error.message}`);
      await sleep(900 * attempt);
    }
  }
  throw lastError || new Error('Falha desconhecida na coleta FacilZap');
}

function normalizeFacilZapProduct(p, idPrefix = '') {
  const precoBase = p.preco_por ?? p.preco ?? p.preco_de ?? p.valor ?? 0;
  const { atacado, varejo } = calcPrecosRoupas(precoBase);
  const imagens = Array.isArray(p.imagens) ? p.imagens.map(toAbsFacilImg).filter(Boolean) : [];
  const foto = imagens[0] || toAbsFacilImg(p.imagem) || toAbsFacilImg(p.foto) || '';
  const estoqueMap = p.estoque || {};
  const varDict = p.variacoes || {};
  const variacoes = Object.entries(varDict).map(([vid, vinfo]) => ({
    id: String(vid),
    nome: limparTexto((vinfo && vinfo.nome) || '').trim() || String(vid),
    cor: (vinfo && vinfo.cor) || null,
    estoque: Number(estoqueMap[vid] ?? estoqueMap[String(vid)] ?? 0) || 0,
  }));
  const totalEstoque =
    Number(p.total_estoque) || variacoes.reduce((s, v) => s + v.estoque, 0);
  const id = String(p.id || '');
  return {
    nome: limparTexto(p.nome || p.titulo || 'Produto'),
    volume: '—',
    varejo,
    atacado,
    disponivel: totalEstoque > 0 ? 'Sim' : 'Não',
    notas: limparDescricaoHtml(p.descricao || p.descricao_completa || ''),
    foto,
    fotos: imagens.length ? imagens : foto ? [foto] : [],
    badge: '',
    fonte: 'roupas',
    id_origem: idPrefix ? `${idPrefix}${id}` : id,
    total_estoque: totalEstoque,
    variacoes,
  };
}

async function fetchFrannyRoupas() {
  console.log('  Warm-up Franny...');
  let cookie = await warmFacilZap(FRANNY_BASE, FRANNY_LOJA);
  const byId = new Map();
  for (const cat of FRANNY_CATEGORIES) {
    console.log(`  Franny cat ${cat.nome} (${cat.id})`);
    let completed = false;
    for (let page = 1; page <= 30; page++) {
      try {
        const data = await fetchFacilZapPage(FRANNY_BASE, FRANNY_LOJA, cat.id, page, cookie);
        const produtos = data.produtos || [];
        if (!produtos.length) { completed = true; break; }
        let novo = 0;
        for (const p of produtos) {
          const id = String(p.id || '');
          if (!id || byId.has(id)) continue;
          const item = normalizeFacilZapProduct(p, 'franny-');
          item.cat = cat.nome;
          byId.set(id, item);
          novo++;
        }
        console.log(`    p${page}: +${novo}`);
        if (produtos.length < 5) { completed = true; break; }
        if (page === 30) throw new Error(`limite de 30 páginas atingido em ${cat.nome}`);
        await sleep(400 + Math.floor(Math.random() * 300));
      } catch (e) {
        throw new Error(`Franny ${cat.nome} página ${page} falhou: ${e.message}`);
      }
    }
    if (!completed) throw new Error(`paginação Franny incompleta em ${cat.nome}`);
    await sleep(500);
  }
  const byCat = new Map();
  for (const item of byId.values()) {
    const cat = item.cat || 'OUTROS';
    delete item.cat;
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(item);
  }
  const groups = [];
  for (const [cat, items] of byCat) {
    items.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    groups.push({ cat, brand: 'Empório A.R', items });
  }
  console.log(`  Franny total: ${byId.size} produtos`);
  return groups;
}

/** Mescla grupos de roupas por categoria; itens por id_origem (não apaga Franny) */

/** Marca produto novo para vitrine Lançamentos (3 dias no front) */
function stampNovoDesde(obj, isNew, prev) {
  if (!obj) return obj;
  if (isNew) {
    obj.novoDesde = new Date().toISOString();
    if (!obj.badge) obj.badge = 'Novo';
  } else if (prev && prev.novoDesde) {
    obj.novoDesde = prev.novoDesde;
  }
  return obj;
}


/** Remove duplicatas de roupas entre Franny, Sophia e legacy-gist (mesmo nome). */
function dedupeRoupasCrossSource(roupasGroups) {
  const normName = (s) => String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[“”"']/g, '')
    .trim();
  const score = (item) => {
    const fonte = item?.fonte || '';
    const oid = String(item?.id_origem || '');
    let sc = 0;
    if (fonte !== 'legacy-gist' && oid) sc += 100;
    if (oid.startsWith('franny-')) sc += 10;
    if (String(item?.disponivel || '').toLowerCase() === 'sim') sc += 20;
    const est = Number(item?.total_estoque);
    if (Number.isFinite(est)) sc += Math.min(est, 50);
    const fotos = Array.isArray(item?.fotos) ? item.fotos.length : 0;
    sc += Math.min(fotos, 10);
    if (Array.isArray(item?.variacoes) && item.variacoes.length) sc += 5;
    return sc;
  };

  const entries = [];
  for (let gi = 0; gi < (roupasGroups || []).length; gi++) {
    const g = roupasGroups[gi];
    for (let ii = 0; ii < (g.items || []).length; ii++) {
      entries.push({ gi, ii, item: g.items[ii] });
    }
  }
  const byKey = new Map();
  for (const e of entries) {
    const k = normName(e.item?.nome);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  const drop = new Set();
  let removed = 0;
  for (const [, lst] of byKey) {
    if (lst.length < 2) continue;
    const ranked = [...lst].sort((a, b) => score(b.item) - score(a.item));
    for (const loser of ranked.slice(1)) {
      drop.add(`${loser.gi}:${loser.ii}`);
      removed++;
    }
  }
  const out = [];
  for (let gi = 0; gi < (roupasGroups || []).length; gi++) {
    const g = roupasGroups[gi];
    const items = [];
    for (let ii = 0; ii < (g.items || []).length; ii++) {
      if (drop.has(`${gi}:${ii}`)) continue;
      items.push(g.items[ii]);
    }
    if (items.length) out.push({ ...g, items });
  }
  if (removed) console.log(`Roupas cross-source dedupe: ${removed} duplicata(s) removida(s)`);
  return out;
}

function mergeRoupasGroups(listOfGroupArrays, prevRoupas = []) {
  const prevById = new Map();
  for (const g of prevRoupas || []) {
    for (const it of g.items || []) {
      const oid = String(it.id_origem || '');
      if (oid) prevById.set(oid, it);
    }
  }
  const byCat = new Map();
  const seenIds = new Set();
  for (const groups of listOfGroupArrays) {
    for (const g of groups || []) {
      const cat = g.cat || 'OUTROS';
      if (!byCat.has(cat)) {
        byCat.set(cat, { cat, brand: 'Empório A.R', cat_id: g.cat_id, items: [] });
      }
      const bucket = byCat.get(cat);
      for (const it of g.items || []) {
        const oid = String(it.id_origem || '');
        if (oid && seenIds.has(oid)) continue;
        if (oid) seenIds.add(oid);
        const prev = oid ? prevById.get(oid) : null;
        const isNew = Boolean(oid && !prev);
        bucket.items.push(stampNovoDesde({ ...it }, isNew, prev));
      }
    }
  }
  const out = [...byCat.values()];
  for (const g of out) g.items.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  out.sort((a, b) => a.cat.localeCompare(b.cat, 'pt-BR'));
  return out;
}

// ========== DANDE (ACESSÓRIOS) ==========
const DANDE_BASE = process.env.DANDE_BASE_URL;
function dandePathOnly(value) {
  if (!value) return '';
  try { const parsed = new URL(String(value), DANDE_BASE); return parsed.pathname + parsed.search; }
  catch { return ''; }
}

const DANDE_SCRAPE_COUNTS = new Map();
const DANDE_SCRAPE_IDS = new Map();
const DANDE_CATEGORIES = [
  { path: '/acessorios-de-cabelos/', nome: 'Acessórios de Cabelo' },
  { path: '/aneis1/', nome: 'Anéis' },
  { path: '/braceletes/', nome: 'Braceletes' },
  { path: '/brincos/', nome: 'Brincos' },
  { path: '/colares/', nome: 'Colares' },
  { path: '/conjuntos/', nome: 'Conjuntos' },
  { path: '/lancamentos/', nome: 'Lançamentos' },
  { path: '/masculino/', nome: 'Masculinos' },
  { path: '/prata-925/', nome: 'Prata 925' },
  { path: '/pulseiras/', nome: 'Pulseiras' },
  { path: '/semijoia-italiana/', nome: 'Semijoia Italiana' },
  { path: '/tornozeleiras1/', nome: 'Tornozeleiras' },
];

function calcPrecosAcessorios(precoBase) {
  // Regra Dande (acessórios) — sempre sobre o preço base do site raiz:
  //   base >= 50 → atacado = base×2,5 | varejo = base×3,0
  //   base <  50 → atacado = base×3,0 | varejo = base×4,0
  const base = Number(String(precoBase ?? '').replace(/[R$\s]/g, '').replace(',', '.')) || 0;
  const fmt = (n) => (Math.round(n * 100) / 100).toFixed(2).replace('.', ',');
  if (base <= 0) return { atacado: '0,00', varejo: '0,00', base: 0 };
  if (base >= 50) {
    return { atacado: fmt(base * 2.5), varejo: fmt(base * 3), base };
  }
  return { atacado: fmt(base * 3), varejo: fmt(base * 4), base };
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function upgradeDandeImg(u) {
  if (!u) return '';
  let s = String(u).trim();
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  s = s.replace('http://', 'https://');
  // prefer larger size
  s = s.replace(/-\d+-\d+(\.(?:jpg|jpeg|png|webp))/i, '-1024-1024$1');
  return s;
}

function mergeDandeImages(...groups) {
  const result = [];
  const seen = new Set();
  for (const group of groups) {
    const values = Array.isArray(group) ? group : [group];
    for (const value of values) {
      const url = upgradeDandeImg(value);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      result.push(url);
    }
  }
  return result;
}

function getDandeNextPageUrl(html, page) {
  const next = page + 1;
  const queryPage = new RegExp(`[?&]page=${next}(?:[&#]|$)`, 'i');
  const pathPage = new RegExp(`/page/${next}/?(?:[?#]|$)`, 'i');
  const anchors = [...String(html || '').matchAll(/<a\b[^>]*>/gi)];
  for (const match of anchors) {
    const tag = match[0];
    const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = decodeEntities(hrefMatch[1]);
    if (!/\brel=["']next["']/i.test(tag) && !queryPage.test(href) && !pathPage.test(href)) continue;
    try { return new URL(href, DANDE_BASE).toString(); } catch (_) {}
  }
  return '';
}

function hasDandeNextPage(html, page) {
  return Boolean(getDandeNextPageUrl(html, page));
}

async function fetchDandeCategoryPage(path, page = 1, expectedCategory = '', cacheBust = '', pageUrl = '', attempt = 0) {
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
  const baseUrl = String(DANDE_BASE || '').replace(/\/+$/, '') + '/';
  const defaultUrl = new URL(String(path || '').replace(/^\/+/, ''), baseUrl);
  if (page > 1) defaultUrl.searchParams.set('page', String(page));
  const requestUrl = new URL(pageUrl || defaultUrl.toString());
  // Evita cache e normaliza a base para não gerar rotas com barra dupla.
  if (cacheBust) requestUrl.searchParams.set('_dande_refresh', String(cacheBust));
  console.log(`    Dande request p${page}: ${requestUrl.pathname}${requestUrl.search}`);
  const res = await fetch(requestUrl.toString(), {
    cache: 'no-store',
    headers: {
      'User-Agent': UA,
      Accept: 'text/html',
      'Accept-Language': 'pt-BR,pt;q=0.9',
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  console.log(`    Dande response p${page}: ${res.url || requestUrl.toString()}`);
  const html = await res.text();
  const loadMoreAt = html.toLowerCase().indexOf('mostrar mais produtos');
  if (loadMoreAt >= 0) {
    console.log('DANDE_LOAD_MORE_MARKUP=' + html.slice(Math.max(0, loadMoreAt - 500), loadMoreAt + 500).replace(/\\s+/g, ' ').slice(0, 1200));
  }
  const paginationHints = [...html.matchAll(/.{0,100}(?:load.?more|show.?more|pagination|data-page|page=2|ajax).{0,100}/gi)]
    .slice(0, 8).map(match => match[0].replace(/\\s+/g, ' '));
  if (paginationHints.length) console.log('DANDE_PAGINATION_HINTS=' + JSON.stringify(paginationHints));
  if (expectedCategory) {
    const titleMatch = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
    const actualTitle = titleMatch
      ? norm(decodeEntities(titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' '))).replace(/s$/, '')
      : '';
    const expectedTitle = norm(expectedCategory).replace(/s$/, '');
    const normalizePath = value => String(value).replace(/\/+/g, '/').replace(/\/+$/, '');
    const requestedPath = normalizePath(path);
    const finalPath = normalizePath(new URL(res.url || requestUrl.toString()).pathname);
    const genericDandeTitle = actualTitle === 'dande acessorio' &&
      finalPath === requestedPath && /data-product-id="\d+"/.test(html);
    console.log(`DANDE_CATEGORY_TITLE expected="${expectedCategory}" actual="${actualTitle || 'ausente'}" finalPath="${finalPath}" genericFallback=${genericDandeTitle} attempt=${attempt + 1}`);
    if (genericDandeTitle && attempt < 2) {
      await sleep(1000 * (attempt + 1));
      return fetchDandeCategoryPage(path, page, expectedCategory, String(Date.now()) + '-' + String(attempt + 1), pageUrl, attempt + 1);
    }
    if (!actualTitle || actualTitle !== expectedTitle) {
      throw new Error(`resposta não corresponde à categoria esperada "${expectedCategory}" (título: "${actualTitle || 'ausente'}", rota final: "${finalPath}")`);
    }
  }
  return html;
}

function parseDandeListProducts(html) {
  const products = [];
  const names = {};
  const nameRe = /data-store="product-item-name-(\d+)"[^>]*>([^<]+)<\/div>/g;
  let nm;
  while ((nm = nameRe.exec(html))) {
    names[nm[1]] = decodeEntities(nm[2]).trim();
  }
  const ids = [];
  const idRe = /data-product-id="(\d+)"/g;
  let im;
  while ((im = idRe.exec(html))) {
    if (!ids.includes(im[1])) ids.push(im[1]);
  }
  // Só considera IDs que tenham nome de produto correspondente na listagem.
  // Evita capturar IDs de widgets, recomendações e blocos auxiliares do HTML.
  const productIds = ids.filter((id) => Object.prototype.hasOwnProperty.call(names, id));
  for (const id of productIds) {
    const pos = html.indexOf(`data-product-id="${id}"`);
    if (pos < 0) continue;
    const chunk = html.slice(pos, pos + 8000);
    let variants = [];
    const vm = chunk.match(/data-variants="([^"]*)"/i);
    if (vm) {
      try { variants = JSON.parse(decodeEntities(vm[1])); } catch (_) {}
    }
    let img = '';
    let preco = 0;
    if (Array.isArray(variants) && variants.length) {
      img = variants[0].image_url || '';
      if (img.startsWith('//')) img = 'https:' + img;
      img = upgradeDandeImg(img);
      preco = Number(variants[0].price_number || 0) || 0;
    }
    let url = '';
    const namePos = html.indexOf(`data-store="product-item-name-${id}"`);
    if (namePos >= 0) {
      const window = html.slice(Math.max(0, namePos - 3000), namePos + 400);
      const hm = window.match(/href="((?:https:\/\/dandejoias\.com)?\/produtos\/[^"]+)"/i);
      if (hm) {
        url = hm[1];
        if (url.startsWith('/')) url = DANDE_BASE + url;
      }
    }
    const nome = names[id] || '';
    products.push({ id, nome, url, preco, variants, img });
  }
  return products;
}

async function fetchDandeProductDetail(url) {
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
  });
  if (!res.ok) return null;
  const html = await res.text();
  let variants = [];
  const all = [...html.matchAll(/data-variants="([^"]*)"/g)];
  for (const mm of all) {
    try {
      const v = JSON.parse(decodeEntities(mm[1]));
      if (Array.isArray(v) && v.length) { variants = v; break; }
    } catch (_) {}
  }
  const descM = html.match(/itemprop=["']description["'][^>]*content=["']([^"']*)["']/i)
    || html.match(/<div[^>]*id=["']product-description["'][^>]*>([\s\S]*?)<\/div>/i);
  const desc = descM ? limparDescricaoHtml(decodeEntities(descM[1])) : '';
  const imgs = [];
  for (const im of html.matchAll(/data-image=["']([^"']+)["']/gi)) {
    const u = upgradeDandeImg(im[1]);
    if (u && !imgs.includes(u)) imgs.push(u);
  }
  for (const im of html.matchAll(/https:\/\/[^"'\s]+\/products\/\d+\/[^"'\s]+-1024-1024\.(?:jpg|jpeg|png|webp)/gi)) {
    const u = upgradeDandeImg(im[0]);
    if (u && !imgs.includes(u)) imgs.push(u);
  }
  const og = html.match(/property=["']og:image["'][^>]*content=["']([^"']+)["']/i);
  if (og) {
    const u = upgradeDandeImg(og[1]);
    if (u && !imgs.includes(u)) imgs.unshift(u);
  }
  return { variants, desc, imgs };
}

function dandeVariantsToVariacoes(variants) {
  return (variants || []).map((v) => {
    const opts = [v.option0, v.option1, v.option2].filter(Boolean);
    return {
      id: String(v.id || ''),
      nome: opts.length ? opts.join(' / ') : v.sku || 'Único',
      sku: v.sku || '',
      estoque: Number(v.stock) || 0,
    };
  });
}

async function fetchDandeAcessorios(existingGroups = []) {
  const existingById = new Map();
  for (const g of existingGroups || []) {
    for (const it of g.items || []) {
      if (it.id_origem) existingById.set(String(it.id_origem), it);
    }
  }

  const byId = new Map();
  for (const cat of DANDE_CATEGORIES) {
    console.log(`  Dande cat ${cat.nome}`);
    const seenCategoryIds = new Set();
    const seenPageSignatures = new Set();
    let categoryAdded = 0;
    const categoryIds = new Set();
    let completed = false;
    let nextPageUrl = '';
    for (let page = 1; page <= 80; page++) {
      try {
        let html = await fetchDandeCategoryPage(cat.path, page, cat.nome, '', nextPageUrl);
        let list = parseDandeListProducts(html);
        console.log(`DANDE_CATEGORY_SAMPLE category="${cat.nome}" page=${page} count=${list.length} sample=${list.slice(0, 8).map(p => `${p.id}:${p.nome}`).join(' || ')}`);
        if (!list.length) {
          if (page === 1) throw new Error('Dande retornou página inicial vazia; coleta não pode ser considerada completa');
          console.log(`    p${page}: página válida sem produtos; encerrando categoria`);
          completed = true;
          break;
        }
        let pageSignature = list.map((p) => p.id).sort().join('|');
        if (!pageSignature || seenPageSignatures.has(pageSignature)) {
          // Página repetida nunca é tratada como fim: pode ser resposta antiga de cache
          // (ex.: page=2 recebendo novamente o HTML de page=1).
          let recovered = false;
          for (let retry = 1; retry <= 2; retry++) {
            await sleep(350 * retry);
            const retryHtml = await fetchDandeCategoryPage(
              cat.path, page, cat.nome, `${Date.now()}-${retry}`, nextPageUrl
            );
            const retryList = parseDandeListProducts(retryHtml);
            const retrySignature = retryList.map((p) => p.id).sort().join('|');
            if (retryList.length && retrySignature && !seenPageSignatures.has(retrySignature)) {
              html = retryHtml;
              list = retryList;
              pageSignature = retrySignature;
              recovered = true;
              console.log(`    p${page}: resposta repetida recuperada após tentativa sem cache (${retry}/2)`);
              break;
            }
          }
          if (!recovered) {
            throw new Error(`página ${page} repetida/vazia após 2 tentativas sem cache; paginação Dande inconclusiva`);
          }
        }
        seenPageSignatures.add(pageSignature);
        for (const product of list) categoryIds.add(String(product.id));

        const newProducts = list.filter((p) => !seenCategoryIds.has(p.id));
        if (!newProducts.length) {
          if (hasDandeNextPage(html, page)) throw new Error(`nenhum ID novo apesar de paginação anunciada na página ${page}`);
          console.log(`    p${page}: nenhum ID novo e sem continuação; encerrando categoria`);
          completed = true;
          break;
        }
        for (const p of newProducts) seenCategoryIds.add(p.id);

        let added = 0;
        for (const p of newProducts) {
          if (byId.has(p.id)) continue;
          let variants = p.variants || [];
          let desc = '';
          let imgs = [];
          const prev = existingById.get(p.id);
          // foto da listagem (data-variants.image_url)
          if (p.img) imgs = [upgradeDandeImg(p.img)];
          const nomeList = (p.nome || '').trim();
          const needsDetail = p.url && (
            !nomeList || nomeList.toLowerCase() === 'produto' ||
            !imgs.length ||
            !prev || !(prev.variacoes || []).length || !prev.notas
          );
          if (needsDetail && p.url) {
            try {
              const det = await fetchDandeProductDetail(p.url);
              if (det) {
                if (det.variants?.length) variants = det.variants;
                desc = det.desc || '';
                if (det.imgs?.length) imgs = mergeDandeImages(det.imgs, imgs, prev?.fotos, prev?.foto);
              }
              await sleep(250);
            } catch (_) {}
          } else if (prev) {
            if (!desc) desc = prev.notas || '';
            if (!imgs.length) imgs = prev.fotos || (prev.foto ? [prev.foto] : []);
            if (!variants.length && prev.variacoes) {
              variants = null;
            }
          }
          // Preço base SEMPRE do site raiz (listagem / variante). Não reutilizar
          // varejo/atacado anteriores — evita multiplicadores antigos (ex.: ×5/×3,5).
          let precoBase = Number(p.preco || 0);
          if ((!precoBase || precoBase <= 0) && variants && variants[0]) {
            precoBase = Number(variants[0].price_number || variants[0].price || 0) || 0;
          }
          if ((!precoBase || precoBase <= 0) && prev && prev.preco_base != null) {
            precoBase = Number(String(prev.preco_base).replace(',', '.')) || 0;
          }
          if ((!precoBase || precoBase <= 0) && prev && prev.precoBase != null) {
            precoBase = Number(String(prev.precoBase).replace(',', '.')) || 0;
          }
          const prices = calcPrecosAcessorios(precoBase || 0);
          if (precoBase > 0) {
            // log amostral (primeiros por página já saem no console de lote)
          } else {
            console.log(`    Dande sem preço base (id=${p.id}); preços zerados até a próxima leitura da raiz`);
          }
          let variacoes;
          let totalEstoque;
          if (variants && Array.isArray(variants) && variants.length && variants[0].stock !== undefined) {
            variacoes = dandeVariantsToVariacoes(variants);
            totalEstoque = variacoes.reduce((s, v) => s + v.estoque, 0);
          } else if (prev && prev.variacoes) {
            variacoes = prev.variacoes;
            totalEstoque = Number(prev.total_estoque) || variacoes.reduce((s, v) => s + (Number(v.estoque) || 0), 0);
          } else {
            variacoes = [];
            totalEstoque = 0;
          }
          imgs = mergeDandeImages(imgs, prev?.fotos, prev?.foto);
          const foto = imgs[0] || (prev && prev.foto) || '';
          let nome = nomeList || (prev && prev.nome) || '';
          if (!nome || nome.toLowerCase() === 'produto') {
            // tenta slug da URL
            if (p.url) {
              const slug = p.url.replace(/\/$/, '').split('/').pop() || '';
              nome = decodeURIComponent(slug).replace(/-/g, ' ').replace(/\s+[a-z0-9]{4,5}$/i, '').trim();
              nome = nome.replace(/\b\w/g, (c) => c.toUpperCase());
            }
          }
          if (!nome || nome.toLowerCase() === 'produto') {
            // não grava lixo sem nome/foto
            if (!foto) continue;
            nome = prev?.nome || `Item ${p.id}`;
          }
          // Respeita preço manual; caso contrário aplica sempre a regra sobre o base da raiz
          const manual = !!(prev && (prev.precoManual === true || prev.preco_manual === true));
          const varejoFinal = manual && prev.varejo ? prev.varejo : prices.varejo;
          const atacadoFinal = manual && prev.atacado ? prev.atacado : prices.atacado;
          byId.set(p.id, stampNovoDesde({
            nome: limparTexto(nome),
            volume: '—',
            varejo: varejoFinal,
            atacado: atacadoFinal,
            preco_base: precoBase > 0 ? precoBase : (prev?.preco_base ?? null),
            precoManual: manual ? true : undefined,
            disponivel: totalEstoque > 0 ? 'Sim' : (prev?.disponivel || 'Sim'),
            notas: desc || (prev?.notas || ''),
            foto,
            fotos: imgs.length ? imgs : foto ? [foto] : [],
            badge: prev?.badge || '',
            fonte: 'acessorios',
            id_origem: String(p.id),
            url_origem: dandePathOnly(p.url || (prev && prev.url_origem) || ''),
            total_estoque: totalEstoque,
            variacoes,
            cat: cat.nome,
          }, !prev, prev));
          added++;
        }
        console.log(`    p${page}: lote ${list.length} únicos+${added}`);
        nextPageUrl = getDandeNextPageUrl(html, page);
        console.log(`    Dande next p${page}: ${nextPageUrl || '(none)'}`);
        const hasNextLink = Boolean(nextPageUrl);
        if (!hasNextLink && list.length < 12) {
          console.log(`    p${page}: lote final (${list.length} produtos); encerrando categoria`);
          completed = true;
          break;
        }
        if (page === 80) throw new Error(`limite de 80 páginas atingido em ${cat.nome}`);
        await sleep(400);
      } catch (e) {
        throw new Error(`Dande ${cat.nome} página ${page} falhou: ${e.message}`);
      }
    }
    if (!completed) throw new Error(`paginação Dande incompleta em ${cat.nome}`);
    categoryAdded = categoryIds.size;
    DANDE_SCRAPE_COUNTS.set(cat.nome, categoryAdded);
    DANDE_SCRAPE_IDS.set(cat.nome, categoryIds);
  }

  const membershipsById = new Map();
  for (const [category, ids] of DANDE_SCRAPE_IDS) {
    for (const id of ids) {
      if (!membershipsById.has(id)) membershipsById.set(id, []);
      membershipsById.get(id).push(category);
    }
  }
  const crossListed = [...membershipsById.entries()].filter(([, categories]) => categories.length > 1);
  console.log(`DANDE_CATEGORY_AUDIT unique_source_ids=${membershipsById.size} cross_listed_ids=${crossListed.length}`);
  for (const [id, categories] of membershipsById) {
    const product = byId.get(id);
    if (product) product.categorias_origem = [...new Set(categories)];
  }
  const minimumExpected = Math.max(186, Math.ceil(existingById.size * 0.8));
  if (byId.size < minimumExpected) throw new Error(`inventário Dande abaixo do mínimo de segurança: coletados=${byId.size}, mínimo=${minimumExpected}, IDs anteriores=${existingById.size}`);
  const staleDandeRemoved = [...existingById.keys()].filter(id => !byId.has(id));
  console.log(`Produtos Dande removidos por ausência confirmada na origem: ${staleDandeRemoved.length}`);
  for (const id of staleDandeRemoved) {
    const previous = existingById.get(id);
    console.log("DANDE_SOURCE_REMOVAL_CONFIRMED=" + JSON.stringify({
      id_origem: id, nome: previous?.nome || "", categoria_anterior: previous?.cat || ""
    }));
  }

  const byCat = new Map();
  for (const item of byId.values()) {
    const cat = item.cat || 'Outros';
    delete item.cat;
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(item);
  }
  // A coleta Dande chegou ao fim de todas as categorias. Produtos antigos
  // ausentes da base raiz não são reinseridos no snapshot; somente IDs atuais
  // em byId compõem o catálogo. Se a coleta estiver incompleta, a função lança
  // erro antes de chegar a este ponto e nada será publicado.

  const groups = [];
  for (const [cat, items] of byCat) {
    items.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    groups.push({ cat, brand: 'Empório A.R', items });
  }
  groups.sort((a, b) => a.cat.localeCompare(b.cat, 'pt-BR'));
  const total = groups.reduce((s, g) => s + g.items.length, 0);
  console.log(`  Dande total: ${total} produtos`);
  return groups;
}


async function main() {
  const requiredSources = SYNC_DANDE_ONLY ? ['DANDE_BASE_URL'] : ['IMARAT_API_URL','IMARAT_ORIGIN_URL','BRAND_BASE_URL','CDN_IMAGE_BASE_URL','CDN_IMAGE_FALLBACK_BASE_URL','SOPHIA_PRIMARY_URL','SOPHIA_FALLBACK_URL','SOPHIA_FALLBACK_ORIGIN','FRANNY_BASE_URL','DANDE_BASE_URL'];
  const missingSources = requiredSources.filter((key) => !process.env[key]);
  if (missingSources.length) throw new Error('Configure os secrets de origem no GitHub Actions: ' + missingSources.join(', '));
  console.log('Carregando data.js...');
  let raw = fs.readFileSync(dataPath, 'utf8');
  const m = raw.match(/export const DATA = (\{[\s\S]*?\});\s*\nexport const WHATSAPP/);
  if (!m) throw new Error('DATA não encontrado');
  const DATA = JSON.parse(m[1]);

  // Retira o cadastro incorreto já persistido antes da reconciliação histórica
  // que corrige a grafia Atheri/Atherri. Isso impede que ele seja reatribuído ao ID correto.
  let excludedAtherriRemoved = 0;
  for (const groups of Object.values(DATA || {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      const before = (group.items || []).length;
      group.items = (group.items || []).filter(item => {
        const sourceId = String(item?.id_origem ?? "").trim();
        const sourceName = norm(item?.fonte);
        const confirmedImaratRecord = sourceName === "imarat" || (!sourceName && sourceId === "1481");
        return !(confirmedImaratRecord && isExcludedImaratAtherri(item, group.brand));
      });
      excludedAtherriRemoved += before - group.items.length;
    }
  }
  console.log(`IMARAT_EXCLUDED_ATHERRI_REMOVED_FROM_EXISTING_DATA=${excludedAtherriRemoved}`);

  if (!SYNC_DANDE_ONLY) {
    if (!process.env.GIST_TOKEN && !SYNC_DRY_RUN) {
      throw new Error("GIST_TOKEN ausente; sincronização de produção bloqueada antes de qualquer publicação.");
    }
    if (process.env.GIST_TOKEN) {
      const liveDATA = await fetchLiveGistBaseline();
      LIVE_GIST_DATA = liveDATA;
      const preSyncPreservation = preserveLivePublicFields(DATA, liveDATA);
      console.log(`LIVE_PUBLIC_PRE_SYNC_MATCHED=${preSyncPreservation.matched} LIVE_PUBLIC_PRE_SYNC_AMBIGUOUS=${preSyncPreservation.ambiguous}`);
      const internalBaseline = countCatalogPublicIds(DATA);
      const liveBaseline = countCatalogPublicIds(liveDATA, true);
      const onlyInternal = [...internalBaseline.keys].filter(key => !liveBaseline.keys.has(key)).length;
      const onlyLiveIds = [...liveBaseline.keys].filter(key => !internalBaseline.keys.has(key));
      const onlyLive = onlyLiveIds.length;
      if (onlyLiveIds.length) {
        const missingLiveItems = [];
        for (const [line, groups] of Object.entries(liveDATA || {})) for (const group of groups || []) for (const item of group.items || []) {
          if (onlyLiveIds.includes(String(item?.public_id || "").trim())) missingLiveItems.push({ line, brand: group.brand, cat: group.cat, nome: item.nome, public_id: item.public_id, stock_ref: item.stock_ref || "" });
        }
        console.log("IDS DO GIST AINDA SEM ID INTERNO APÓS REKEY PRE-SYNC " + JSON.stringify(missingLiveItems));
      }
      console.log(`BASELINE POR PUBLIC_ID: data.js=${internalBaseline.count} IDs/${internalBaseline.items} itens; Gist=${liveBaseline.count} IDs/${liveBaseline.items} itens; IDs sem origem interna=${liveBaseline.missingIds}; IDs só no data.js=${onlyInternal}; IDs só no Gist=${onlyLive}`);
      // O Gist preserva campos públicos, mas não é autoridade para manter produtos.
      // Itens Gist-only são avaliados novamente após a coleta completa das fontes raiz:
      // se ainda existirem na origem, serão incluídos; se não existirem, não entram no DATA final.
      // Antes da coleta, bloqueamos apenas IDs públicos ausentes, que impedem preservar links estáveis.
      const baselineUnsafe = liveBaseline.missingIds > 0;
      if (!SYNC_DRY_RUN && baselineUnsafe) {
        throw new Error("SINCRONIZAÇÃO BLOQUEADA: o Gist contém itens sem public_id estável; nenhum dado foi publicado.");
      }
      if (onlyLive > 0 || onlyInternal > 0) {
        console.log(`BASELINE_PRE_SYNC_DIVERGENTE=diagnóstico onlyLive=${onlyLive} onlyInternal=${onlyInternal}; a decisão de inclusão/remoção será tomada após a coleta completa das fontes raiz.`);
      }
    } else {
      console.log("SYNC_DRY_RUN=1 sem GIST_TOKEN; validação de divergência do Gist ignorada (sem publicação).");
    }
  }

  console.log(`Flags: ADD_IMARAT_NEW=${ADD_IMARAT_NEW} ADD_BRAND_NEW=${ADD_BRAND_NEW} ADD_ROUPAS=${ADD_ROUPAS}`);

  if (SYNC_DANDE_ONLY) {
    if (!SYNC_DRY_RUN) throw new Error('SYNC_DANDE_ONLY exige SYNC_DRY_RUN=1 para impedir publicação.');
    console.log('Modo exclusivo Dande: nenhuma outra fonte será sincronizada.');
    const prevAcc = Array.isArray(DATA.acessorios) ? DATA.acessorios : [];
    const groups = await fetchDandeAcessorios(prevAcc);
    const hairCount = DANDE_SCRAPE_COUNTS.get('Acessórios de Cabelo') || 0;
    const hair = groups.find((g) => g.cat === 'Acessórios de Cabelo');
    const hairItems = hair?.items || [];
    const missingImages = hairItems.filter((item) => !(item.foto || (Array.isArray(item.fotos) && item.fotos.length))).length;
    const masculineCount = DANDE_SCRAPE_COUNTS.get('Masculinos') || 0;
    const ankleCount = DANDE_SCRAPE_COUNTS.get('Tornozeleiras') || 0;
    const masculineItems = groups.find((g) => g.cat === 'Masculinos')?.items || [];
    const ankleItems = groups.find((g) => g.cat === 'Tornozeleiras')?.items || [];
    const wrongMasculine = masculineItems.filter((item) => !/masculin/i.test(item.nome || '')).length;
    const wrongAnkle = ankleItems.filter((item) => !/tornoz/i.test(item.nome || '')).length;
    console.log(`VALIDAÇÃO DANDE: Acessórios de Cabelo origem=${hairCount}; itens=${hairItems.length}; sem imagem=${missingImages}; Masculinos origem=${masculineCount}; Tornozeleiras origem=${ankleCount}; itens sem nome compatível=${wrongMasculine + wrongAnkle}`);
    if (hairCount < 1) throw new Error('Dande não retornou produtos para Acessórios de Cabelo.');
    if (!hairItems.length || missingImages > 0) throw new Error('Validação de Acessórios de Cabelo falhou: itens ou imagens ausentes.');
    if (masculineCount < 1 || ankleCount < 1) throw new Error('Dande não retornou produtos em Masculinos e/ou Tornozeleiras; confira os caminhos das categorias.');
    if (wrongMasculine > 0 || wrongAnkle > 0) throw new Error('Produtos de Masculinos/Tornozeleiras não correspondem ao nome esperado.');
    console.log('SYNC_DRY_RUN=1 — nenhuma alteração foi enviada ao Gist.');
    return;
  }

  console.log('Buscando Imarat...');
  const imaratList = await fetchImaratList();
  console.log(`Imarat: ${imaratList.length} produtos`);

  let produtosImaratForaDoSiteRaizRemovidos = 0;
  let titulosImaratCorrigidosPeloSiteRaiz = 0;
  const relatorioImaratNomesRemovidos = [];
  const relatorioImaratNomesCorrigidos = [];

  // A remoção é feita somente abaixo, quando a origem Imarat está confirmada no próprio item.

  // Sincronização final pós-auditoria: a origem deve ser confirmada no item.
  // A categoria não comprova a origem: Perfumes, Miniaturas e Óleos podem
  // conter produtos de outros fornecedores. Só audita/exclui quando o próprio
  // registro traz fonte Imarat confirmada.
  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line] || []) {
      g.items = (g.items || []).filter(item => {
        const fonteImarat = norm(item.fonte) === 'imarat';
        const nomeNormalizado = norm(item.nome);
        const marcaArabiyatPrestige = norm(g.brand).includes('arabiyat prestige');
        const legadoArabiyatPrestige =
          (norm(g.brand) === 'arabiyat' && nomeNormalizado.startsWith('prestige ')) ||
          marcaArabiyatPrestige;
        const legadoMiniaturaAfeer =
          norm(g.cat) === 'miniaturas' && norm(g.brand).includes('afeer') &&
          nomeNormalizado.includes('atheri afeer');
        if (!fonteImarat && !legadoArabiyatPrestige && !legadoMiniaturaAfeer) return true;

        const volumeItem = volumeMatch(item.volume, item.nome);
        const volumeCompativel = p => {
          const volumeOrigem = volumeMatch(p.sizeMl, p.name);
          return !volumeItem || !volumeOrigem || volumeItem === volumeOrigem;
        };
        let hit = imaratList.find(p =>
          volumeCompativel(p) &&
          norm(p.name) === nomeNormalizado &&
          (!marcaArabiyatPrestige || norm(p.brand).includes('arabiyat prestige'))
        );

        // Compatibilidade histórica: a marca foi incluída indevidamente no título.
        if (!hit && legadoArabiyatPrestige && nomeNormalizado.startsWith('prestige ')) {
          const nomeSemPrefixo = nomeNormalizado.slice('prestige '.length);
          hit = imaratList.find(p =>
            volumeCompativel(p) &&
            norm(p.name) === nomeSemPrefixo && norm(p.brand).includes('arabiyat prestige')
          );
        }

        // Grafia antiga da miniatura Afeer: só corrige com confirmação da origem.
        if (!hit && legadoMiniaturaAfeer) {
          hit = imaratList.find(p =>
            volumeCompativel(p) &&
            norm(p.name) === 'miniatura atherri afeer' && norm(p.brand).includes('afeer')
          );
        }

        if (hit) {
          if (String(item.nome || '') !== String(hit.name || '')) {
            relatorioImaratNomesCorrigidos.push({
              linha: line, marca: g.brand, categoria: g.cat,
              nomeAnterior: item.nome, nomeNoSiteRaiz: hit.name
            });
            item.nome = hit.name;
            titulosImaratCorrigidosPeloSiteRaiz++;
          }
          item.fonte = 'imarat';
          if (hit.id != null) item.id_origem = String(hit.id);

          // Revisão final: marca e produto permanecem em campos separados.
          // Marca e produto são campos separados: move apenas os itens confirmados
          // pela origem para o grupo Arabiyat Prestige, sem renomear os demais.
          if (norm(hit.brand).includes('arabiyat prestige')) {
            const marcaCorreta = marcaPublicaImarat(hit.brand).trim().toUpperCase();
            if (norm(g.brand) !== norm(marcaCorreta)) {
              const destino = ensureBrandGroup(DATA, line, marcaCorreta, g.cat);
              destino.items.push(item);
              console.log('MARCA ARABIYAT PRESTIGE CORRIGIDA: ' + JSON.stringify({
                linha: line, marcaAnterior: g.brand, marcaCorreta,
                nomeProduto: item.nome
              }));
              return false;
            }
          }
          return true;
        }

        // Registros sem procedência explícita nunca são excluídos por falha de correspondência.
        if (!fonteImarat) return true;

        produtosImaratForaDoSiteRaizRemovidos++;
        relatorioImaratNomesRemovidos.push({
          linha: line, marca: g.brand, categoria: g.cat,
          nome: item.nome, fonte: item.fonte || 'categoria abastecida pela Imarat'
        });
        return false;
      });
    }
  }
  console.log(`Títulos Imarat corrigidos para a grafia exata do site raiz: ${titulosImaratCorrigidosPeloSiteRaiz}`);
  for (const corrigido of relatorioImaratNomesCorrigidos) {
    console.log('TÍTULO IMARAT CORRIGIDO PELO SITE RAIZ: ' + JSON.stringify(corrigido));
  }
  for (const line of Object.keys(DATA)) {
    DATA[line] = (DATA[line] || []).filter(g => (g.items || []).length > 0);
  }
  console.log(`Produtos Imarat removidos por nome ausente no site raiz: ${produtosImaratForaDoSiteRaizRemovidos}`);
  for (const removido of relatorioImaratNomesRemovidos) {
    console.log('TÍTULO IMARAT FORA DO SITE RAIZ REMOVIDO: ' + JSON.stringify(removido));
  }

  let stockChanged = 0, addedImarat = 0, priceChanged = 0;
  let titulosFuzzyCorrigidos = 0;

  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line]) {
      if (g.cat === 'Brand' || String(g.cat || '').startsWith('Brand')) continue;
      for (let i = 0; i < g.items.length; i++) {
        const it = g.items[i];
        it.nome = limparTexto(it.nome);
        if (it.notas) it.notas = limparTexto(it.notas);

        const n = norm(it.nome); const b = norm(g.brand);
        const nomeSemPrefixoPrestige = n.replace(/^prestige\s+/, '');
        const volumeItem = volumeMatch(it.volume, it.nome);
        const volumeCompativel = p => {
          const volumeOrigem = volumeMatch(p.sizeMl, p.name);
          return !volumeItem || !volumeOrigem || volumeItem === volumeOrigem;
        };
        const candidatosNomeExato = imaratList.filter(p => norm(p.name) === n && volumeCompativel(p));
        // Primeiro exige coincidência de marca, considerando Imarat → Empório A.R.
        let hit = candidatosNomeExato.find(p => norm(marcaPublicaImarat(p.brand)) === b);
        // Exceção histórica comprovada: Arabiyat Prestige era agrupada como ARABIYAT.
        if (!hit && b === 'arabiyat') {
          hit = candidatosNomeExato.find(p => norm(p.brand).includes('arabiyat prestige'));
        }
        // Em grupos genéricos, só aceita associação se o nome for único em toda a API.
        if (!hit && ['outros', 'outra'].includes(b) && candidatosNomeExato.length === 1) {
          hit = candidatosNomeExato[0];
        }
        // Compatibilidade apenas para registros legados sem procedência:
        // Empório A.R pode ser um agrupador antigo, mas nunca é tratado como
        // marca genérica para itens que já têm fonte confirmada.
        const legacyWithoutSource = !String(it.fonte || '').trim() || norm(it.fonte) === 'legacy gist';
        if (!hit && line !== 'roupas' && legacyWithoutSource && b === 'emporio a r' &&
            candidatosNomeExato.length === 1) {
          hit = candidatosNomeExato[0];
        }
        // Correções pontuais validadas no catálogo: transposição em Tharwah
        // e sufixo GOOD GIRL omitido no nome da miniatura Only You.
        if (!hit && b === 'lattafa' && n === 'kit thawrah') {
          hit = imaratList.find(p =>
            norm(p.name) === 'kit tharwah' && norm(p.brand) === 'lattafa' &&
            (!volumeMatch(it.volume, it.nome) || !volumeMatch(p.sizeMl, p.name) ||
              volumeMatch(it.volume, it.nome) === volumeMatch(p.sizeMl, p.name))
          );
        }
        if (!hit && b === 'only you' && n === 'miniatura sapatinho') {
          hit = imaratList.find(p =>
            norm(p.name) === 'miniatura sapatinho good girl' && norm(p.brand).includes('only you') &&
            (!volumeMatch(it.volume, it.nome) || !volumeMatch(p.sizeMl, p.name) ||
              volumeMatch(it.volume, it.nome) === volumeMatch(p.sizeMl, p.name))
          );
        }
        // Corrige títulos legados somente com marca compatível, volume compatível
        // e correspondência textual forte e sem ambiguidade.
        if (!hit && !['outros', 'outra'].includes(b)) {
          const fuzzyCandidates = imaratList.filter(p =>
            norm(marcaPublicaImarat(p.brand)) === b ||
            (b === 'arabiyat' && norm(p.brand).includes('arabiyat prestige'))
          ).filter(p => {
            const itemVolume = volumeMatch(it.volume, it.nome);
            const sourceVolume = volumeMatch(p.sizeMl, p.name);
            return !itemVolume || !sourceVolume || itemVolume === sourceVolume;
          }).map(p => {
            const itemKey = titleMatchKey(it.nome, g.cat, g.brand);
            const sourceKey = titleMatchKey(p.name, g.cat, p.brand);
            return { product: p, ...titleSimilarity(itemKey, sourceKey) };
          }).sort((a, b) => b.score - a.score);
          const best = fuzzyCandidates[0];
          const second = fuzzyCandidates[1];
          if (best && best.score >= 0.86 && best.tokens >= 0.8 &&
              (!second || best.score - second.score >= 0.08)) {
            hit = best.product;
          }
        }
        // Prefixo histórico de Arabiyat Prestige: comparar sem a palavra da marca.
        if (!hit && b === 'arabiyat') {
          hit = imaratList.find(p =>
            volumeCompativel(p) &&
            norm(p.brand).includes('arabiyat prestige') && norm(p.name) === nomeSemPrefixoPrestige
          );
        }
        if (!hit) continue;

        // Identifica a origem e atualiza o título exatamente como consta na API raiz.
        if (String(it.nome || '') !== String(hit.name || '')) {
          titulosFuzzyCorrigidos++;
          console.log('TÍTULO IMARAT CORRIGIDO POR MARCA/VOLUME: ' + JSON.stringify({
            linha: line, marca: g.brand, categoria: g.cat,
            nomeAnterior: it.nome, nomeNoSiteRaiz: hit.name
          }));
        }
        it.fonte = 'imarat';
        if (hit.id != null) it.id_origem = String(hit.id);
        it.nome = hit.name;

        // A marca vem do campo próprio da origem; move apenas este item se o grupo antigo
        // estiver com uma marca abreviada/genérica, sem reclassificar os demais itens.
        // Última publicação: marca sempre sem espaços externos.
        const marcaApi = limparTexto(hit.brand || g.brand || 'Outros').trim();
        const marcaPublica = norm(marcaApi) === 'imarat' ? 'Empório A.R' : marcaApi.trim().toUpperCase();
        if (norm(marcaPublica) !== norm(g.brand)) {
          const grupoDestino = ensureBrandGroup(DATA, line, marcaPublica, g.cat);
          if (grupoDestino !== g) {
            g.items.splice(i, 1);
            i--;
            grupoDestino.items.push(it);
          } else {
            g.brand = marcaPublica;
          }
        } else {
          g.brand = marcaPublica;
        } 
        
        // Uma única consulta ao detalhe alimenta notas e galeria, evitando
        // duas requisições idênticas por produto durante a sincronização.
        let detailImgs = null;
        let notas = '';
        if (hit.slug && !SYNC_SKIP_DETAILS) {
          detailImgs = await fetchImaratDetail(hit.slug);
          if (detailImgs) {
            notas = notesToText(detailImgs.notes) || (detailImgs.shortDesc || detailImgs.description || '').slice(0, 400);
            if (notas) it.notas = sanitizarNotas(notas);
            const rel = relacionadosFromImaratDetail(detailImgs);
            if (rel.length) it.relacionados = rel;
            else delete it.relacionados;
          }
        }
        const imgs = imaratImagesFrom(hit, detailImgs);
        if (imgs.length) {
          it.foto = imgs[0];
          it.fotos = imgs;
        }

        const disp = hit.inStock === true ? 'Sim' : 'Não';
        if ((it.disponivel || 'Sim') !== disp) { it.disponivel = disp; stockChanged++; }

        // Notas: limpa UTF-8 + remove palavra Tabaco (Merchant Center)
        if (it.notas) {
          const notasLimpas = sanitizarNotas(it.notas);
          if (notasLimpas !== it.notas) it.notas = notasLimpas;
        }
        
        const precoVarejoOrig = (hit.priceCents || 0) / 100;
        const precoAtacadoOrig = hit.atacado && hit.atacado.precoCents != null ? hit.atacado.precoCents / 100 : Math.max(precoVarejoOrig - 30, 0);
        const categoria = hit.categoria_nome || hit.categoria || '';

        // precoManual: true no item → robô NÃO altera varejo/atacado
        if (shouldProtectManualPrice(it, categoria)) {
          // mantém preços definidos manualmente
        } else {
          const prices = calcularPrecoMiniatura(it.nome, hit.brand || g.brand, it.volume, categoria, precoVarejoOrig, precoAtacadoOrig);
          if (it.varejo !== prices.varejo || it.atacado !== prices.atacado) {
            it.varejo = prices.varejo;
            it.atacado = prices.atacado;
            priceChanged++;
          }
        }
      }
    }
  }

  // Correção nominal específica validada pelo responsável do catálogo:
  // Atheri é a grafia incorreta; Atherri é a grafia correta da miniatura Afeer.
  // Só atua na categoria Miniaturas e no grupo da marca Afeer.
  const nomeMiniAfeerErrado = 'atheri afeer';
  const nomeMiniAfeerCorreto = 'Miniatura Atherri Afeer';
  let miniAfeerGrafiaCorrigida = 0;
  // Correção nominal confirmada: dentro de Miniaturas / Afeer, "Atheri" é erro;
  // o título comercial correto é exatamente "Miniatura Atherri Afeer".
  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line] || []) {
      if (!norm(g.cat).includes('miniatura') || !norm(g.brand).includes('afeer')) continue;
      for (const item of (g.items || [])) {
        if (norm(item.nome).includes(nomeMiniAfeerErrado)) {
          item.nome = nomeMiniAfeerCorreto;
          miniAfeerGrafiaCorrigida++;
        }
      }
    }
  }
  console.log(`Miniaturas Afeer com grafia corrigida para Atherri: ${miniAfeerGrafiaCorrigida}`);

  // Deduplicação dentro do grupo: preservar volume e identidade de origem.
  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line] || []) {
      const vistos = new Set();
      g.items = (g.items || []).filter(item => {
        const id = String(item.id_origem || '').trim();
        const volume = volumeMatch(item.volume, item.nome);
        const chave = id ? `id|${norm(g.brand)}|${id}`
          : `produto|${norm(g.brand)}|${limparParaComparacao(item.nome)}|${volume}`;
        if (vistos.has(chave)) return false;
        vistos.add(chave);
        return true;
      });
    }
  }

  // Remove somente cópias integralmente idênticas. Qualquer diferença de marca,
  // volume, ID de origem, preço, fotos ou metadados mantém os dois registros.
  let exactDuplicatesRemoved = 0;
  const exactSeen = new Set();
  for (const [line, groups] of Object.entries(DATA)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      const kept = [];
      for (const item of Array.isArray(group.items) ? group.items : []) {
        const fingerprint = exactCatalogFingerprint(item, group.brand, item.fonte, line, group.cat);
        if (exactSeen.has(fingerprint)) {
          exactDuplicatesRemoved++;
          console.log('CÓPIA EXATA REMOVIDA: ' + JSON.stringify({
            marca: group.brand, nome: item.nome, volume: item.volume,
            idOrigem: item.id_origem || ''
          }));
          continue;
        }
        exactSeen.add(fingerprint);
        kept.push(item);
      }
      group.items = kept;
    }
  }
  console.log(`Duplicatas integralmente idênticas removidas: ${exactDuplicatesRemoved}`);

  const indexNormal = new Map();
  const indexNameVolume = new Map();
  const indexMiniByBase = new Map();
  const indexMiniNameVolume = new Map();
  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line] || []) {
      for (const it of g.items || []) {
        const volumeKey = volumeMatch(it.volume, it.nome);
        const nomeKey = limparParaComparacao(it.nome);
        const normalKey = normalProductKey(it.nome, it.volume, g.brand);
        if (!indexNormal.has(normalKey)) indexNormal.set(normalKey, []);
        indexNormal.get(normalKey).push({ id_origem: it.id_origem ?? it.id ?? it.slug ?? "" });
        const nameVolumeKey = normalProductNameVolumeKey(it.nome, it.volume);
        if (!indexNameVolume.has(nameVolumeKey)) indexNameVolume.set(nameVolumeKey, []);
        indexNameVolume.get(nameVolumeKey).push({ id_origem: it.id_origem ?? it.id ?? it.slug ?? "" });
        if (isMiniatura(it.nome, it.volume, g.cat) && !isOleo(it.nome)) {
          const baseKey = miniIdentityBaseKey(it, g.brand);
          if (!indexMiniByBase.has(baseKey)) indexMiniByBase.set(baseKey, []);
          indexMiniByBase.get(baseKey).push({ id_origem: it.id_origem ?? "" });
          const nameVolumeKey = miniIdentityNameVolumeKey(it);
          if (!indexMiniNameVolume.has(nameVolumeKey)) indexMiniNameVolume.set(nameVolumeKey, []);
          indexMiniNameVolume.get(nameVolumeKey).push({ id_origem: it.id_origem ?? "" });
        }
      }
    }
  }

  if (ADD_IMARAT_NEW) {
    for (const p of imaratList) {
      const nome = limparTexto(p.name);
      const marcaOrigem = limparTexto(p.brand || 'Outros').trim();
      const marcaConhecida = Boolean(String(p.brand || '').trim()) && !['outros', 'outra', 'sem marca', 'sem marca definida', 'nao informado', 'n/a'].includes(norm(marcaOrigem));
      const brand = norm(marcaOrigem) === 'imarat' ? 'Empório A.R' : marcaOrigem.toUpperCase();
      const volume = volumeFrom(p.sizeMl, nome);
      const categoria = p.categoria_nome || p.categoria || '';
      const ehOleo = isOleo(nome);
      const ehMini = isMiniatura(nome, volume, categoria) && !ehOleo;
      const precoVarejoOrig = (p.priceCents || 0) / 100;
      const precoAtacadoOrig = p.atacado && p.atacado.precoCents != null ? p.atacado.precoCents / 100 : Math.max(precoVarejoOrig - 30, 0);
      const prices = calcularPrecoMiniatura(nome, brand, volume, categoria, precoVarejoOrig, precoAtacadoOrig);
      if (isExcludedImaratAtherri({
        id: p.id ?? p.productId ?? "",
        nome, volume, varejo: prices.varejo, atacado: prices.atacado
      }, brand)) {
        console.log("IMARAT_ATHERRI_BLOCKED_FROM_REIMPORT=" + JSON.stringify({
          id: String(p.id ?? p.productId ?? ""),
          nome, volume, varejo: prices.varejo, atacado: prices.atacado
        }));
        continue;
      }
      let detail = null;
      let imgsNew = imaratImagesFrom(p, null);
      let duplicado = false;

      if (ehMini) {
        const candidate = {
          nome, volume, varejo: prices.varejo, atacado: prices.atacado,
          foto: imgsNew[0] || '', fotos: imgsNew,
        };
        const miniBaseKey = miniIdentityBaseKey(candidate, brand);
        const existing = indexMiniByBase.get(miniBaseKey);
        const nameVolumeCandidates = indexMiniNameVolume.get(miniIdentityNameVolumeKey(candidate)) || [];
        if (!marcaConhecida && nameVolumeCandidates.length) {
          // Marca ausente: compara ID de origem com qualquer marca já cadastrada;
          // só usa nome/volume como fallback quando algum registro é legado sem ID.
          duplicado = isDuplicateMiniSource(nameVolumeCandidates, p.id ?? p.productId ?? "");
        } else if (existing) {
          // ID de origem é a identidade primária. Se IDs forem diferentes, mantém
          // os dois registros; se faltar ID, usa marca + nome-base + volume.
          duplicado = isDuplicateMiniSource(existing, p.id ?? p.productId ?? "");
          if (!duplicado) {
            console.log('MINIATURA COM ID DE ORIGEM DISTINTO: ' + JSON.stringify({
              nome, marca: brand, volume, idOrigem: p.id ?? p.productId ?? "",
              idsExistentes: existing.map(item => item.id_origem || "sem ID")
            }));
          }
        } else {
          console.log('NOVA MINIATURA CANDIDATA: ' + JSON.stringify({
            nome, marca: brand, volume, varejo: prices.varejo, atacado: prices.atacado
          }));
        }
      } else {
        // Perfumes: marca + nome exato normalizado + volume.
        // Nomes iguais em marcas diferentes coexistem; marca ausente usa fallback conservador.
        const normalCandidates = indexNormal.get(normalProductKey(nome, volume, brand)) || [];
        const nameVolumeCandidates = indexNameVolume.get(normalProductNameVolumeKey(nome, volume)) || [];
        const candidateId = p.id ?? p.productId ?? p.slug ?? "";
        if (!marcaConhecida) {
          duplicado = isDuplicateMiniSource(nameVolumeCandidates, candidateId);
        } else if (normalCandidates.length) {
          duplicado = isDuplicateMiniSource(normalCandidates, candidateId);
        }
        if (!duplicado) console.log('NOVO PERFUME CANDIDATO: ' + JSON.stringify({ nome, marca: brand, volume }));
      }
      if (duplicado) continue;

      let notas = '';
      if (p.slug && !SYNC_SKIP_DETAILS && !detail) detail = await fetchImaratDetail(p.slug);
      if (detail) notas = notesToText(detail.notes) || (detail.shortDesc || detail.description || '').slice(0, 400);
      notas = sanitizarNotas(notas);
      const relacionados = detail ? relacionadosFromImaratDetail(detail) : [];
      imgsNew = imaratImagesFrom(p, detail);
      const fotoGaleria = imgsNew[0] || (p.image ? (p.image.startsWith('http') ? p.image : resolveImaratImageUrl(p.image, IMARAT_ORIGIN)) : '');
      
      const line = genderLine(p.gender); 
      const foto = fotoGaleria || (p.image ? (p.image.startsWith('http') ? p.image : resolveImaratImageUrl(p.image, IMARAT_ORIGIN)) : ''); 
      const cat = ehOleo ? 'Óleos' : ehMini ? 'Miniaturas' : 'Perfumes';
      
      const group = ensureBrandGroup(DATA, line, brand, cat);
      group.items.push(stampNovoDesde({ 
          nome, 
          volume, 
          varejo: prices.varejo, 
          atacado: prices.atacado, 
          disponivel: p.inStock === true ? 'Sim' : 'Não', 
          notas: notas || '', 
          foto,
          fotos: imgsNew.length ? imgsNew : (foto ? [foto] : []),
          fonte: 'imarat',
          id_origem: String(p.id ?? p.productId ?? ''),
          ...(relacionados.length ? { relacionados } : {}),
      }, true));
      
      const normalKey = normalProductKey(nome, volume, brand);
      if (!indexNormal.has(normalKey)) indexNormal.set(normalKey, []);
      indexNormal.get(normalKey).push({ id_origem: String(p.id ?? p.productId ?? p.slug ?? "") });
      const nameVolumeKey = normalProductNameVolumeKey(nome, volume);
      if (!indexNameVolume.has(nameVolumeKey)) indexNameVolume.set(nameVolumeKey, []);
      indexNameVolume.get(nameVolumeKey).push({ id_origem: String(p.id ?? p.productId ?? p.slug ?? "") });
      if (ehMini) {
        const actualMini = { nome, volume, varejo: prices.varejo, atacado: prices.atacado, foto, fotos: imgsNew };
        const baseKey = miniIdentityBaseKey(actualMini, brand);
        if (!indexMiniByBase.has(baseKey)) indexMiniByBase.set(baseKey, []);
        indexMiniByBase.get(baseKey).push({ id_origem: String(p.id ?? p.productId ?? "") });
        const nameVolumeKey = miniIdentityNameVolumeKey(actualMini);
        if (!indexMiniNameVolume.has(nameVolumeKey)) indexMiniNameVolume.set(nameVolumeKey, []);
        indexMiniNameVolume.get(nameVolumeKey).push({ id_origem: String(p.id ?? p.productId ?? "") });
      }
      addedImarat++;
    }
  }

  console.log('Buscando Brand Collection...');
  const brandList = SYNC_IMARAT_ONLY ? [] : await fetchBrandList();
  const brandAllowed = brandList.filter(isAllowedBrandProduct);
  console.log(`Brand total: ${brandList.length} | nas sessões permitidas: ${brandAllowed.length}`);
    const brandSession = p => {
      let session = mapBrandSession(p.categoria_nome || p.categoria || '');
      if (!session && norm(p.nome).includes('tubete')) session = 'TUBETES BRAND';
      return session;
    };
    const findBrandRootMatches = (item, group) => {
      const id = String(item.id_origem || item.id || '').trim();
      const itemVolume = volumeMatch(item.volume, item.nome);
      if (id) {
        const byId = brandList.filter(p => String(p.id ?? p.productId ?? p.slug ?? '').trim() === id);
        if (byId.length) return byId;
      }
      const exact = p => norm(p.nome) === norm(item.nome) &&
        volumeMatch(volumeFrom(null, p.nome), p.nome) === itemVolume;
      const inSession = brandList.filter(p => norm(brandSession(p)) === norm(group.brand) && exact(p));
      return inSession.length ? inSession : brandList.filter(exact);
    };
    const findBrandRootMatch = (item, group) => {
      const matches = findBrandRootMatches(item, group);
      return matches.length === 1 ? matches[0] : null;
    };
    const findAnyBrandRootMatches = item => {
      const id = String(item.id_origem || item.id || '').trim();
      if (id) {
        const byId = brandList.filter(p => String(p.id ?? p.productId ?? p.slug ?? '').trim() === id);
        if (byId.length) return byId;
      }
      const itemVolume = volumeMatch(item.volume, item.nome);
      return brandList.filter(p =>
        norm(p.nome) === norm(item.nome) &&
        volumeMatch(volumeFrom(null, p.nome), p.nome) === itemVolume
      );
    };
  if (!SYNC_IMARAT_ONLY) {
    if (!brandList.length) throw new Error('Brand retornou zero produtos; limpeza da fonte bloqueada.');
    let staleBrandRemoved = 0;
    let staleBrandPreserved = 0;
    let legacyBrandMapped = 0;
    let brandSessionMoved = 0;
    const brandSessionMoves = [];
    for (const line of Object.keys(DATA)) for (const group of DATA[line] || []) {
      if (!(group.cat === 'Brand' || String(group.cat || '').startsWith('Brand'))) continue;
      group.items = (group.items || []).filter(item => {
        const source = norm(item.fonte);
        if (source !== 'brand' && source !== '' && source !== 'legacy gist') return true;
        const matches = findBrandRootMatches(item, group);
        if (matches.length > 1) {
          throw new Error(`LEGACY_BRAND_AMBIGUOUS: ${group.brand} / ${item.nome} / ${matches.length} IDs da fonte`);
        }
        const hit = matches[0];
        if (!hit) {
          if (shouldRemoveUnmatchedSourceItem({ sourceCollectionComplete: true, sourceEnabled: true })) {
            staleBrandRemoved++;
            return false;
          }
          staleBrandPreserved++;
          return true;
        }
        item.fonte = 'brand';
        item.id_origem = String(hit.id ?? hit.productId ?? hit.slug ?? '');
        item.nome = hit.nome;
        const sourceVolume = volumeFrom(null, hit.nome);
        if (sourceVolume) item.volume = sourceVolume;
        if (source !== 'brand') legacyBrandMapped++;
        const targetSession = brandSession(hit);
        if (targetSession && norm(targetSession) !== norm(group.brand)) {
          brandSessionMoves.push({ line, session: targetSession, item });
          brandSessionMoved++;
          return false;
        }
        return true;
      });
    }
    for (const move of brandSessionMoves) {
      const target = ensureBrandGroup(DATA, move.line, move.session, 'Brand');
      target.items.push(move.item);
    }
    console.log(`Produtos Brand fora da fonte raiz removidos: ${staleBrandRemoved}`);
    console.log(`Produtos Brand sem correspondência preservados: ${staleBrandPreserved}`);
    console.log(`Produtos Brand legados confirmados e reclassificados pela origem: ${legacyBrandMapped}`);
    console.log(`Produtos Brand movidos para a sessão correta da fonte: ${brandSessionMoved}`);
    // Registros antigos em outras categorias também podem pertencer à Brand
    // Collection. Só são movidos com ID ou nome+volume únicos na fonte raiz.
    let legacyBrandMoved = 0;
    let unverifiedLegacyRemoved = 0;
    let unverifiedLegacyPreserved = 0;
    const unverifiedLegacyNames = [];
    const brandLegacyMoves = [];
    for (const line of Object.keys(DATA)) {
      if (line === 'roupas') continue;
      for (const group of DATA[line] || []) {
        if (group.cat === 'Brand' || String(group.cat || '').startsWith('Brand') ||
            norm(group.cat) === 'scoop premiado') continue;
        const kept = [];
        for (const item of group.items || []) {
          const source = norm(item.fonte);
          if (source !== '' && source !== 'legacy gist' && source !== 'brand') {
            kept.push(item);
            continue;
          }
          const matches = findAnyBrandRootMatches(item);
          if (matches.length > 1) {
            throw new Error(`LEGACY_BRAND_CROSS_CATEGORY_AMBIGUOUS: ${item.nome} / ${matches.length} IDs da fonte`);
          }
          const hit = matches[0];
          if (!hit) {
            if (shouldRemoveUnmatchedSourceItem({ sourceCollectionComplete: true, sourceEnabled: true })) {
              unverifiedLegacyRemoved++;
              unverifiedLegacyNames.push({ line, brand: group.brand, cat: group.cat, nome: item.nome, action: 'removed' });
              continue;
            }
            unverifiedLegacyPreserved++;
            kept.push(item);
            unverifiedLegacyNames.push({ line, brand: group.brand, cat: group.cat, nome: item.nome, action: 'preserved_no_source_match' });
            continue;
          }
          const session = brandSession(hit);
          if (!session) throw new Error(`LEGACY_BRAND_WITHOUT_SESSION: ${item.nome}`);
          item.fonte = 'brand';
          item.id_origem = String(hit.id ?? hit.productId ?? hit.slug ?? '');
          item.nome = hit.nome;
          const sourceVolume = volumeFrom(null, hit.nome);
          if (sourceVolume) item.volume = sourceVolume;
          brandLegacyMoves.push({ line, session, item });
          legacyBrandMoved++;
        }
        group.items = kept;
      }
    }
    for (const move of brandLegacyMoves) {
      const target = ensureBrandGroup(DATA, move.line, move.session, 'Brand');
      target.items.push(move.item);
    }
    console.log(`Produtos legados movidos para a sessão Brand confirmados na origem: ${legacyBrandMoved}`);
    console.log(`Registros legados sem correspondência em nenhuma fonte raiz removidos: ${unverifiedLegacyRemoved}`);
    console.log(`Registros legados sem correspondência preservados: ${unverifiedLegacyPreserved}`);
    for (const item of unverifiedLegacyNames) {
      console.log('LEGADO SEM ORIGEM REMOVIDO: ' + JSON.stringify(item));
    }
  }

  let addedBrand = 0;
  const existingBrandSourceIds = new Set();
  for (const groups of Object.values(DATA)) for (const group of groups || []) {
    if (!(group.cat === 'Brand' || String(group.cat || '').startsWith('Brand'))) continue;
    for (const item of group.items || []) {
      const id = String(item.id_origem || '').trim();
      if (id && norm(item.fonte) === 'brand') existingBrandSourceIds.add(norm(group.brand) + '|' + id);
    }
  }
  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line]) {
      if (!(g.cat === 'Brand' || String(g.cat || '').startsWith('Brand'))) continue;
      for (let i = 0; i < g.items.length; i++) {
        const it = g.items[i]; const hit = findBrandRootMatch(it, g);
        if (!hit) continue;
        it.nome = hit.nome;
        const sourceVolume = volumeFrom(null, hit.nome);
        if (sourceVolume) it.volume = sourceVolume;
        const manualPrice = it.precoManual === true || it.precoManual === 'true' || it.precoManual === 1;
        if (!manualPrice) {
          const originalPrice = typeof hit.preco === 'number' ? hit.preco : parseOrig(hit.preco);
          const prices = priceBrand(originalPrice, isArabicMiniBrand(hit, g.brand), g.brand);
          it.varejo = prices.varejo;
          it.atacado = prices.atacado;
        }
        if (hit.descricao) it.notas = String(hit.descricao).trim().slice(0, 500);
        const disp = brandDisponivel(hit); if ((it.disponivel || 'Sim') !== disp) { it.disponivel = disp; stockChanged++; }
      }
    }
  }

  
  // Em reconciliação restrita à Imarat, não altere disponibilidade de Brand.
  if (!SYNC_IMARAT_ONLY) {
  // Brand: itens do catálogo que não existem mais na loja → esgotado
  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line] || []) {
      if (!(g.cat === 'Brand' || String(g.cat || '').startsWith('Brand'))) continue;
      for (const it of g.items || []) {
        const hit = findBrandRootMatch(it, g);
        if (!hit) {
          if ((it.disponivel || 'Sim') !== 'Não') {
            it.disponivel = 'Não';
            stockChanged++;
          }
        }
      }
    }
  }

  }

  if (ADD_BRAND_NEW) {
    for (const p of brandAllowed) {
      const nome = p.nome || ''; if (!nome) continue; let session = mapBrandSession(p.categoria_nome || p.categoria || ''); if (!session && norm(nome).includes('tubete')) session = 'TUBETES BRAND'; if (!session) continue;
      const volume = volumeFrom(null, nome);
      const brandKey = normalProductKey(nome, volume, session);
      const brandCandidates = indexNormal.get(brandKey) || [];
      const candidateOriginId = String(p.id ?? p.productId ?? p.slug ?? '').trim();
      const sourceIdKey = norm(session) + '|' + candidateOriginId;
      if ((candidateOriginId && existingBrandSourceIds.has(sourceIdKey)) ||
          isDuplicateMiniSource(brandCandidates, candidateOriginId)) continue;
      const orig = typeof p.preco === 'number' ? p.preco : parseOrig(p.preco); const prices = priceBrand(orig, isArabicMiniBrand(p, session), session);
      const line = genderLine(nome + ' ' + session); let foto = ''; if (p.imagens && p.imagens[0]) { const img = p.imagens[0]; foto = img.startsWith('http') ? img : `${CDN_IMAGE_BASE}${img}?width=700&height=700&quality=85&format=webp`; }
      const notas = (p.descricao && String(p.descricao).trim()) || '';
      const group = ensureBrandGroup(DATA, line, session, 'Brand');
      group.items.push(stampNovoDesde({ 
          nome, 
          volume, 
          varejo: prices.varejo, 
          atacado: prices.atacado, 
          disponivel: brandDisponivel(p), 
          notas: notas.slice(0, 500), 
          foto,
          fonte: 'brand',
          id_origem: String(p.id ?? p.productId ?? p.slug ?? ""),
      }, true));
      if (!indexNormal.has(brandKey)) indexNormal.set(brandKey, []);
      indexNormal.get(brandKey).push({ id_origem: String(p.id ?? p.productId ?? p.slug ?? "") });
      const nameVolumeKey = normalProductNameVolumeKey(nome, volume);
      if (!indexNameVolume.has(nameVolumeKey)) indexNameVolume.set(nameVolumeKey, []);
      indexNameVolume.get(nameVolumeKey).push({ id_origem: String(p.id ?? p.productId ?? p.slug ?? "") });
      if (candidateOriginId) existingBrandSourceIds.add(sourceIdKey);
      addedBrand++;
    }
  }

  // ----- Roupas (Sophia + Franny) — merge, não sobrescreve -----
  let roupasCount = 0;
  let frannyCount = 0;
  const liveSophiaIds = new Set();
  const liveFrannyIds = new Set();
  const liveRoupasProducts = [];
  if (ADD_ROUPAS || ADD_FRANNY) {
    const chunks = [];
    if (ADD_ROUPAS) {
      console.log('Buscando Roupas na Sophia Moda...');
      try {
        const sophiaGroups = await fetchSophiaRoupas();
        const n = sophiaGroups.reduce((s, g) => s + g.items.length, 0);
        if (!n) throw new Error('Sophia retornou zero produtos; não é seguro reconciliar a fonte.');
        for (const g of sophiaGroups) for (const item of g.items || []) {
          if (item.id_origem) liveSophiaIds.add(String(item.id_origem));
          liveRoupasProducts.push({ cat: g.cat, item });
        }
        roupasCount = n;
        if (n > 0) chunks.push(sophiaGroups);
        console.log(`Roupas Sophia: ${n} produtos`);
      } catch (e) {
        throw new Error(`Coleta Sophia incompleta; sincronização bloqueada: ${e.message}`);
      }
    } else {
      console.log('ADD_ROUPAS=0 — pulando Sophia');
    }
    if (ADD_FRANNY) {
      console.log('Buscando Roupas na Franny...');
      try {
        const frannyGroups = await fetchFrannyRoupas();
        frannyCount = frannyGroups.reduce((s, g) => s + g.items.length, 0);
        if (!frannyCount) throw new Error('Franny retornou zero produtos; não é seguro reconciliar a fonte.');
        for (const g of frannyGroups) for (const item of g.items || []) {
          if (item.id_origem) liveFrannyIds.add(String(item.id_origem));
          liveRoupasProducts.push({ cat: g.cat, item });
        }
        if (frannyCount > 0) chunks.push(frannyGroups);
        console.log(`Roupas Franny: ${frannyCount} produtos`);
      } catch (e) {
        throw new Error(`Coleta Franny incompleta; sincronização bloqueada: ${e.message}`);
      }
    } else {
      console.log('ADD_FRANNY=0 — pulando Franny');
    }
    // As fontes recém-coletadas vêm primeiro: seus títulos, preços e dados
    // atuais prevalecem. O snapshot entra por último apenas como fallback para
    // fontes desativadas e registros legados sem ID.
    if (Array.isArray(DATA.roupas) && DATA.roupas.length) chunks.push(DATA.roupas);
    if (chunks.length) {
      const prevRoupasSnap = Array.isArray(DATA.roupas) ? DATA.roupas : [];
      DATA.roupas = dedupeRoupasCrossSource(mergeRoupasGroups(chunks, prevRoupasSnap));
      // Reconcilia também os registros antigos sem procedência: nome exato na
      // fonte + categoria quando possível. IDs diferentes continuam distintos.
      let staleClothesRemoved = 0;
      let staleClothesPreserved = 0;
      let legacyClothesMapped = 0;
      let legacyClothesConfirmed = 0;
      let legacyClothesDuplicateRemoved = 0;
      let legacyClothesPublicIdsRekeyed = 0;
      let legacyClothesIdentityConflictsPreserved = 0;
      let legacyClothesUnmatchedRemoved = 0;
      let legacyClothesUnmatchedPreserved = 0;
      const legacyClothesMoves = [];
      for (const group of DATA.roupas) {
        const kept = [];
        for (const item of group.items || []) {
          const source = norm(item.fonte);
          const id = String(item.id_origem || '').trim();
          if (source === 'roupas' && id) {
            const fromFranny = id.startsWith('franny-');
            const sourceEnabled = fromFranny ? ADD_FRANNY : ADD_ROUPAS;
            const exists = !sourceEnabled || (fromFranny ? liveFrannyIds.has(id) : liveSophiaIds.has(id));
            if (!exists && shouldRemoveUnmatchedSourceItem({ sourceCollectionComplete: true, sourceEnabled: true })) staleClothesRemoved++;
            else {
              if (!exists) staleClothesPreserved++;
              kept.push(item);
            }
            continue;
          }
          const isLegacy = source === '' || source === 'legacy gist' || (source === 'roupas' && !id);
          if (!isLegacy || !ADD_ROUPAS || !ADD_FRANNY) {
            kept.push(item);
            continue;
          }
          const allMatches = liveRoupasProducts.filter(row => norm(row.item.nome) === norm(item.nome));
          const categoryMatches = allMatches.filter(row => norm(row.cat) === norm(group.cat));
          const matches = categoryMatches.length ? categoryMatches : allMatches;
          if (matches.length > 1) {
            throw new Error(`LEGACY_ROUPAS_AMBIGUOUS: ${item.nome} aparece em ${matches.length} registros da fonte raiz; nenhum foi apagado.`);
          }
          if (!matches.length) {
            if (shouldRemoveUnmatchedSourceItem({ sourceCollectionComplete: true, sourceEnabled: true })) {
              staleClothesRemoved++;
              legacyClothesUnmatchedRemoved++;
              continue;
            }
            staleClothesPreserved++;
            legacyClothesUnmatchedPreserved++;
            kept.push(item);
            continue;
          }
          legacyClothesConfirmed++;
          const root = matches[0];
          const rootId = String(root.item.id_origem || '').trim();
          if (!rootId) throw new Error(`LEGACY_ROUPAS_WITHOUT_SOURCE_ID: ${item.nome}; nenhuma exclusão automática foi aplicada.`);
          const existingRows = DATA.roupas.flatMap(existingGroup =>
            (existingGroup.items || [])
              .filter(existing => existing !== item && String(existing.id_origem || '') === rootId)
              .map(existing => ({ group: existingGroup, item: existing }))
          );
          if (existingRows.length > 1) {
            throw new Error(`LEGACY_ROUPAS_SOURCE_ID_AMBIGUOUS: ${item.nome} / ${rootId} aparece em ${existingRows.length} registros; nenhum foi removido.`);
          }
          if (existingRows.length === 1) {
            const existingRow = existingRows[0];
            const existingItem = existingRow.item;
            const sameName = norm(existingItem.nome) === norm(item.nome);
            const sameVolume = norm(existingItem.volume || '—') === norm(item.volume || '—');
            // ID exato da origem + nome + volume confirmam o mesmo produto.
            // stock_ref e categoria podem ter mudado historicamente; não são
            // motivo para manter uma segunda cópia do mesmo ID de fornecedor.
            if (canMergeLegacyClothesClone({
              rootId,
              existingOriginId: existingItem.id_origem,
              sameName,
              sameVolume
            })) {
              const oldPublicId = String(item.public_id || '').trim();
              if (oldPublicId) {
                const collision = Object.values(DATA).some(groups =>
                  (groups || []).some(candidateGroup =>
                    (candidateGroup.items || []).some(candidate =>
                      candidate !== item && candidate !== existingItem &&
                      String(candidate.public_id || '').trim() === oldPublicId
                    )
                  )
                );
                if (collision) throw new Error(`LEGACY_ROUPAS_PUBLIC_ID_COLLISION: ${oldPublicId}; nenhum ID foi sobrescrito.`);
                existingItem.public_id = oldPublicId;
                existingItem._preserve_public_id = true;
                legacyClothesPublicIdsRekeyed++;
              }
              const manualPrice = item.precoManual === true || item.precoManual === 'true' || item.precoManual === 1;
              if (manualPrice) {
                existingItem.varejo = item.varejo;
                existingItem.atacado = item.atacado;
                existingItem.precoManual = true;
              }
              const mergedPhotos = [...new Set([
                ...(Array.isArray(existingItem.fotos) ? existingItem.fotos : []),
                existingItem.foto || '',
                ...(Array.isArray(item.fotos) ? item.fotos : []),
                item.foto || ''
              ].filter(Boolean))];
              if (mergedPhotos.length) existingItem.fotos = mergedPhotos;
              if (!existingItem.foto && item.foto) existingItem.foto = item.foto;
              if ((!Array.isArray(existingItem.variacoes) || !existingItem.variacoes.length) &&
                  Array.isArray(item.variacoes) && item.variacoes.length) {
                existingItem.variacoes = [...item.variacoes];
              }
              if (!oldPublicId) staleClothesRemoved++;
              legacyClothesDuplicateRemoved++;
              continue;
            }
            // Sem stock_ref, nome e volume exatos, a semelhança de origem não
            // basta: mantém a representação legada para revisão.
            staleClothesPreserved++;
            legacyClothesIdentityConflictsPreserved++;
            kept.push(item);
            continue;
          }
          const manualPrice = item.precoManual === true || item.precoManual === 'true' || item.precoManual === 1;
          item.nome = root.item.nome;
          item.fonte = 'roupas';
          item.id_origem = rootId;
          item.volume = root.item.volume || '—';
          if (!manualPrice) {
            item.varejo = root.item.varejo;
            item.atacado = root.item.atacado;
          }
          item.disponivel = root.item.disponivel;
          if (root.item.notas) item.notas = root.item.notas;
          if (root.item.foto) item.foto = root.item.foto;
          if (Array.isArray(root.item.fotos) && root.item.fotos.length) item.fotos = root.item.fotos;
          if (Array.isArray(root.item.variacoes)) item.variacoes = root.item.variacoes;
          if (root.item.total_estoque != null) item.total_estoque = root.item.total_estoque;
          if (norm(root.cat) === norm(group.cat)) kept.push(item);
          else legacyClothesMoves.push({ cat: root.cat, item });
          legacyClothesMapped++;
        }
        group.items = kept;
      }
      for (const move of legacyClothesMoves) {
        let target = DATA.roupas.find(g => norm(g.cat) === norm(move.cat) && norm(g.brand) === 'emporio a r');
        if (!target) {
          target = { cat: move.cat, brand: 'Empório A.R', items: [] };
          DATA.roupas.push(target);
        }
        target.items.push(move.item);
      }
      DATA.roupas = DATA.roupas.filter(group => (group.items || []).length > 0);
      console.log(`Roupas fora da fonte raiz removidas após coleta completa: ${staleClothesRemoved}`);
      console.log(`Roupas sem correspondência preservadas: ${staleClothesPreserved}`);
      console.log(`Roupas legadas confirmadas pela fonte raiz: ${legacyClothesConfirmed}`);
      console.log(`Roupas legadas duplicadas removidas: ${legacyClothesDuplicateRemoved}`);
      console.log(`Roupas legadas com public_id anterior reatribuído por stock_ref exato: ${legacyClothesPublicIdsRekeyed}`);
      console.log(`Roupas com ID de origem semelhante, mas sem stock_ref/grupo exato, preservadas: ${legacyClothesIdentityConflictsPreserved}`);
      console.log(`Roupas legadas sem correspondência removidas: ${legacyClothesUnmatchedRemoved}`);
      console.log(`Roupas legadas sem correspondência preservadas: ${legacyClothesUnmatchedPreserved}`);
      console.log(`Roupas legadas reclassificadas sem cópia atual: ${legacyClothesMapped}`);
      const total = DATA.roupas.reduce((s, g) => s + g.items.length, 0);
      console.log(`Roupas merge final: ${total} produtos em ${DATA.roupas.length} categorias`);
    }
  } else {
    console.log('ADD_ROUPAS=0 e ADD_FRANNY=0 — pulando Roupas');
  }

  // ----- Acessórios (Dande) -----
  let acessoriosCount = 0;
  if (ADD_ACESSORIOS) {
    console.log('Buscando Acessórios na Dande...');
    try {
      const prevAcc = Array.isArray(DATA.acessorios) ? DATA.acessorios : [];
      const accGroups = await fetchDandeAcessorios(prevAcc);
      acessoriosCount = accGroups.reduce((s, g) => s + g.items.length, 0);
      if (!acessoriosCount) throw new Error('Dande retornou zero produtos; não é seguro reconciliar a fonte.');
      DATA.acessorios = accGroups;
      console.log(`Acessórios Dande: ${acessoriosCount} produtos em ${accGroups.length} categorias`);
    } catch (e) {
      throw new Error(`Coleta Dande incompleta; sincronização bloqueada: ${e.message}`);
    }
  } else {
    console.log('ADD_ACESSORIOS=0 — pulando Dande');
  }

  // Sanitização pós-sync
  for (const line of Object.keys(DATA)) {
    DATA[line] = (DATA[line] || []).filter((g) => !String(g.brand || '').toUpperCase().includes('SPLAHS'));
  }
  for (const g of (DATA.roupas || [])) {
    for (const it of g.items || []) {
      if (it.notas) {
        it.notas = String(it.notas).replace(/\bForo\b/g, 'Forro').replace(/\bforo\b/g, 'forro');
      }
      if (it.nome) {
        it.nome = String(it.nome).replace(/\bForo\b/g, 'Forro').replace(/\bforo\b/g, 'forro');
      }
    }
  }

  // Consolida grupos repetidos de marcas/categorias confirmadas na origem Imarat.
  // Em seguida remove somente cópias idênticas de produtos que ainda existem na API,
  // preservando volumes diferentes e divergências de preço sem proteção manual.
  const categoriasImaratConsolidacao = new Set(['perfumes', 'miniaturas', 'oleos']);
  const marcasImaratPublicas = new Set(imaratList.map(p => {
    const marca = limparTexto(p.brand || 'Outros');
    return norm(marca) === 'imarat' ? norm('Empório A.R') : norm(marca);
  }).filter(m => m && m !== 'outros' && m !== 'outra'));
  let gruposImaratConsolidados = 0;
  let duplicatasImaratRemovidas = 0;
  let conflitosPrecoImaratPreservados = 0;
  const precoManualAtivo = item => item.precoManual === true || item.precoManual === 'true' || item.precoManual === 1;
  const volumeProduto = item => {
    const explicito = String(item.volume || '').trim();
    if (explicito) return norm(explicito);
    const match = String(item.nome || '').match(/(\d+(?:[.,]\d+)?)\s*(ml|g)\b/i);
    return match ? norm(match[0]) : '';
  };
  for (const line of Object.keys(DATA)) {
    const grupos = DATA[line] || [];
    const consolidados = [];
    const porMarcaCategoria = new Map();
    for (const g of grupos) {
      const marcaKey = norm(g.brand);
      const categoriaKey = norm(g.cat);
      const grupoImarat = categoriasImaratConsolidacao.has(categoriaKey) && marcasImaratPublicas.has(marcaKey);
      if (!grupoImarat) {
        consolidados.push(g);
        continue;
      }
      const groupKey = marcaKey + '|' + categoriaKey;
      const destino = porMarcaCategoria.get(groupKey);
      if (!destino) {
        porMarcaCategoria.set(groupKey, g);
        consolidados.push(g);
      } else {
        destino.items = [...(destino.items || []), ...(g.items || [])];
        gruposImaratConsolidados++;
      }
    }
    DATA[line] = consolidados;

    for (const g of DATA[line]) {
      const marcaKey = norm(g.brand);
      const categoriaKey = norm(g.cat);
      if (!categoriasImaratConsolidacao.has(categoriaKey) || !marcasImaratPublicas.has(marcaKey)) continue;
      const vistos = new Map();
      const itensUnicos = [];
      for (const item of g.items || []) {
        // Produtos com ID confirmado são deduplicados globalmente pelo ID abaixo.
        // Não usar apenas nome/marca aqui: dois IDs distintos podem compartilhar título.
        if (norm(item.fonte) === 'imarat' && item.id_origem) {
          itensUnicos.push(item);
          continue;
        }
        const nomeKey = norm(item.nome);
        const volumeKey = volumeProduto(item);
        const origemExiste = imaratList.some(p => norm(p.name) === nomeKey && (
          norm(p.brand) === marcaKey ||
          (norm(p.brand) === 'imarat' && marcaKey === norm('Empório A.R')) ||
          (!norm(p.brand) && marcaKey === 'outros')
        ));
        if (!origemExiste || !nomeKey) {
          itensUnicos.push(item);
          continue;
        }
        const itemKey = nomeKey + '|' + volumeKey;
        const anterior = vistos.get(itemKey);
        if (!anterior) {
          vistos.set(itemKey, item);
          itensUnicos.push(item);
          continue;
        }
        const mesmoPreco = String(anterior.varejo ?? '') === String(item.varejo ?? '') &&
          String(anterior.atacado ?? '') === String(item.atacado ?? '');
        const manualAnterior = precoManualAtivo(anterior);
        const manualAtual = precoManualAtivo(item);
        if (!mesmoPreco && !manualAnterior && !manualAtual) {
          conflitosPrecoImaratPreservados++;
          itensUnicos.push(item);
          continue;
        }
        const manter = manualAtual && !manualAnterior ? item : anterior;
        const descartar = manter === anterior ? item : anterior;
        if (manter !== anterior) {
          const indice = itensUnicos.indexOf(anterior);
          if (indice >= 0) itensUnicos[indice] = manter;
          vistos.set(itemKey, manter);
        }
        for (const [campo, valor] of Object.entries(descartar)) {
          if (manter[campo] == null || manter[campo] === '') manter[campo] = valor;
        }
        manter.fonte = 'imarat';
        duplicatasImaratRemovidas++;
      }
      g.items = itensUnicos;
    }
  }
  // Consolidação global por ID da origem: identifica o mesmo produto mesmo quando
  // ele aparece em linhas, marcas genéricas ou categorias diferentes no catálogo.
  // O ID é interno e será removido pela projeção pública (toPublicCatalog).
  const imaratPorId = new Map();
  for (const produto of imaratList) {
    if (produto.id != null) imaratPorId.set(String(produto.id), produto);
  }
  const registrosPorId = new Map();
  for (const line of Object.keys(DATA)) {
    for (const group of DATA[line] || []) {
      for (const item of group.items || []) {
        if (norm(item.fonte) !== 'imarat') continue;
        const id = String(item.id_origem || '').trim();
        if (!id || !imaratPorId.has(id)) continue;
        if (!registrosPorId.has(id)) registrosPorId.set(id, []);
        registrosPorId.get(id).push({ line, group, item });
      }
    }
  }

  let duplicatasImaratPorIdRemovidas = 0;
  let conflitosVolumeImaratPorId = 0;
  let conflitosGeneroImaratPorId = 0;
  let conflitosPrecoImaratPorId = 0;
  let conflitosPrecoImaratResolvidos = 0;
  let gruposImaratPorIdConsolidados = 0;
  const normalizarVolumeId = value => String(value || '').toLowerCase().replace(/\s+/g, '').replace(',', '.');
  const chavePrecoId = item => String(item.varejo ?? '').trim() + '|' + String(item.atacado ?? '').trim();
  const completudeItem = item => Object.values(item || {}).filter(value =>
    value !== null && value !== undefined && value !== '' && value !== '—'
  ).length;

  for (const [id, registros] of registrosPorId) {
    if (registros.length < 2) continue;
    const source = imaratPorId.get(id);
    const sourceVolume = volumeMatch(source.sizeMl, source.name);
    const volumesCatalogo = new Set(registros.map(r => normalizarVolumeId(volumeProduto(r.item))).filter(Boolean));
    const sourceVolumeKey = normalizarVolumeId(sourceVolume);

    if (volumesCatalogo.size > 1 ||
        (sourceVolumeKey && [...volumesCatalogo].some(volume => volume !== sourceVolumeKey))) {
      conflitosVolumeImaratPorId++;
      console.log('DUPLICIDADE IMARAT PRESERVADA POR CONFLITO DE VOLUME: ' + JSON.stringify({
        id, nome: source.name, volumesCatalogo: [...volumesCatalogo], volumeOrigem: sourceVolume || 'não informado'
      }));
      continue;
    }

    const linhas = new Set(registros.map(r => r.line));
    const generoOrigem = String(source.gender || source.genero || source.sexo || '').trim();
    if (!generoOrigem && linhas.size > 1) {
      conflitosGeneroImaratPorId++;
      console.log('DUPLICIDADE IMARAT PRESERVADA POR GÊNERO NÃO INFORMADO: ' + JSON.stringify({
        id, nome: source.name, linhas: [...linhas]
      }));
      continue;
    }

    const linhaDestino = generoOrigem ? genderLine(generoOrigem) : registros[0].line;
    const marcaOrigem = String(source.brand || '').trim();
    const marcaDestino = marcaOrigem
      ? limparTexto(marcaPublicaImarat(marcaOrigem)).trim().toUpperCase()
      : 'OUTROS';
    const categoriaOrigem = String(source.categoria_nome || source.categoria || '').trim();
    const volumeDestino = sourceVolume || [...volumesCatalogo][0] || '';
    const categoriaDestino = categoriaOrigem ||
      (isOleo(source.name) ? 'Óleos' :
        isMiniatura(source.name, volumeDestino, '') ? 'Miniaturas' : 'Perfumes');
    const grupoDestino = ensureBrandGroup(DATA, linhaDestino, marcaDestino, categoriaDestino);

    const precoVarejoOrigem = source.priceCents != null ? Number(source.priceCents) / 100 : 0;
    const precoAtacadoOrigem = source.atacado && source.atacado.precoCents != null
      ? Number(source.atacado.precoCents) / 100
      : Math.max(precoVarejoOrigem - 30, 0);
    const precosCanonicos = calcularPrecoMiniatura(
      source.name || '', marcaOrigem || marcaDestino, volumeDestino, categoriaDestino,
      precoVarejoOrigem, precoAtacadoOrigem
    );
    const precos = new Set(registros.map(r => chavePrecoId(r.item)));
    const registrosManuais = registros.filter(r => precoManualAtivo(r.item));
    let keeper;

    if (precos.size > 1) {
      const precosManuais = new Set(registrosManuais.map(r => chavePrecoId(r.item)));
      if (registrosManuais.length && precosManuais.size !== 1) {
        conflitosPrecoImaratPorId++;
        console.log('DUPLICIDADE IMARAT PRESERVADA POR CONFLITO DE PREÇO MANUAL: ' + JSON.stringify({
          id, nome: source.name,
          itens: registros.map(r => ({
            linha: r.line, marca: r.group.brand, categoria: r.group.cat,
            varejo: r.item.varejo, atacado: r.item.atacado,
            precoManual: precoManualAtivo(r.item)
          }))
        }));
        continue;
      }
      if (registrosManuais.length) {
        keeper = registrosManuais.find(r => chavePrecoId(r.item) === [...precosManuais][0]);
      } else {
        keeper = registros.find(r => r.group === grupoDestino) ||
          [...registros].sort((a, b) => completudeItem(b.item) - completudeItem(a.item))[0];
        conflitosPrecoImaratResolvidos++;
        console.log('DUPLICIDADE IMARAT RESOLVIDA PELO PREÇO CANÔNICO DA FONTE: ' + JSON.stringify({
          id, nome: source.name, marcasEncontradas: [...new Set(registros.map(r => r.group.brand))],
          precosAnteriores: [...precos], varejoRaiz: precosCanonicos.varejo,
          atacadoRaiz: precosCanonicos.atacado
        }));
      }
    } else {
      keeper = registros.find(r => r.group === grupoDestino) ||
        registrosManuais[0] ||
        [...registros].sort((a, b) => completudeItem(b.item) - completudeItem(a.item))[0];
    }

    const itemMantido = keeper.item;
    if (!registrosManuais.length) {
      itemMantido.varejo = precosCanonicos.varejo;
      itemMantido.atacado = precosCanonicos.atacado;
    }
    for (const registro of registros) {
      if (registro === keeper) continue;
      const outro = registro.item;
      for (const [campo, valor] of Object.entries(outro)) {
        if (['nome', 'volume', 'varejo', 'atacado', 'precoManual', 'id_origem', 'fonte'].includes(campo)) continue;
        if (itemMantido[campo] == null || itemMantido[campo] === '' || itemMantido[campo] === '—') {
          itemMantido[campo] = valor;
        }
      }
      const fotos = [
        ...(Array.isArray(itemMantido.fotos) ? itemMantido.fotos : []),
        itemMantido.foto,
        ...(Array.isArray(outro.fotos) ? outro.fotos : []),
        outro.foto
      ].filter(Boolean);
      const fotosUnicas = [...new Set(fotos)];
      if (fotosUnicas.length) {
        itemMantido.fotos = fotosUnicas;
        if (!itemMantido.foto) itemMantido.foto = fotosUnicas[0];
      }
      if (outro.disponivel === 'Sim') itemMantido.disponivel = 'Sim';
      const estoqueAtual = Number(itemMantido.estoque);
      const estoqueOutro = Number(outro.estoque);
      if (Number.isFinite(estoqueOutro) && (!Number.isFinite(estoqueAtual) || estoqueOutro > estoqueAtual)) {
        itemMantido.estoque = outro.estoque;
      }
    }

    itemMantido.nome = source.name || itemMantido.nome;
    if (volumeDestino) itemMantido.volume = volumeDestino;
    itemMantido.fonte = 'imarat';
    itemMantido.id_origem = id;
    if (registrosManuais.length) itemMantido.precoManual = true;

    if (keeper.group !== grupoDestino) {
      keeper.group.items = (keeper.group.items || []).filter(item => item !== itemMantido);
      if (!Array.isArray(grupoDestino.items)) grupoDestino.items = [];
      grupoDestino.items.push(itemMantido);
      keeper.group = grupoDestino;
    }
    for (const registro of registros) {
      if (registro === keeper) continue;
      registro.group.items = (registro.group.items || []).filter(item => item !== registro.item);
    }

    const removidas = registros.length - 1;
    duplicatasImaratPorIdRemovidas += removidas;
    gruposImaratPorIdConsolidados++;
    console.log('DUPLICATA IMARAT CONSOLIDADA POR ID DA ORIGEM: ' + JSON.stringify({
      id, nome: itemMantido.nome, removidas,
      linhaFinal: linhaDestino, marcaFinal: marcaDestino, categoriaFinal: categoriaDestino,
      volume: itemMantido.volume || 'não informado',
      varejo: itemMantido.varejo, atacado: itemMantido.atacado
    }));
  }

  for (const line of Object.keys(DATA)) {
    DATA[line] = (DATA[line] || []).filter(group => (group.items || []).length > 0);
  }

  // Executa após todas as fontes terem sido incorporadas ao DATA.
  // Apenas IDs de origem iguais e identidade comercial exata podem ser unidos.
  const sourceIdentityDedupe = dedupeConfirmedSourceProducts(DATA);
  console.log(`Duplicatas confirmadas por fonte/ID removidas: ${sourceIdentityDedupe.removed}`);
  for (const conflict of sourceIdentityDedupe.conflicts) {
    console.log('CONFLITO DE IDENTIDADE DA FONTE PRESERVADO: ' + JSON.stringify(conflict));
  }

  console.log(`Grupos Imarat consolidados: ${gruposImaratConsolidados}`);
  console.log(`Duplicatas exatas Imarat removidas: ${duplicatasImaratRemovidas}`);
  console.log(`Conflitos de preço preservados para revisão: ${conflitosPrecoImaratPreservados}`);
  console.log(`Grupos de duplicidade Imarat consolidados por ID da origem: ${gruposImaratPorIdConsolidados}`);
  console.log(`Duplicatas Imarat removidas por ID da origem: ${duplicatasImaratPorIdRemovidas}`);
  console.log(`Conflitos de volume preservados por ID: ${conflitosVolumeImaratPorId}`);
  console.log(`Conflitos de gênero preservados por ID: ${conflitosGeneroImaratPorId}`);
  console.log(`Conflitos de preço resolvidos pelo preço canônico da origem: ${conflitosPrecoImaratResolvidos}`);
  console.log(`Conflitos de preço manual preservados por ID: ${conflitosPrecoImaratPorId}`);

  for (const line of Object.keys(DATA)) {
    for (const g of DATA[line]) g.items.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    DATA[line].sort((a, b) => String(a.brand).localeCompare(String(b.brand), 'pt-BR'));
  }

  for (const groups of Object.values(DATA)) {
    for (const group of groups || []) {
      for (const item of group.items || []) {
        delete item.original;
        delete item.custo;
        delete item.precoCusto;
        delete item.preco_custo;
        delete item.cost;
        delete item.costPrice;
        if (item.url_origem) {
          try {
            const sourceUrl = new URL(String(item.url_origem), 'https://dandejoias.com');
            item.url_origem = sourceUrl.pathname;
          } catch {
            delete item.url_origem;
          }
        }
        if (item.foto) {
          const safePhoto = sanitizePublicImageUrl(item.foto);
          if (safePhoto) item.foto = safePhoto;
          else delete item.foto;
        }
        if (Array.isArray(item.fotos)) {
          item.fotos = item.fotos.map(sanitizePublicImageUrl).filter(Boolean);
          if (!item.fotos.length) delete item.fotos;
        }
      }
    }
  }

  sanitizeMiniaturasSession(DATA);
  restoreConfirmedImaratProvenance(DATA);
  const livePreservation = preserveLivePublicFields(DATA, LIVE_GIST_DATA);
  if (livePreservation.ambiguous) {
    throw new Error(`Preservação de dados públicos ambígua em ${livePreservation.ambiguous} variantes; publicação bloqueada.`);
  }
  for (const groups of Object.values(DATA)) {
    for (const group of groups || []) {
      for (const item of group.items || []) delete item._preserve_public_id;
    }
  }

  const out = '/** Empório A.R — sync ' + new Date().toISOString() + ` | +${addedImarat} Imarat +${addedBrand} Brand +${roupasCount}+${frannyCount} Roupas +${acessoriosCount} Acc | estoqueΔ ${stockChanged} | preçoΔ ${priceChanged} */\n` + 'export const DATA = ' + JSON.stringify(DATA) + ';\n' + 'export const WHATSAPP = "5562991134488";\n' + 'export const BRAND = { name: "Empório A.R", phone: "(62) 99113-4488" };\n';
  fs.writeFileSync(dataPath, out, 'utf8');

  console.log('---');
  console.log(`Novos Imarat: ${addedImarat}`);
  console.log(`Títulos corrigidos por correspondência forte de marca/volume: ${titulosFuzzyCorrigidos}`);
  console.log(`Novos Brand: ${addedBrand}`);
  console.log(`Roupas Sophia: ${roupasCount} | Franny: ${frannyCount} | Acessórios: ${acessoriosCount}`);
  console.log(`Estoque alterado: ${stockChanged}`);
  console.log(`Preços alterados: ${priceChanged}`);
  console.log('data.js atualizado localmente (com correção forçada).');

  if (SYNC_DRY_RUN) {
    console.log('SYNC_DRY_RUN=1 — execução de validação concluída; Gist de produção NÃO foi alterado.');
    return;
  }

  console.log('Enviando dados para o GitHub Gist...');
  try {
    const gistId = GIST_ID;
    const githubToken = process.env.GIST_TOKEN;
    if (!githubToken) throw new Error('GIST_TOKEN não configurado');
    const dadosParaSite = { DATA: toPublicCatalog(DATA), WHATSAPP: "5562991134488", BRAND: { name: "Empório A.R", phone: "(62) 99113-4488" }, ultimaAtualizacao: new Date().toISOString() };
    const response = await fetch(`https://api.github.com/gists/${gistId}`, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${githubToken}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: { 'catalogo.json': { content: '\uFEFF' + JSON.stringify(dadosParaSite, null, 2) } } })
    });
    if (!response.ok) { const errorText = await response.text(); throw new Error(`GitHub API ${response.status}: ${errorText}`); }
    console.log('✅ Dados enviados para o GitHub Gist com sucesso!');
  } catch (error) {
    console.error('❌ Erro ao enviar para o GitHub Gist:', error);
    throw error; // faz a Action falhar em vez de sinalizar sucesso sem atualizar o catálogo público
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
