// Como cada robô busca na sua loja. Só APIs oficiais, com as contas dela.
// Cada busca devolve ofertas: { id, nome, imagem, preco, precoOriginal, desconto, nota, vendas, link, linkProduto }
// "link" é o link de afiliado. No Mercado Livre ele vem vazio: a loja não tem API pública para gerar esse link,
// então ela gera no Mercado Livre e cola no app antes de compartilhar.

import { shopeeGQL, mlApi } from "./index.js";

export const LOJAS = ["shopee", "amazon", "mercadolivre"];

export function temCredencial(env, loja) {
  if (loja === "shopee") return !!(env.SHOPEE_APP_ID && env.SHOPEE_SECRET);
  if (loja === "amazon") return !!(env.AMAZON_ID && env.AMAZON_SECRET && env.AMAZON_TAG);
  return !!(env.ML_CLIENT_ID && env.ML_CLIENT_SECRET);
}

const centavos = v => Math.round(v * 100) / 100;

/* ---------------- Shopee: mais vendidos do nicho ---------------- */
async function buscaShopee(env, { nicho, pagina }) {
  const d = await shopeeGQL(env, `{ productOfferV2(keyword: ${JSON.stringify(nicho)}, sortType: 2, page: ${pagina}, limit: 40) {
    nodes { itemId productName imageUrl priceMin priceDiscountRate ratingStar sales offerLink productLink } } }`);
  return (d?.productOfferV2?.nodes || []).filter(n => n.offerLink).map(n => {
    const preco = Number(n.priceMin) || null, desconto = Number(n.priceDiscountRate) || 0;
    return { id: "shopee-" + n.itemId, nome: n.productName, imagem: n.imageUrl, preco, desconto,
             precoOriginal: preco && desconto > 0 && desconto < 100 ? centavos(preco / (1 - desconto / 100)) : null,
             nota: Number(n.ratingStar) || 0, vendas: Number(n.sales) || 0, link: n.offerLink, linkProduto: n.productLink || "" };
  });
}

/* ---------------- Amazon: Creators API ---------------- */
let tokenAmz = null;
async function tokenAmazon(env) {
  if (tokenAmz && tokenAmz.expira > Date.now()) return tokenAmz.valor;
  const r = await fetch("https://api.amazon.com/auth/o2/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", client_id: env.AMAZON_ID, client_secret: env.AMAZON_SECRET, scope: "creatorsapi::default" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("a Amazon recusou as credenciais (" + (j.error || r.status) + ")");
  tokenAmz = { valor: j.access_token, expira: Date.now() + ((j.expires_in || 3600) - 300) * 1000 };
  return tokenAmz.valor;
}

async function buscaAmazon(env, { nicho, pagina, cfg }) {
  const corpo = { marketplace: "www.amazon.com.br", partnerTag: env.AMAZON_TAG, keywords: nicho, itemCount: 10, itemPage: pagina,
                  resources: ["images.primary.large", "itemInfo.title", "offersV2.listings.price"] };
  if (cfg.descontoMin >= 1) corpo.minSavingPercent = Math.floor(cfg.descontoMin);
  if (cfg.notaMin >= 1) corpo.minReviewsRating = Math.min(4, Math.floor(cfg.notaMin));
  const r = await fetch("https://creatorsapi.amazon/catalog/v1/searchItems", {
    method: "POST", body: JSON.stringify(corpo),
    headers: { "Authorization": "Bearer " + await tokenAmazon(env), "Content-Type": "application/json", "x-marketplace": "www.amazon.com.br" },
  });
  const t = await r.text();
  if (/AssociateNotEligible|eligibility/i.test(t)) throw new Error("a conta ainda não tem as 10 vendas em 30 dias que a Amazon exige");
  if (!r.ok) throw new Error("a Amazon respondeu erro " + r.status);
  return (JSON.parse(t).searchResult?.items || []).map(i => {
    const p = i.offersV2?.listings?.[0]?.price || {};
    const preco = p.money?.amount || null, de = p.savingBasis?.money?.amount || null;
    let link = "";
    try { const u = new URL(i.detailPageURL); if (!u.searchParams.get("tag")) u.searchParams.set("tag", env.AMAZON_TAG); link = u.toString(); } catch {}
    return { id: "amazon-" + i.asin, nome: i.itemInfo?.title?.displayValue, imagem: i.images?.primary?.large?.url || "", preco, precoOriginal: de,
             desconto: p.savings?.percentage || (de > preco ? Math.round((1 - preco / de) * 100) : 0), nota: 0, vendas: 0, link, linkProduto: link };
  }).filter(o => o.link);
}

/* ---------------- Mercado Livre: mais vendidos da categoria ---------------- */
const CATEGORIAS = { casa: "MLB1574", beleza: "MLB1246", moda: "MLB1430", tecnologia: "MLB1000", celular: "MLB1051", "informática": "MLB1648",
                     eletrodomésticos: "MLB5726", "bebê": "MLB1384", pet: "MLB1071", esporte: "MLB1276", brinquedos: "MLB1132" };

async function buscaML(env, { nicho, pagina, cfg, jaVisto }) {
  const get = await mlApi(env);
  let cat = CATEGORIAS[nicho];
  if (!cat) cat = (await get("/sites/MLB/domain_discovery/search?limit=1&q=" + encodeURIComponent(nicho)))?.[0]?.category_id;
  const top = cat ? await get(`/highlights/MLB/category/${cat}`) : null;
  // 2 consultas por produto: no máximo 12 por rodada, para não passar do limite da Cloudflare
  const ids = [], repetidos = new Set();
  const juntar = lista => {
    for (const id of lista) {
      if (jaVisto("ml-" + id)) repetidos.add(id);
      else if (ids.length < 12 && !ids.includes(id)) ids.push(id);
    }
  };
  juntar((top?.content || []).filter(c => c.type === "PRODUCT").map(c => c.id));
  // a lista de mais vendidos costuma ter poucos produtos de catálogo: completa com a busca no catálogo
  if (ids.length < 12) {
    const b = await get(`/products/search?status=active&site_id=MLB&limit=20&offset=${(pagina - 1) * 20}&q=${encodeURIComponent(nicho)}`);
    juntar((b?.results || []).map(x => x.id));
  }
  if (!ids.length) {
    if (repetidos.size) return [];
    const st = [...new Set(get.erros.map(e => e.status))].join(", ");
    throw new Error(`não achei produtos para "${nicho}"` + (st ? ` (a loja recusou a consulta: erro ${st})` : ""));
  }
  const negou = id => get.erros.some(e => e.caminho === `/products/${id}/items` && [401, 403].includes(e.status));
  // se a loja recusar o preço do primeiro, não insiste nos outros: eles entram na fila sem preço
  const primeiro = await get(`/products/${ids[0]}/items`), fechado = negou(ids[0]);
  const ofertas = (await Promise.all(ids.map(async (id, i) => {
    const [p, a] = await Promise.all([get(`/products/${id}`), i === 0 ? primeiro : fechado ? null : get(`/products/${id}/items`)]);
    const m = (a?.results || []).filter(x => x.price).sort((x, y) => x.price - y.price)[0];
    if (!p) return null;
    if (!m) return !fechado && !negou(id) ? null :
      { id: "ml-" + id, nome: p.name, imagem: (p.pictures?.[0]?.url || "").replace(/^http:/, "https:"), preco: null, precoOriginal: null, semPreco: true,
        desconto: 0, nota: 0, vendas: 0, link: "", linkProduto: `https://www.mercadolivre.com.br/p/${id}` };
    const de = m.original_price > m.price ? m.original_price : null;
    return { id: "ml-" + id, nome: p.name, imagem: (p.pictures?.[0]?.url || "").replace(/^http:/, "https:"), preco: m.price, precoOriginal: de,
             desconto: de ? Math.round((1 - m.price / de) * 100) : 0, nota: 0, vendas: 0, link: "",
             linkProduto: `https://www.mercadolivre.com.br/p/${id}` };
  }))).filter(Boolean);
  if (!ofertas.length) throw new Error(`${ids.length} produtos vistos em "${nicho}", nenhum com preço à venda`);
  return ofertas;
}

export const BUSCAS = { shopee: buscaShopee, amazon: buscaAmazon, mercadolivre: buscaML };
