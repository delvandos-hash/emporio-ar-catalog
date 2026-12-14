# Sincronização do catálogo — Empório A.R

## Fluxo atual

O workflow `.github/workflows/sync-stock.yml` é o fluxo principal de sincronização do catálogo. Ele roda automaticamente todos os dias às **08h e 20h (horário de Brasília)** e também pode ser iniciado manualmente pelo GitHub Actions.

A execução completa consulta as fontes configuradas:
- Imarat
- Brand Collection
- Sophia
- Franny
- Dande

O sincronizador principal é `scripts/sync-catalog.mjs`. A atualização complementar de disponibilidade usa `scripts/sync-stock.mjs`.

## Proteção dos dados

- Um produto só é removido quando a coleta da respectiva fonte é concluída e sua ausência é confirmada.
- Falha, resposta inválida, paginação incompleta ou coleta suspeita deve interromper a reconciliação destrutiva.
- Preços manuais (`precoManual`), identidade de variantes, imagens e referências públicas devem ser preservados conforme as regras do sincronizador.
- Por padrão, preços públicos Imarat já publicados no Gist são **preservados** (`preservePublicPrice`) para não oscilar a cada sync, mesmo que a base da API raiz mude.
- Brand Collection, Dande/acessórios e kits de 4 peças **recalculam** a cada sync (não restauram preço antigo do Gist).
- Os cinco itens próprios de Scoop Premiado não pertencem às fontes externas e devem ser preservados.
- O catálogo público é sanitizado antes da publicação no Gist.

## Atualizar preços Imarat (quando a raiz mudou)

Quando a Imarat alterar preços de custo/base e o catálogo ficar defasado:

1. No GitHub → **Actions** → **Sync catálogo (estoque + novos produtos)** → **Run workflow**.
2. Marque **dry_run = true** e **refresh_imarat_prices = true**.
3. Rode e confira o log:
   - `LIVE_PUBLIC_PRICES_PROTECTED` deve cair (menos restaurações do Gist).
   - Não deve haver erros de paginação/fonte.
4. Se o resultado estiver ok, rode de novo com **dry_run = false** e **refresh_imarat_prices = true** para publicar.
5. Itens com `precoManual: true` continuam protegidos e **não** mudam.

Variável de ambiente equivalente: `FORCE_REFRESH_IMARAT_PRICES=1` (só no job do workflow; o agendamento diário **não** força refresh).

## Gist e site

O catálogo online consulta `/api/catalogo`, servido pela Netlify Function `get-catalog.mjs`, que lê o Gist `catalogo.json`. Por isso, uma publicação válida do Gist pode atualizar os dados visíveis sem deploy do site.

Mudanças no código das Netlify Functions, na interface, nos redirects ou em `netlify.toml` exigem novo deploy para entrarem em produção.

## Execução manual

No GitHub:
1. Abra **Actions**.
2. Selecione **Sync catálogo (estoque + novos produtos)**.
3. Clique em **Run workflow**.
4. Opções:
   - `dry_run` — só simula, não grava Gist nem `data.js`.
   - `refresh_imarat_prices` — recalcula preços Imarat a partir da base atual da API.
   - `restore_previous_catalog` — só em recuperação controlada de `public_id`.
5. Não habilite a restauração de snapshot sem necessidade confirmada.

## Arquivos centrais

- `scripts/sync-catalog.mjs` — sincronização completa das fontes.
- `scripts/sync-stock.mjs` — atualização de disponibilidade.
- `scripts/public-catalog.mjs` — sanitização do catálogo público.
- `scripts/manual-price-protection.mjs` — proteção de preço manual e flag `FORCE_REFRESH_IMARAT_PRICES`.
- `scripts/restore-gist-only-legacy.mjs` — preservação segura de registros legados com identidade confirmada.
- `netlify/functions/stock-sync.js` — estoque consultado pelo site em tempo real.
- `.github/workflows/sync-stock.yml` — agendamento e execução principal.

Os relatórios em `docs/` documentam homologações anteriores e não substituem o fluxo operacional acima.
