import { shopeeGQL, mlApi } from "./index.js";

export var LOJAS = ["shopee", "amazon", "mercadolivre"];
export function temCredencial(env, loja) {
  if (loja === "shopee") return !!(env.SHOPEE_APP_ID && env.SHOPEE_SECRET);
  if (loja === "amazon") return !!(env.AMAZON_ID && env.AMAZON_SECRET && env.AMAZON_TAG);
  return !!(env.ML_CLIENT_ID && env.ML_CLIENT_SECRET);
}
export var centavos = (v) => Math.round(v * 100) / 100;
var semComissao = false; // vira true se a API recusar o campo commissionRate
async function buscaShopee(env, { nicho, pagina }) {
  const consulta = () => shopeeGQL(env, `{ productOfferV2(keyword: ${JSON.stringify(nicho)}, sortType: 2, page: ${pagina}, limit: 40) {
    nodes { itemId productName imageUrl priceMin priceDiscountRate ratingStar sales offerLink productLink${semComissao ? "" : " commissionRate"} } } }`);
  let d;
  try {
    d = await consulta();
  } catch (e) {
    if (!/commissionRate/i.test(e.message)) throw e;
    semComissao = true;
    d = await consulta();
  }
  return (d?.productOfferV2?.nodes || []).filter((n) => n.offerLink).map((n) => {
    const preco = Number(n.priceMin) || null, desconto = Number(n.priceDiscountRate) || 0;
    return {
      id: "shopee-" + n.itemId,
      nome: n.productName,
      imagem: n.imageUrl,
      preco,
      desconto,
      precoOriginal: preco && desconto > 0 && desconto < 100 ? centavos(preco / (1 - desconto / 100)) : null,
      nota: Number(n.ratingStar) || 0,
      vendas: Number(n.sales) || 0,
      comissao: Number(n.commissionRate) || 0,
      link: n.offerLink,
      linkProduto: n.productLink || ""
    };
  });
}
// nota de 0 a 100 para escolher a melhor oferta de cada nicho
export function pontuar(o) {
  const desconto = Math.min(o.desconto || 0, 70) / 70 * 40;
  const vendas = Math.min(Math.log10(1 + (o.vendas || 0)) / 5, 1) * 30;
  const nota = (o.nota ? Math.min(1, Math.max(0, o.nota - 4)) : 0.5) * 20;
  const comissao = Math.min((o.comissao || 0) / 0.2, 1) * 10;
  return desconto + vendas + nota + comissao;
}
var tokenAmz = null;
async function tokenAmazon(env) {
  if (tokenAmz && tokenAmz.expira > Date.now()) return tokenAmz.valor;
  const r = await fetch("https://api.amazon.com/auth/o2/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", client_id: env.AMAZON_ID, client_secret: env.AMAZON_SECRET, scope: "creatorsapi::default" })
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("a Amazon recusou as credenciais (" + (j.error || r.status) + ")");
  tokenAmz = { valor: j.access_token, expira: Date.now() + ((j.expires_in || 3600) - 300) * 1e3 };
  return tokenAmz.valor;
}
async function buscaAmazon(env, { nicho, pagina, cfg }) {
  const corpo = {
    marketplace: "www.amazon.com.br",
    partnerTag: env.AMAZON_TAG,
    keywords: nicho,
    itemCount: 10,
    itemPage: pagina,
    resources: ["images.primary.large", "itemInfo.title", "offersV2.listings.price"]
  };
  if (cfg.descontoMin >= 1) corpo.minSavingPercent = Math.floor(cfg.descontoMin);
  if (cfg.notaMin >= 1) corpo.minReviewsRating = Math.min(4, Math.floor(cfg.notaMin));
  const r = await fetch("https://creatorsapi.amazon/catalog/v1/searchItems", {
    method: "POST",
    body: JSON.stringify(corpo),
    headers: { "Authorization": "Bearer " + await tokenAmazon(env), "Content-Type": "application/json", "x-marketplace": "www.amazon.com.br" }
  });
  const t = await r.text();
  if (/AssociateNotEligible|eligibility/i.test(t)) throw new Error("a conta ainda não tem as 10 vendas em 30 dias que a Amazon exige");
  if (!r.ok) throw new Error("a Amazon respondeu erro " + r.status);
  return (JSON.parse(t).searchResult?.items || []).map((i) => {
    const p = i.offersV2?.listings?.[0]?.price || {};
    const preco = p.money?.amount || null, de = p.savingBasis?.money?.amount || null;
    let link = "";
    try {
      const u = new URL(i.detailPageURL);
      if (!u.searchParams.get("tag")) u.searchParams.set("tag", env.AMAZON_TAG);
      link = u.toString();
    } catch {
    }
    return {
      id: "amazon-" + i.asin,
      nome: i.itemInfo?.title?.displayValue,
      imagem: i.images?.primary?.large?.url || "",
      preco,
      precoOriginal: de,
      desconto: p.savings?.percentage || (de > preco ? Math.round((1 - preco / de) * 100) : 0),
      nota: 0,
      vendas: 0,
      link,
      linkProduto: link
    };
  }).filter((o) => o.link);
}
var CATEGORIAS = {
  casa: "MLB1574",
  beleza: "MLB1246",
  moda: "MLB1430",
  tecnologia: "MLB1000",
  celular: "MLB1051",
  "informática": "MLB1648",
  eletrodomésticos: "MLB5726",
  "bebê": "MLB1384",
  pet: "MLB1071",
  esporte: "MLB1276",
  brinquedos: "MLB1132"
};
async function buscaML(env, { nicho, pagina, cfg, jaVisto }) {
  const get = await mlApi(env);
  let cat = CATEGORIAS[nicho];
  if (!cat) cat = (await get("/sites/MLB/domain_discovery/search?limit=1&q=" + encodeURIComponent(nicho)))?.[0]?.category_id;
  const top = cat ? await get(`/highlights/MLB/category/${cat}`) : null;
  const ids = [], repetidos = new Set();
  const juntar = (lista) => {
    for (const id of lista) {
      if (jaVisto("ml-" + id)) repetidos.add(id);
      else if (ids.length < 5 && !ids.includes(id)) ids.push(id);
    }
  };
  juntar((top?.content || []).filter((c) => c.type === "PRODUCT").map((c) => c.id));
  if (ids.length < 5) {
    const b = await get(`/products/search?status=active&site_id=MLB&limit=20&offset=${(pagina - 1) * 20}&q=${encodeURIComponent(nicho)}`);
    juntar((b?.results || []).map((x) => x.id));
  }
  if (!ids.length) {
    if (repetidos.size) return [];
    const st = [...new Set(get.erros.map((e) => e.status))].join(", ");
    const erro = new Error(`não achei produtos para "${nicho}"` + (st ? ` (a loja recusou a consulta: erro ${st})` : ""));
    if (!st) erro.vazio = true;
    throw erro;
  }
  const negou = (id) => get.erros.some((e) => e.caminho === `/products/${id}/items` && [401, 403].includes(e.status));
  const primeiro = await get(`/products/${ids[0]}/items`), fechado = negou(ids[0]);
  const ofertas = (await Promise.all(ids.map(async (id, i) => {
    const [p, a] = await Promise.all([get(`/products/${id}`), i === 0 ? primeiro : fechado ? null : get(`/products/${id}/items`)]);
    const m = (a?.results || []).filter((x) => x.price).sort((x, y) => x.price - y.price)[0];
    if (!p) return null;
    if (!m) return !fechado && !negou(id) ? null : {
      id: "ml-" + id,
      nome: p.name,
      imagem: (p.pictures?.[0]?.url || "").replace(/^http:/, "https:"),
      preco: null,
      precoOriginal: null,
      semPreco: true,
      desconto: 0,
      nota: 0,
      vendas: 0,
      link: "",
      linkProduto: `https://www.mercadolivre.com.br/p/${id}`
    };
    const de = m.original_price > m.price ? m.original_price : null;
    return {
      id: "ml-" + id,
      nome: p.name,
      imagem: (p.pictures?.[0]?.url || "").replace(/^http:/, "https:"),
      preco: m.price,
      precoOriginal: de,
      desconto: de ? Math.round((1 - m.price / de) * 100) : 0,
      nota: 0,
      vendas: 0,
      link: "",
      linkProduto: `https://www.mercadolivre.com.br/p/${id}`
    };
  }))).filter(Boolean);
  if (!ofertas.length) throw Object.assign(new Error(`${ids.length} produtos vistos em "${nicho}", nenhum com preço à venda`), { vazio: true });
  return ofertas;
}
export var BUSCAS = { shopee: buscaShopee, amazon: buscaAmazon, mercadolivre: buscaML };
