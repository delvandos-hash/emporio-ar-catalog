/**
 * Aplica preço manual do Kit Miniatura Sabah (= regra Kit Vulcan / Kit Miniatura 9).
 * Uso: node scripts/set-manual-kit-sabah.mjs
 * Também marca precoManual=true para a Action não sobrescrever.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataPath = path.join(__dirname, '..', 'js', 'data.js');
let raw = fs.readFileSync(dataPath, 'utf8');
const m = raw.match(/export const DATA = (\{[\s\S]*?\});\s*\nexport const WHATSAPP/);
if (!m) throw new Error('DATA não encontrado em js/data.js');
const DATA = JSON.parse(m[1]);
const V = '290,00', A = '250,00';
let n = 0;
for (const groups of Object.values(DATA)) {
  for (const g of groups || []) {
    for (const it of g.items || []) {
      const nome = String(it.nome || '');
      const nlow = nome.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (!(nlow.includes('kit') && nlow.includes('sabah') && (nlow.includes('miniatura') || nlow.includes('mini')))) continue;
      it.varejo = V;
      it.atacado = A;
      it.precoManual = true;
      n++;
      console.log('SABAH', nome, '->', V, A, 'precoManual=true');
    }
  }
}
const out = raw.slice(0, m.start(1)) + JSON.stringify(DATA) + raw.slice(m.end(1));
fs.writeFileSync(dataPath, out, 'utf8');
console.log(`Kit Miniatura Sabah atualizados: ${n}`);
