const PROXY_ORIGIN = "https://catalogo-interno.invalid";
const IMAGE_SOURCES = new Set(["a", "b", "p", "d"]);
const BLOCKED_IMAGE_FILENAMES = new Set([
  "1793210957_d0b7bcf06500577a2bfd.webp",
  // Lote jeans Sophia — arte promocional com preço do fornecedor (não usar no catálogo)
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
    } catch { break; }
  }
  return false;
}

function safeBase(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

export function normalizePublicImagePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "";
  let decoded;
  try { decoded = decodeURIComponent(value); } catch { return ""; }
  if (decoded.startsWith("//") || decoded.includes("%") || decoded.includes("\\") || /[\u0000-\u001f\u007f]/.test(decoded) ||
      decoded.includes("?") || decoded.includes("#") ||
      decoded.split("/").some((part) => part === "." || part === "..") || decoded.length > 2048) return "";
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
      // Compatibilidade com o formato anterior do Preview #5/#4:
      // naquela versão, somente imagens da Imarat passavam pelo proxy
      // e a rota não carregava o parâmetro "source".
      const requestedSource = existing.searchParams.get("source") || "";
      const source = requestedSource || (path.startsWith("/uploads/products/") ? "p" : "");
      if (!IMAGE_SOURCES.has(source) || !path || (source === "p" && !path.startsWith("/uploads/products/"))) return "";
      return "/api/product-image?source=" + source + "&path=" + encodeURIComponent(path);
    }
    let url;
    if (/^https:\/\//i.test(raw)) url = new URL(raw);
    else if (raw.startsWith("/uploads/products/") && product) url = new URL(raw, product.origin);
    else if (primary) url = new URL(raw, primary);
    else return "";
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return "";
    for (const [source, base] of [["p", product], ["d", dande], ["a", primary], ["b", secondary]]) {
      if (!base || url.origin !== base.origin) continue;
      const path = normalizePublicImagePath(url.pathname);
      if (!path || (source === "p" && !path.startsWith("/uploads/products/"))) return "";
      return "/api/product-image?source=" + source + "&path=" + encodeURIComponent(path);
    }
    return "";
  } catch { return ""; }
}
