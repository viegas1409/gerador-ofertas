// Servidor do Gerador de Ofertas (Cloudflare Worker).
// GET /produto?url=<link de afiliado>  -> { loja, nome, imagem, preco, precoOriginal, fonte }
// GET /img?url=<foto da loja>          -> a foto, liberada para o app desenhar na imagem
//
// GET  /fila                 -> { fila, config, robos }     (precisa da chave do app)
// POST /fila/atualizar       -> roda os robôs agora
// POST /fila/<id>/enviada    -> tira da fila (enviada)  |  /fila/<id>/descartar
// POST /config               -> salva nichos, intervalo de cada robô, desconto mínimo etc.
//
// POST /fila/remover          -> tira várias de uma vez { ids }
// POST /preparar              -> confere preço da Shopee e gera link rastreado { linkProduto, preco, canal }
// GET  /resultados            -> totais de comissão da Shopee (sem dados de compradores)
// GET  /painel                -> avisos no celular, próximo horário, envios do dia e histórico
// POST /avisos/aparelho | /avisos/sair | /avisos/teste -> liga, desliga e testa os avisos neste celular
// Tudo, menos GET /, exige a chave do app (cabeçalho X-Chave).
//
// Segredos (configurados com "npx wrangler secret put NOME"):
//   SHOPEE_APP_ID, SHOPEE_SECRET          -> API de afiliados da Shopee
//   ML_CLIENT_ID, ML_CLIENT_SECRET        -> aplicativo do Mercado Livre
//   AMAZON_ID, AMAZON_SECRET, AMAZON_TAG  -> Creators API da Amazon e a tag de afiliado
//   CHAVE_APP                             -> chave que o app usa para mexer na fila
//   TELEGRAM_TOKEN, TELEGRAM_CHAT         -> opcional: aviso quando um robô falha

import { centavos } from "./robos.js";
import { MAX_FILA, lerConfig, salvarConfig, lerFila, marcar, limparFila, lerRobos, atualizarFila } from "./fila.js";
import { avisarNaHora, painel, registrar, sair, testar, anotarEnviada } from "./avisos.js";

var ORIGENS = ["https://geradordeofertas.pages.dev", "https://viegas1409.github.io", "http://localhost:8765"];
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var HOSTS_LINK = /(^|\.)(amazon\.com\.br|amazon\.com|amzn\.to|amzn\.com|a\.co|shopee\.com\.br|shp\.ee|shope\.ee|mercadolivre\.com\.br|mercadolivre\.com|meli\.la|mercadolibre\.com)$/i;
var HOSTS_IMG = /(^|\.)(media-amazon\.com|ssl-images-amazon\.com|mlstatic\.com|susercontent\.com|shopee\.com\.br|shopeemobile\.com)$/i;
export default {
  // roda sozinho no horário do cron (wrangler.toml)
  async scheduled(evento, env, ctx) {
    ctx.waitUntil((async () => {
      const r = await avisarNaHora(env, precoAtual).catch((e) => ({ erro: console.error("aviso:", e.message) }));
      // chamou a loja ou o celular agora: a busca fica para daqui a 5 minutos, para não somar as chamadas externas das duas
      if (!r.usouRede) await atualizarFila(env);
    })());
  },
  async fetch(req, env) {
    const origem = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGENS.includes(origem) ? origem : ORIGENS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Chave",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin"
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const u = new URL(req.url);
    try {
      const p = u.pathname;
      if (p === "/") return json({ ok: true, shopee: !!env.SHOPEE_APP_ID, mercadolivre: !!env.ML_CLIENT_ID, amazon: !!env.AMAZON_ID }, 200, cors);
      const daFila = p === "/fila" || p.startsWith("/fila/") || p === "/config";
      if (daFila || ["/produto", "/img", "/preparar", "/resultados", "/painel"].includes(p) || p.startsWith("/avisos/")) {
        if (!env.CHAVE_APP || req.headers.get("X-Chave") !== env.CHAVE_APP) return json({ erro: "Chave do app incorreta" }, 401, cors);
        if (p === "/produto") return json(await produto(u.searchParams.get("url") || "", env), 200, cors);
        if (p === "/img") return await imagem(u.searchParams.get("url") || "", cors);
        if (p === "/preparar") {
          if (req.method !== "POST") throw new Error("Método não permitido");
          return json(await preparar(env, await req.json()), 200, cors);
        }
        if (p === "/resultados") return json(await resultados(env), 200, cors);
        if (p === "/painel") return json(await painel(env), 200, cors);
        if (p.startsWith("/avisos/")) {
          const rota = { "/avisos/aparelho": registrar, "/avisos/sair": sair, "/avisos/teste": testar }[p];
          if (!rota || req.method !== "POST") throw new Error("Rota desconhecida");
          return json(await rota(env, await req.json() || {}), 200, cors);
        }
        return json(await rotasFila(req, u, env), 200, cors);
      }
      return new Response("não encontrado", { status: 404, headers: cors });
    } catch (e) {
      return json({ erro: String(e.message || e).slice(0, 300) }, 400, cors);
    }
  }
};
async function rotasFila(req, u, env) {
  if (u.pathname === "/fila" && req.method === "GET") {
    const fila = await lerFila(env), novo = u.searchParams.get("v") === "2";
    return {
      fila: novo ? fila : fila.filter((o) => o.preco),
      config: await lerConfig(env),
      robos: await lerRobos(env)
    };
  }
  if (req.method !== "POST") throw new Error("Método não permitido");
  if (u.pathname === "/config") return { config: await salvarConfig(env, await req.json()) };
  if (u.pathname === "/fila/atualizar") return await atualizarFila(env, { agora: true });
  if (u.pathname === "/fila/limpar") {
    await limparFila(env);
    return { ok: true };
  }
  if (u.pathname === "/fila/remover") {
    const ids = (await req.json())?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_FILA || !ids.every((i) => typeof i === "string")) throw new Error("Lista de ofertas inválida");
    return await marcar(env, ids);
  }
  const m = u.pathname.match(/^\/fila\/([\w-]+)\/(enviada|descartar)$/);
  if (m) {
    const o = m[2] === "enviada" && (await lerFila(env)).find((x) => x.id === m[1]);
    const r = await marcar(env, [m[1]]);
    if (o) await anotarEnviada(env, o, (await req.json().catch(() => null))?.programada);
    return { removida: r.removidas > 0, acao: m[2], restantes: r.restantes };
  }
  throw new Error("Rota desconhecida");
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
}
function lojaDe(host) {
  if (/shopee|shp\.ee|shope\.ee/.test(host)) return "shopee";
  if (/amazon|amzn|a\.co/.test(host)) return "amazon";
  if (/mercadoli|meli\.la/.test(host)) return "mercadolivre";
  return "outra";
}
export async function produto(link, env) {
  let url;
  try {
    url = new URL(link.trim());
  } catch {
    throw new Error("Link inválido");
  }
  if (!HOSTS_LINK.test(url.hostname)) throw new Error("Só links da Amazon, Shopee e Mercado Livre");
  const final = await resolver(url.toString());
  const loja = lojaDe(new URL(final).hostname) !== "outra" ? lojaDe(new URL(final).hostname) : lojaDe(url.hostname);
  let r = { loja, nome: "", imagem: "", preco: null, precoOriginal: null, fonte: "", urlFinal: final };
  if (loja === "shopee") Object.assign(r, await shopee(final, env));
  else if (loja === "mercadolivre") Object.assign(r, await mercadoLivre(final, env));
  else if (loja === "amazon") Object.assign(r, await amazon(final));
  if (r.precoOriginal && r.preco && r.precoOriginal <= r.preco) r.precoOriginal = null;
  return r;
}
async function resolver(link) {
  let atual = link;
  for (let i = 0; i < 6; i++) {
    const r = await fetch(atual, { redirect: "manual", headers: { "User-Agent": UA, "Accept-Language": "pt-BR" } });
    const loc = r.headers.get("Location");
    if (r.status >= 300 && r.status < 400 && loc) {
      const prox = new URL(loc, atual);
      const volta = prox.searchParams.get("go") || prox.searchParams.get("next");
      if (/verification|verify|login/i.test(prox.pathname) && volta) return volta;
      atual = prox.toString();
      continue;
    }
    if (r.ok && /text\/html/.test(r.headers.get("Content-Type") || "") && i === 0 && !/amazon\.com/.test(new URL(atual).hostname)) {
      const h = (await r.text()).slice(0, 2e4);
      const m = h.match(/(?:http-equiv=["']refresh["'][^>]*url=|location(?:\.href)?\s*=\s*["'])([^"'>\s]+)/i);
      if (m) {
        atual = new URL(m[1].replace(/&amp;/g, "&"), atual).toString();
        continue;
      }
    }
    break;
  }
  return atual;
}
var num = (t) => {
  if (t == null) return null;
  t = String(t).replace(/[^\d.,]/g, "");
  if (!t) return null;
  if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
  else if (/\.\d{3}$/.test(t)) t = t.replace(/\./g, "");
  const v = parseFloat(t);
  return isFinite(v) && v > 0 ? v : null;
};
var limpa = (s) => (s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
async function amazon(link) {
  const r = await fetch(link, { headers: { "User-Agent": UA, "Accept-Language": "pt-BR,pt;q=0.9", "Accept": "text/html" } });
  const h = await r.text();
  if (/captcha|validateCaptcha/i.test(h.slice(0, 5e4)) && !/productTitle/.test(h)) throw new Error("A Amazon pediu verificação; tente de novo em instantes");
  const pega = (re) => {
    const m = h.match(re);
    return m ? m[1] : "";
  };
  const nome = limpa(pega(/id="productTitle"[^>]*>([\s\S]*?)<\/span>/));
  const imagem2 = pega(/id="landingImage"[^>]*data-old-hires="([^"]+)"/) || pega(/data-old-hires="([^"]+)"/) || pega(/"hiRes":"(https:[^"]+)"/) || pega(/id="landingImage"[^>]*src="([^"]+)"/);
  let i = -1;
  for (const id of ["corePriceDisplay_desktop_feature_div", "apex_desktop", "corePrice_feature_div"]) {
    i = h.indexOf(`id="${id}"`);
    if (i >= 0) break;
  }
  const bloco = i >= 0 ? h.slice(i, i + 15e3) : h;
  let preco = null;
  const rotulo = bloco.match(/id="apex-pricetopay-accessibility-label"[^>]*>\s*(R\$[^<]*?\d[\d.,]*)/);
  if (rotulo) preco = num(rotulo[1].replace(/&nbsp;/g, " ").match(/R\$\s*([\d.,]+)/)[1]);
  if (!preco) {
    const pt = bloco.match(/priceToPay[\s\S]{0,600}?class="a-price-whole">([\d.]+)[\s\S]{0,200}?class="a-price-fraction">(\d+)/);
    if (pt) preco = num(pt[1] + "," + pt[2]);
  }
  if (!preco) {
    const m = bloco.match(/class="a-price[^"]*priceToPay[^"]*"[\s\S]*?class="a-offscreen">\s*([^<\s][^<]*)</) || bloco.match(/class="a-price(?![^"]*a-text-price)[^"]*"[^>]*>\s*<span class="a-offscreen">\s*([^<\s][^<]*)</);
    if (m) preco = num(m[1]);
  }
  const reDe = [
    /class="a-price a-text-price[^"]*apex-basisprice-value[^"]*"[^>]*>\s*<span class="a-offscreen">([^<]+)</,
    /class="a-price a-text-price"[^>]*data-a-strike="true"[^>]*>\s*<span class="a-offscreen">([^<]+)</,
    /class="a-price a-text-price"[^>]*>\s*<span class="a-offscreen">([^<]+)</,
    /basisPrice[\s\S]{0,800}?class="a-offscreen">([^<]+)</
  ];
  let precoOriginal = null;
  for (const re of reDe) {
    const m = bloco.match(re);
    if (m) {
      precoOriginal = num(m[1]);
      break;
    }
  }
  return { nome, imagem: imagem2, preco, precoOriginal, fonte: "página da Amazon" };
}
async function shopee(link, env) {
  const ids = idsShopee(link);
  if (!ids) throw new Error("Não achei o código do produto no link da Shopee");
  if (!env.SHOPEE_APP_ID || !env.SHOPEE_SECRET) return { fonte: "shopee-sem-credencial" };
  const p = (await consultaShopee(env, ids))?.[0];
  if (!p) throw new Error("A Shopee não encontrou este produto");
  const preco = num(p.priceMin);
  return {
    nome: p.productName,
    imagem: p.imageUrl,
    preco,
    precoOriginal: precoDe(preco, Number(p.priceDiscountRate) || 0),
    fonte: "API Shopee"
  };
}
function idsShopee(link) {
  const m = link.match(/-i\.(\d+)\.(\d+)/) || link.match(/\/product\/(\d+)\/(\d+)/) || link.match(/\/(\d+)\/(\d+)(?:[/?#]|$)/);
  return m ? { shopId: m[1], itemId: m[2] } : null;
}
var precoDe = (preco, desc) => preco && desc > 0 && desc < 100 ? centavos(preco / (1 - desc / 100)) : null;
async function consultaShopee(env, { shopId, itemId }, max) {
  const d = await shopeeGQL(env, `{ productOfferV2(shopId: ${shopId}, itemId: ${itemId}, limit: 1) { nodes { productName imageUrl priceMin priceMax priceDiscountRate } } }`, 1, max);
  return d?.productOfferV2?.nodes;
}
// preço da oferta agora, com uma tentativa só; null se a loja não respondeu
async function precoAtual(env, o) {
  const ids = idsShopee(o.linkProduto || "");
  if (!ids) return null;
  const l = await consultaShopee(env, ids, 1);
  if (!Array.isArray(l)) return null;
  if (!l[0]) return { acabou: true };
  const preco = num(l[0].priceMin), desconto = Number(l[0].priceDiscountRate) || 0;
  return preco ? { preco, desconto, precoOriginal: precoDe(preco, desconto) } : null;
}
var CANAIS = ["grupo", "instagram", "video"];
async function linkRastreado(env, { shopId, itemId }, canal) {
  const origem = `https://shopee.com.br/product/${shopId}/${itemId}`;
  const d = await shopeeGQL(env, `mutation { generateShortLink(input: {originUrl: ${JSON.stringify(origem)}, subIds: [${JSON.stringify(canal)}]}) { shortLink } }`, 1, 2);
  const u = new URL(d?.generateShortLink?.shortLink);
  if (u.protocol !== "https:" || !HOSTS_LINK.test(u.hostname)) throw new Error("link inesperado");
  return u.toString();
}
// na hora de enviar: confere o preço e gera o link com o canal (não usa o KV)
async function preparar(env, corpo) {
  let url;
  try {
    url = new URL(String(corpo?.linkProduto || "").trim());
  } catch {
    throw new Error("Link inválido");
  }
  const ids = HOSTS_LINK.test(url.hostname) && lojaDe(url.hostname) === "shopee" && idsShopee(url.toString());
  if (!ids) throw new Error("Não achei o código do produto no link da Shopee");
  const canal = CANAIS.includes(corpo.canal) ? corpo.canal : "grupo";
  const r = { situacao: "indisponivel", preco: null, precoOriginal: null, desconto: 0, link: "", rastreado: false };
  if (!env.SHOPEE_APP_ID || !env.SHOPEE_SECRET) return r;
  const [curto, consulta] = await Promise.allSettled([linkRastreado(env, ids, canal), consultaShopee(env, ids, 2)]);
  if (curto.status === "fulfilled") {
    r.link = curto.value;
    r.rastreado = true;
  }
  if (consulta.status !== "fulfilled" || !Array.isArray(consulta.value)) return r;
  const p = consulta.value[0];
  if (!p) return { ...r, situacao: "acabou" };
  const preco = num(p.priceMin);
  if (!preco) return r;
  const desc = Number(p.priceDiscountRate) || 0, visto = Number(corpo.preco);
  return {
    ...r,
    situacao: visto > 0 && Math.round(visto * 100) !== Math.round(preco * 100) ? "mudou" : "ok",
    preco,
    precoOriginal: precoDe(preco, desc),
    desconto: desc
  };
}
async function paginasComissao(env, inicio, fim, detalhe) {
  const nodes = [];
  let scrollId = "", sobrou = false;
  for (let i = 0; i < 4; i++) {
    const d = await shopeeGQL(env, `{ conversionReport(purchaseTimeStart: ${inicio}, purchaseTimeEnd: ${fim}, limit: 500${scrollId ? ", scrollId: " + JSON.stringify(scrollId) : ""}) {
      nodes { purchaseTime totalCommission${detalhe ? " utmContent orders { orderStatus }" : ""} } pageInfo { hasNextPage scrollId } } }`, 1, 1);
    const c = d?.conversionReport;
    if (!c) throw new Error("Shopee: resposta vazia");
    nodes.push(...c.nodes || []);
    sobrou = !!c.pageInfo?.hasNextPage;
    scrollId = c.pageInfo?.scrollId || "";
    if (!sobrou || !scrollId) break;
  }
  return { nodes, parcial: sobrou };
}
function somarComissoes(nodes, agora) {
  const zero = () => ({ total: 0, pendente: 0, concluida: 0, cancelada: 0 });
  const dias7 = zero(), dias30 = zero(), canais = { grupo: 0, instagram: 0, video: 0, outros: 0 };
  for (const n of nodes) {
    const valor = Math.round((Number(n.totalCommission) || 0) * 100);
    const st = (n.orders || []).map((o) => String(o.orderStatus).toUpperCase());
    const situacao = st.length && st.every((s) => s === "CANCELLED") ? "cancelada" : st.length && st.every((s) => s === "COMPLETED") ? "concluida" : "pendente";
    const canal = String(n.utmContent || "").split("-")[0].toLowerCase();
    for (const d of agora - n.purchaseTime <= 7 * 86400 ? [dias7, dias30] : [dias30]) {
      d[situacao] += valor;
      if (situacao !== "cancelada") d.total += valor;
    }
    if (situacao !== "cancelada") canais[CANAIS.includes(canal) ? canal : "outros"] += valor;
  }
  for (const o of [dias7, dias30, canais]) for (const k in o) o[k] /= 100;
  return { dias7, dias30, canais };
}
// só os totais, guardados por 30 min
async function resultados(env) {
  const cache = await env.DADOS.get("resultados", "json");
  if (cache && Date.now() - cache.atualizado < 30 * 6e4) return cache;
  if (!env.SHOPEE_APP_ID || !env.SHOPEE_SECRET) throw new Error("A conta da Shopee ainda não está conectada");
  let r;
  try {
    const fim = Math.floor(Date.now() / 1e3), inicio = fim - 30 * 86400;
    let semDetalhe = false, lido;
    try {
      lido = await paginasComissao(env, inicio, fim, true);
    } catch (e) {
      if (!/field|utmContent|orderStatus|orders/i.test(e.message)) throw e;
      semDetalhe = true;
      lido = await paginasComissao(env, inicio, fim, false);
    }
    r = { atualizado: Date.now(), ...somarComissoes(lido.nodes, fim), parcial: lido.parcial, semDetalhe, aviso: "" };
  } catch {
    if (cache) return { ...cache, aviso: "A Shopee não respondeu agora. Mostrando os últimos valores salvos." };
    throw new Error("Não deu para consultar as comissões na Shopee. Tente de novo em alguns minutos.");
  }
  await env.DADOS.put("resultados", JSON.stringify(r));
  return r;
}
export async function shopeeGQL(env, query, tentativa = 1, max = 4) {
  const corpo = JSON.stringify({ query });
  const ts = Math.floor(Date.now() / 1e3);
  const assinatura = await sha256(env.SHOPEE_APP_ID + ts + corpo + env.SHOPEE_SECRET);
  const r = await fetch("https://open-api.affiliate.shopee.com.br/graphql", {
    method: "POST",
    body: corpo,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `SHA256 Credential=${env.SHOPEE_APP_ID}, Timestamp=${ts}, Signature=${assinatura}`
    }
  });
  const j = await r.json();
  if (j.errors && tentativa < max && /10000|system error/i.test(j.errors[0].message)) { await new Promise((ok) => setTimeout(ok, tentativa * 1500)); return shopeeGQL(env, query, tentativa + 1, max); } if (j.errors) throw new Error("Shopee: " + (j.errors[0].message || "erro na API"));
  return j.data;
}
async function sha256(txt) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(txt));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
var tokenML = null;
async function tokenMercadoLivre(env) {
  if (tokenML && tokenML.expira > Date.now()) return tokenML.valor;
  const r = await fetch("https://api.mercadolibre.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.ML_CLIENT_ID, client_secret: env.ML_CLIENT_SECRET })
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Mercado Livre recusou as credenciais: " + (j.message || j.error || r.status));
  tokenML = { valor: j.access_token, expira: Date.now() + (j.expires_in - 300) * 1e3 };
  return tokenML.valor;
}
export async function mlApi(env) {
  const tk = await tokenMercadoLivre(env);
  const get = async (p) => {
    const r = await fetch("https://api.mercadolibre.com" + p, { headers: { Authorization: "Bearer " + tk } });
    if (r.ok) return r.json();
    get.erros.push({ caminho: p, status: r.status });
    return null;
  };
  get.erros = [];
  return get;
}
async function mercadoLivre(link, env) {
  const u = new URL(link);
  let item = (u.searchParams.get("item_id") || u.searchParams.get("wid") || "").replace("-", "") || (link.match(/MLB-?(\d{6,})/) && !/\/p\/MLB/.test(link) ? "MLB" + link.match(/MLB-?(\d{6,})/)[1] : "");
  let catalogo = (link.match(/\/p\/(MLB\d+)/) || [])[1];
  const temCredencial2 = !!(env.ML_CLIENT_ID && env.ML_CLIENT_SECRET);
  let daPagina = null;
  if (!item && !catalogo || !temCredencial2) {
    daPagina = await paginaMercadoLivre(link);
    if (daPagina.nome && daPagina.preco) return daPagina;
    item = item || daPagina.item;
    catalogo = catalogo || daPagina.catalogo;
    if (!temCredencial2) {
      if (daPagina.nome) return daPagina;
      throw new Error("Abri o link, mas não achei o produto na página do Mercado Livre");
    }
    if (!item && !catalogo) throw new Error("Não achei o código do produto no link do Mercado Livre");
  }
  const get = await mlApi(env);
  if (item) {
    const it = await get(`/items/${item}`);
    if (it && it.title) {
      return {
        nome: it.title,
        imagem: (it.pictures?.[0]?.secure_url || it.thumbnail || "").replace(/-[A-Z]\.(jpg|webp)$/, "-O.$1"),
        preco: it.price,
        precoOriginal: it.original_price,
        catalogo: catalogo || it.catalog_product_id || "",
        fonte: "API Mercado Livre"
      };
    }
  }
  if (catalogo) {
    const p = await get(`/products/${catalogo}`);
    if (p && p.name) {
      const bb = p.buy_box_winner || {};
      return {
        nome: p.name,
        imagem: p.pictures?.[0]?.url || "",
        preco: bb.price || null,
        precoOriginal: bb.original_price || null,
        catalogo,
        fonte: "API Mercado Livre"
      };
    }
  }
  throw new Error("O Mercado Livre não devolveu este produto");
}
async function paginaMercadoLivre(link) {
  const r = await fetch(link, { headers: { "User-Agent": UA, "Accept-Language": "pt-BR,pt;q=0.9", "Accept": "text/html" } });
  if (/verification|verify|login/i.test(new URL(r.url || link).pathname)) throw new Error("O Mercado Livre pediu verificação para abrir o link");
  if (!r.ok) throw new Error("O Mercado Livre bloqueou a consulta (erro " + r.status + ")");
  return lerPaginaML(await r.text());
}
export function lerPaginaML(h) {
  const p = h.indexOf('"id":"card-featured"'), card = p < 0 ? null : objetoDepois(h.slice(p), '"polycards":[');
  if (card) {
    const comp = (t) => (card.components || []).find((c) => c.type === t)?.[t];
    const meta = card.metadata || {}, preco = comp("price") || {};
    const foto = card.pictures?.pictures?.[0]?.id;
    return {
      nome: limpa(comp("title")?.text) || metaTag(h, "og:title").replace(/ - R\$ [\d.,]+$/, ""),
      imagem: foto ? `https://http2.mlstatic.com/D_NQ_NP_2X_${foto}-F.jpg` : metaTag(h, "og:image"),
      preco: preco.current_price?.value || null,
      precoOriginal: preco.previous_price?.value || null,
      item: /^MLB\d+$/.test(meta.id) ? meta.id : "",
      catalogo: /^MLB\d+$/.test(meta.product_id) ? meta.product_id : "",
      fonte: "página do Mercado Livre"
    };
  }
  const ehProduto = /ui-pdp-title/.test(h);
  const titulo = h.match(/<h1[^>]*ui-pdp-title[^>]*>([\s\S]*?)<\/h1>/);
  const atual = h.match(/<meta[^>]*itemprop="price"[^>]*content="([\d.]+)"/);
  const antigo = h.match(/"original_price"\s*:\s*([\d.]+)/);
  return {
    nome: titulo ? limpa(titulo[1].replace(/<[^>]+>/g, "")) : "",
    imagem: ehProduto ? metaTag(h, "og:image") : "",
    preco: ehProduto && atual ? Number(atual[1]) : null,
    precoOriginal: ehProduto && antigo ? Number(antigo[1]) : null,
    item: "",
    catalogo: "",
    fonte: "página do Mercado Livre"
  };
}
function metaTag(h, nome) {
  const m = h.match(new RegExp(`<meta[^>]*property="${nome}"[^>]*content="([^"]+)"`));
  return m ? limpa(m[1]) : "";
}
function objetoDepois(h, chave) {
  const k = h.indexOf(chave);
  const ini = k < 0 ? -1 : h.indexOf("{", k);
  if (ini < 0) return null;
  let nivel = 0, texto = false;
  for (let i = ini; i < h.length; i++) {
    const c = h[i];
    if (texto) {
      if (c === "\\") i++;
      else if (c === '"') texto = false;
      continue;
    }
    if (c === '"') texto = true;
    else if (c === "{") nivel++;
    else if (c === "}" && --nivel === 0) {
      try {
        return JSON.parse(h.slice(ini, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}
async function imagem(link, cors) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return new Response("", { status: 400, headers: cors });
  }
  if (!HOSTS_IMG.test(url.hostname)) return new Response("", { status: 403, headers: cors });
  const r = await fetch(url.toString(), { headers: { "User-Agent": UA }, cf: { cacheTtl: 86400 } });
  if (!r.ok) return new Response("", { status: 502, headers: cors });
  return new Response(r.body, { headers: {
    ...cors,
    "Content-Type": r.headers.get("Content-Type") || "image/jpeg",
    "Cache-Control": "private, max-age=86400"
  } });
}

export { parecido } from "./fila.js";
export { pontuar } from "./robos.js";
