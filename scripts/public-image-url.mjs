const PROXY_ORIGIN = "https://catalogo-interno.invalid";
const IMAGE_SOURCES = new Set(["a", "b", "p", "d"]);

/**
 * Imagens bloqueadas em TODAS as fontes (Sophia, Franny, Dande, Imarat, Brand…).
 * Inclui artes promocionais com preço do fornecedor — não devem entrar no catálogo.
 * Para bloquear uma nova foto, adicione só o nome do arquivo (ex.: 123_abc.webp).
 */
const BLOCKED_IMAGE_FILENAMES = new Set([
  "1793210957_d0b7bcf06500577a2bfd.webp",
  // Lote jeans Sophia — arte promocional com preço do fornecedor
  "1795919600_933bd6a9e258ff06762a.webp",
]);

export function isBlockedPublicImageReference(value) {
  let candidate = String(value ?? "");
  for (let i = 0; i < 3; i++) {
    for (const filename of BLOCKED_IMAGE_FILENAMES) {
      if (candidate.toLowerCase().includes(filename.toLowerCase())) return true;
    }
    try {
      const decoded = decodeURIComponent(candidate);
      if (decoded === candidate) break;
      candidate = decoded;
    } catch {
      break;
    }
  }
  return false;
}

/** Lista legível das imagens bloqueadas (para logs/testes). */
export function listBlockedImageFilenames() {
  return [...BLOCKED_IMAGE_FILENAMES];
}

/**
 * Filtra uma lista de URLs/paths de produto: remove bloqueadas, inválidas e duplicadas.
 * Usar em toda ingestão (Sophia, Franny, Dande, Imarat, Brand) e no sanitize final.
 */
export function filterCatalogImages(urls, options = {}) {
  const seen = new Set();
  const out = [];
  const list = Array.isArray(urls) ? urls : urls ? [urls] : [];
  for (const value of list) {
    if (isBlockedPublicImageReference(value)) continue;
    const safe = sanitizePublicImageUrl(value, options);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    out.push(safe);
  }
  return out;
}

/**
 * Aplica o filtro de galeria em um item do catálogo (foto + fotos).
 * Retorna true se removeu alguma imagem.
 */
export function applyImagePolicyToItem(item, options = {}) {
  if (!item || typeof item !== "object") return false;
  const before = [
    ...(Array.isArray(item.fotos) ? item.fotos : []),
    item.foto || "",
  ].filter(Boolean);
  const filtered = filterCatalogImages(
    [
      ...(Array.isArray(item.fotos) ? item.fotos : []),
      item.foto || "",
    ],
    options
  );
  if (filtered.length) {
    item.fotos = filtered;
    item.foto = filtered[0];
  } else {
    delete item.fotos;
    delete item.foto;
  }
  const after = filtered.length;
  return before.length !== after || before.some((u, i) => u !== filtered[i]);
}

function safeBase(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      ? url
      : null;
  } catch {
    return null;
  }
}

export function normalizePublicImagePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "";
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return "";
  }
  if (
    decoded.startsWith("//") ||
    decoded.includes("%") ||
    decoded.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(decoded) ||
    decoded.includes("?") ||
    decoded.includes("#") ||
    decoded.split("/").some((part) => part === "." || part === "..") ||
    decoded.length > 2048
  ) {
    return "";
  }
  return decoded;
}

export function normalizeProductImagePath(value) {
  const path = normalizePublicImagePath(value);
  return path.startsWith("/uploads/products/") ? path : "";
}

export function sanitizePublicImageUrl(value, options = {}) {
  if (isBlockedPublicImageReference(value)) return "";
  if (typeof value !== "string" || !value.trim()) return "";
  const primary = safeBase(options.cdnBase ?? process.env.CDN_IMAGE_BASE_URL ?? "");
  const secondary = safeBase(options.cdnFallbackBase ?? process.env.CDN_IMAGE_FALLBACK_BASE_URL ?? "");
  const product = safeBase(options.productBase ?? process.env.IMARAT_ORIGIN_URL ?? "");
  const dande = safeBase(options.dandeBase ?? process.env.DANDE_BASE_URL ?? "");
  try {
    const raw = value.trim();
    const existing = new URL(raw, PROXY_ORIGIN);
    if (existing.origin === PROXY_ORIGIN && existing.pathname === "/api/product-image") {
      const path = normalizePublicImagePath(existing.searchParams.get("path") || "");
      const requestedSource = existing.searchParams.get("source") || "";
      const source = requestedSource || (path.startsWith("/uploads/products/") ? "p" : "");
      if (!IMAGE_SOURCES.has(source) || !path || (source === "p" && !path.startsWith("/uploads/products/"))) {
        return "";
      }
      return "/api/product-image?source=" + source + "&path=" + encodeURIComponent(path);
    }
    let url;
    if (/^https:\/\//i.test(raw)) url = new URL(raw);
    else if (raw.startsWith("/uploads/products/") && product) url = new URL(raw, product.origin);
    else if (primary) url = new URL(raw, primary);
    else return "";
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return "";
    for (const [source, base] of [
      ["p", product],
      ["d", dande],
      ["a", primary],
      ["b", secondary],
    ]) {
      if (!base || url.origin !== base.origin) continue;
      const path = normalizePublicImagePath(url.pathname);
      if (!path || (source === "p" && !path.startsWith("/uploads/products/"))) return "";
      return "/api/product-image?source=" + source + "&path=" + encodeURIComponent(path);
    }
    return "";
  } catch {
    return "";
  }
}
