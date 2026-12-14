/**
 * A marca precoManual deve representar uma decisão manual explícita.
 * Divergência entre o Gist e a base interna, por si só, não é evidência
 * de edição manual: os preços públicos podem ser recalculados pelas regras
 * de origem durante a sincronização.
 *
 * FORCE_REFRESH_IMARAT_PRICES=1: não restaura preço antigo do Gist para
 * itens fonte=imarat (exceto precoManual explícito). Use em execução
 * controlada após auditoria de drift.
 */
import { isFourPiecePerfumeKit } from "./four-piece-perfume-kit-pricing.mjs";

export function isExplicitManualPrice(item) {
  return item?.precoManual === true ||
    item?.precoManual === "true" ||
    item?.precoManual === 1;
}

function priceNumber(value) {
  const raw = String(value ?? "").trim().replace(/[^0-9,.-]/g, "");
  if (!raw) return NaN;
  return Number(raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : raw);
}

/**
 * Reaproveita os preços públicos anteriores sem converter automaticamente
 * uma divergência em precoManual. Retorna true quando copiou os preços.
 * Registros com precoManual explícito permanecem totalmente protegidos.
 */
export function preservePublicPrice(target, publicItem) {
  if (isExplicitManualPrice(target)) return false;

  // Atualização controlada de preços Imarat: deixa prevalecer o recálculo
  // feito a partir da base atual da API raiz + regras de markup.
  const forceImarat = process.env.FORCE_REFRESH_IMARAT_PRICES === "1";
  const fonteTarget = String(target?.fonte || "").toLowerCase();
  const fontePublic = String(publicItem?.fonte || "").toLowerCase();
  if (forceImarat && (fonteTarget === "imarat" || fontePublic === "imarat")) {
    return false;
  }

  // Dande / acessórios: preço sempre recalculado pela regra sobre o base da raiz.
  const fonte = String(target?.fonte || publicItem?.fonte || "").toLowerCase();
  if (fonte === "acessorios" || fonte === "dande" || fonte === "dandê") return false;

  // Kits de 4 perfumes (Liquid/Hawas/etc.): não restaurar preço antigo do Gist.
  // A regra (+130/+125 sobre a base Imarat) deve prevalecer após o sync.
  const nome = String(target?.nome || publicItem?.nome || "").toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const isFourKit = /\bkit\b/.test(nome) && (
    /\b4\s*(?:pecas?|pcs?|unidades?|frascos?)\b/.test(nome) ||
    /\b4\s*x\s*\d+/.test(nome) ||
    /\bx\s*4\s*pcs?\b/.test(nome)
  );
  if (isFourKit) return false;

  // Brand Collection (Imarat ou API Brand): não restaurar preço antigo do Gist.
  // A regra unificada priceBrand deve prevalecer após o sync.
  const brandName = String(target?.nome || publicItem?.nome || "").toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const brandMeta = String(target?.fonte || publicItem?.fonte || "").toLowerCase();
  const brandLabel = String(target?.brand || publicItem?.brand || "").toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const isBrandCollection =
    brandMeta === "brand" ||
    brandLabel.includes("brand collection") ||
    brandLabel.includes("colecao brand") ||
    brandLabel.includes("coleção brand") ||
    /\bminiatura\s+brand\b/.test(brandName) ||
    /\bbrand\s+collection\b/.test(brandName) ||
    /\bbrand\s+\d{2,4}\b/.test(brandName);
  if (isBrandCollection) return false;

  const publicRetail = priceNumber(publicItem?.varejo);
  const publicWholesale = priceNumber(publicItem?.atacado);
  const currentRetail = priceNumber(target?.varejo);
  const currentWholesale = priceNumber(target?.atacado);
  if (!Number.isFinite(publicRetail) || !Number.isFinite(publicWholesale) ||
      (publicRetail === currentRetail && publicWholesale === currentWholesale)) {
    return false;
  }
  target.varejo = publicItem.varejo;
  target.atacado = publicItem.atacado;
  return true;
}

/**
 * Os kits Liquid e Hawas de quatro peças tiveram uma marcação manual antiga
 * indevida. Para esses dois registros, a regra de preço por origem deve ser
 * aplicada mesmo que a marcação histórica ainda exista. Outros preços manuais
 * explícitos continuam protegidos.
 */
export function shouldProtectManualPrice(item, category) {
  if (!isExplicitManualPrice(item)) return false;
  const name = String(item?.nome ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  const isAffectedKit = /^kit (?:liquid|hawas)(?:\s|$)/.test(name) &&
    isFourPiecePerfumeKit(item?.nome, category);
  return !isAffectedKit;
}
