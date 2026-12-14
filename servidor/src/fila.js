// Fila de ofertas (versão 2).
// De tempos em tempos (cron) busca promoções na API de afiliados da Shopee e guarda na fila.
// A noiva abre o app, vê a fila e aprova (envia) ou descarta cada oferta.
//
// KV "DADOS":
//   config        -> { palavras: [...], descontoMin, notaMin, porPalavra, ativo }
//   fila          -> [ oferta, ... ]   (mais novas primeiro, até MAX_FILA)
//   visto:<item>  -> "1" por 15 dias (não repete o mesmo produto)

const MAX_FILA = 80;
const CONFIG_PADRAO = {
  ativo: true,
  palavras: ["casa", "cozinha", "beleza", "moda feminina", "eletrônicos"],
  descontoMin: 30,  // % mínimo de desconto
  notaMin: 4.5,     // avaliação mínima
  porPalavra: 3,    // quantas ofertas novas por palavra a cada busca
};

export async function lerConfig(env) {
  const c = await env.DADOS.get("config", "json");
  return { ...CONFIG_PADRAO, ...(c || {}) };
}

export async function salvarConfig(env, nova) {
  const c = await lerConfig(env);
  const limpo = {
    ativo: nova.ativo !== undefined ? !!nova.ativo : c.ativo,
    palavras: Array.isArray(nova.palavras) ? nova.palavras.map(p => String(p).trim()).filter(Boolean).slice(0, 15) : c.palavras,
    descontoMin: clamp(nova.descontoMin ?? c.descontoMin, 0, 95),
    notaMin: clamp(nova.notaMin ?? c.notaMin, 0, 5),
    porPalavra: clamp(nova.porPalavra ?? c.porPalavra, 1, 10),
  };
  await env.DADOS.put("config", JSON.stringify(limpo));
  return limpo;
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v) || 0));

export async function lerFila(env) {
  return (await env.DADOS.get("fila", "json")) || [];
}

export async function marcar(env, id, acao) {
  const fila = await lerFila(env);
  const nova = fila.filter(o => o.id !== id);
  await env.DADOS.put("fila", JSON.stringify(nova));
  return { removida: nova.length !== fila.length, acao, restantes: nova.length };
}

export async function limparFila(env) {
  await env.DADOS.put("fila", "[]");
}

// Busca novas ofertas e coloca no topo da fila.
export async function atualizarFila(env, shopeeGQL) {
  if (!env.SHOPEE_APP_ID || !env.SHOPEE_SECRET) return { novas: 0, aviso: "Shopee sem credenciais" };
  const cfg = await lerConfig(env);
  if (!cfg.ativo) return { novas: 0, aviso: "Busca automática pausada" };

  const fila = await lerFila(env);
  const naFila = new Set(fila.map(o => o.id));
  const novas = [];
  const erros = [];

  for (const palavra of cfg.palavras) {
    let nodes = [];
    try {
      // sortType 2 = mais vendidos
      const q = `{ productOfferV2(keyword: ${JSON.stringify(palavra)}, sortType: 2, page: 1, limit: 40) {
        nodes { itemId shopId productName imageUrl priceMin priceMax priceDiscountRate ratingStar sales offerLink productLink shopName commissionRate }
      } }`;
      const d = await shopeeGQL(env, q);
      nodes = d?.productOfferV2?.nodes || [];
    } catch (e) {
      erros.push(`${palavra}: ${e.message}`);
      continue;
    }
    let pegas = 0;
    for (const n of nodes) {
      if (pegas >= cfg.porPalavra) break;
      const id = "shopee-" + n.itemId;
      const desconto = Number(n.priceDiscountRate) || 0;
      const nota = Number(n.ratingStar) || 0;
      if (desconto < cfg.descontoMin || nota < cfg.notaMin) continue;
      if (naFila.has(id) || await env.DADOS.get("visto:" + id)) continue;
      const por = Number(n.priceMin) || null;
      if (!por || !n.offerLink) continue;
      const de = desconto > 0 && desconto < 100 ? Math.round(por / (1 - desconto / 100) * 100) / 100 : null;
      novas.push({
        id, loja: "shopee", palavra,
        nome: n.productName, imagem: n.imageUrl, preco: por, precoOriginal: de, desconto,
        nota, vendas: Number(n.sales) || 0, comissao: Number(n.commissionRate) || 0,
        link: n.offerLink, loja_nome: n.shopName || "", criada: Date.now(),
      });
      naFila.add(id);
      await env.DADOS.put("visto:" + id, "1", { expirationTtl: 15 * 24 * 3600 });
      pegas++;
    }
  }

  const final = [...novas, ...fila].slice(0, MAX_FILA);
  await env.DADOS.put("fila", JSON.stringify(final));
  await env.DADOS.put("ultimaBusca", JSON.stringify({ quando: Date.now(), novas: novas.length, erros }));
  return { novas: novas.length, erros };
}
