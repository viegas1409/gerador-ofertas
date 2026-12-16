# Servidor do Gerador de Ofertas (Cloudflare Worker)

Recebe o link de afiliado e devolve foto, nome e preços para o app do celular.

- Publicar: automático a cada commit na `main` (Cloudflare Builds, caminho `/servidor`). Manual: `npx wrangler deploy`
- Credenciais (nunca vão para o GitHub):
  - Shopee: `npx wrangler secret put SHOPEE_APP_ID` e `npx wrangler secret put SHOPEE_SECRET`
  - Mercado Livre: `npx wrangler secret put ML_CLIENT_ID` e `npx wrangler secret put ML_CLIENT_SECRET`
- Ver se está no ar: abra o endereço do worker; ele mostra quais lojas estão ligadas.
