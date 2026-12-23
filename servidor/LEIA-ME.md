# Servidor do Gerador de Ofertas (Cloudflare Worker)

Recebe o link de afiliado e devolve foto, nome e preços para o app do celular.

- Publicar: automático a cada commit na `main` (Cloudflare Builds, caminho `/servidor`). Manual: `npx wrangler deploy`
- Credenciais (nunca vão para o GitHub):
  - Shopee: `npx wrangler secret put SHOPEE_APP_ID` e `npx wrangler secret put SHOPEE_SECRET`
  - Mercado Livre: `npx wrangler secret put ML_CLIENT_ID` e `npx wrangler secret put ML_CLIENT_SECRET`
- Ver se está no ar: abra o endereço do worker; ele mostra quais lojas estão ligadas.
  - Aviso de falha no Telegram (opcional): `npx wrangler secret put TELEGRAM_TOKEN` e `npx wrangler secret put TELEGRAM_CHAT`
- Testar sem internet: `node servidor/test/teste.mjs`
- Ao mudar rotas, publique a tela (pasta principal) antes do servidor. A tela vai para o Cloudflare Pages por envio manual.

## Avisos no celular

- Na hora marcada, o servidor escolhe a oferta da Shopee, confere o preço e manda um aviso (Web Push). Quem envia no WhatsApp é a pessoa.
- As chaves dos avisos são criadas sozinhas na primeira vez e ficam no KV (`push`). Não há segredo novo para configurar.
- Dados no KV: `aparelhos` (até 3), `avisos` (último horário) e `enviadas` (histórico).
- O aviso e a busca nunca rodam juntos, para caber nas 50 chamadas externas do plano gratuito.
