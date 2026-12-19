// Servidor do Gerador de Ofertas (Cloudflare Worker).
// GET /produto?url=<link de afiliado>  -> { loja, nome, imagem, preco, precoOriginal, fonte }
// GET /img?url=<foto da loja>          -> a foto, liberada para o app desenhar na imagem
//
// GET  /fila                 -> { fila, config, robos }     (precisa da chave do app)
// POST /fila/atualizar       -> roda os robôs agora
// POST /fila/<id>/enviada    -> tira da fila (enviada)  |  /fila/<id>/descartar
// POST /config               -> salva nichos, intervalo de cada robô, desconto mínimo etc.
//
// Segredos (configurados com "npx wrangler secret put NOME"):
//   SHOPEE_APP_ID, SHOPEE_SECRET          -> API de afiliados da Shopee
//   ML_CLIENT_ID, ML_CLIENT_SECRET        -> aplicativo do Mercado Livre
//   AMAZON_ID, AMAZON_SECRET, AMAZON_TAG  -> Creators API da Amazon e a tag de afiliado
//   CHAVE_APP                             -> chave que o app usa para mexer na fila

import { lerConfig, salvarConfig, lerFila, marcar, limparFila, atualizarFila, lerRobos } from "./fila.js";

const ORIGENS = ["https://geradordeofertas.pages.dev", "https://viegas1409.github.io", "http://localhost:8765"];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HOSTS_LINK = /(^|\.)(amazon\.com\.br|amazon\.com|amzn\.to|amzn\.com|a\.co|shopee\.com\.br|shp\.ee|mercadolivre\.com\.br|mercadolivre\.com|meli\.la|mercadolibre\.com)$/i;
const HOSTS_IMG = /(^|\.)(media-amazon\.com|ssl-images-amazon\.com|mlstatic\.com|susercontent\.com|shopee\.com\.br|shopeemobile\.com)$/i;

export default {
  // roda sozinho no horário do cron (wrangler.toml)
  async scheduled(evento, env, ctx) {
    ctx.waitUntil(atualizarFila(env));
  },

  async fetch(req, env) {
    const origem = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGENS.includes(origem) ? origem : ORIGENS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Chave",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const u = new URL(req.url);
    try {
      if (u.pathname === "/produto") return json(await produto(u.searchParams.get("url") || "", env), 200, cors);
      if (u.pathname === "/img") return await imagem(u.searchParams.get("url") || "", cors);
      if (u.pathname === "/fila" || u.pathname.startsWith("/fila/") || u.pathname === "/config") {
        if (!env.CHAVE_APP || req.headers.get("X-Chave") !== env.CHAVE_APP) return json({ erro: "Chave do app incorreta" }, 401, cors);
        return json(await rotasFila(req, u, env), 200, cors);
      }
      if (u.pathname === "/") return json({ ok: true, shopee: !!env.SHOPEE_APP_ID, mercadolivre: !!env.ML_CLIENT_ID, amazon: !!env.AMAZON_ID }, 200, cors);
      return new Response("não encontrado", { status: 404, headers: cors });
    } catch (e) {
      return json({ erro: String(e.message || e).slice(0, 300) }, 400, cors);
    }
  },
};

async function rotasFila(req, u, env) {
  if (u.pathname === "/fila" && req.method === "GET") {
    // versões antigas do app não sabem mostrar oferta sem preço
    const fila = await lerFila(env), novo = u.searchParams.get("v") === "2";
    return { fila: novo ? fila : fila.filter(o => o.preco), config: await lerConfig(env),
             robos: await lerRobos(env) };
  }
  if (req.method !== "POST") throw new Error("Método não permitido");
  if (u.pathname === "/config") return { config: await salvarConfig(env, await req.json()) };
  if (u.pathname === "/fila/atualizar") return await atualizarFila(env, { agora: true });
  if (u.pathname === "/fila/limpar") { await limparFila(env); return { ok: true }; }
  const m = u.pathname.match(/^\/fila\/([\w-]+)\/(enviada|descartar)$/);
  if (m) return await marcar(env, m[1], m[2]);
  throw new Error("Rota desconhecida");
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
}

function lojaDe(host) {
  if (/shopee|shp\.ee/.test(host)) return "shopee";
  if (/amazon|amzn|a\.co/.test(host)) return "amazon";
  if (/mercadoli|meli\.la/.test(host)) return "mercadolivre";
  return "outra";
}

/* ---------------- produto ---------------- */
async function produto(link, env) {
  let url;
  try { url = new URL(link.trim()); } catch { throw new Error("Link inválido"); }
  if (!HOSTS_LINK.test(url.hostname)) throw new Error("Só links da Amazon, Shopee e Mercado Livre");

  // Links curtos de afiliado (amzn.to, meli.la, s.shopee...) redirecionam para o produto.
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
      // páginas de verificação/login guardam o endereço do produto no parâmetro "go"
      const volta = prox.searchParams.get("go") || prox.searchParams.get("next");
      if (/verification|verify|login/i.test(prox.pathname) && volta) return volta;
      atual = prox.toString(); continue;
    }
    // alguns encurtadores redirecionam por HTML/JS
    if (r.ok && /text\/html/.test(r.headers.get("Content-Type") || "") && i === 0 && !/amazon\.com/.test(new URL(atual).hostname)) {
      const h = (await r.text()).slice(0, 20000);
      const m = h.match(/(?:http-equiv=["']refresh["'][^>]*url=|location(?:\.href)?\s*=\s*["'])([^"'>\s]+)/i);
      if (m) { atual = new URL(m[1].replace(/&amp;/g, "&"), atual).toString(); continue; }
    }
    break;
  }
  return atual;
}

const num = t => {
  if (t == null) return null;
  t = String(t).replace(/[^\d.,]/g, "");
  if (!t) return null;
  if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
  else if (/\.\d{3}$/.test(t)) t = t.replace(/\./g, "");
  const v = parseFloat(t);
  return isFinite(v) && v > 0 ? v : null;
};
const limpa = s => (s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();

/* ---------------- Amazon (lê a página do produto) ---------------- */
async function amazon(link) {
  const r = await fetch(link, { headers: { "User-Agent": UA, "Accept-Language": "pt-BR,pt;q=0.9", "Accept": "text/html" } });
  const h = await r.text();
  if (/captcha|validateCaptcha/i.test(h.slice(0, 50000)) && !/productTitle/.test(h)) throw new Error("A Amazon pediu verificação; tente de novo em instantes");
  const pega = re => { const m = h.match(re); return m ? m[1] : ""; };
  const nome = limpa(pega(/id="productTitle"[^>]*>([\s\S]*?)<\/span>/));
  const imagem = pega(/id="landingImage"[^>]*data-old-hires="([^"]+)"/) || pega(/data-old-hires="([^"]+)"/) ||
                 pega(/"hiRes":"(https:[^"]+)"/) || pega(/id="landingImage"[^>]*src="([^"]+)"/);
  // bloco de preço principal, na ordem de preferência
  let i = -1;
  for (const id of ["corePriceDisplay_desktop_feature_div", "apex_desktop", "corePrice_feature_div"]) {
    i = h.indexOf(`id="${id}"`); if (i >= 0) break;
  }
  const bloco = i >= 0 ? h.slice(i, i + 15000) : h;
  // preço atual: vários formatos usados pela Amazon
  let preco = null;
  const rotulo = bloco.match(/id="apex-pricetopay-accessibility-label"[^>]*>\s*(R\$[^<]*?\d[\d.,]*)/);
  if (rotulo) preco = num(rotulo[1].replace(/&nbsp;/g, " ").match(/R\$\s*([\d.,]+)/)[1]);
  if (!preco) {
    const pt = bloco.match(/priceToPay[\s\S]{0,600}?class="a-price-whole">([\d.]+)[\s\S]{0,200}?class="a-price-fraction">(\d+)/);
    if (pt) preco = num(pt[1] + "," + pt[2]);
  }
  if (!preco) {
    const m = bloco.match(/class="a-price[^"]*priceToPay[^"]*"[\s\S]*?class="a-offscreen">\s*([^<\s][^<]*)</) ||
              bloco.match(/class="a-price(?![^"]*a-text-price)[^"]*"[^>]*>\s*<span class="a-offscreen">\s*([^<\s][^<]*)</);
    if (m) preco = num(m[1]);
  }
  // preço "De" (riscado): formatos antigo e novo da Amazon
  const reDe = [/class="a-price a-text-price[^"]*apex-basisprice-value[^"]*"[^>]*>\s*<span class="a-offscreen">([^<]+)</,
                /class="a-price a-text-price"[^>]*data-a-strike="true"[^>]*>\s*<span class="a-offscreen">([^<]+)</,
                /class="a-price a-text-price"[^>]*>\s*<span class="a-offscreen">([^<]+)</,
                /basisPrice[\s\S]{0,800}?class="a-offscreen">([^<]+)</];
  let precoOriginal = null;
  for (const re of reDe) { const m = bloco.match(re); if (m) { precoOriginal = num(m[1]); break; } }
  return { nome, imagem, preco, precoOriginal, fonte: "página da Amazon" };
}

/* ---------------- Shopee (API oficial de afiliados) ---------------- */
async function shopee(link, env) {
  const m = link.match(/-i\.(\d+)\.(\d+)/) || link.match(/\/product\/(\d+)\/(\d+)/) || link.match(/\/(\d+)\/(\d+)(?:[/?#]|$)/);
  if (!m) throw new Error("Não achei o código do produto no link da Shopee");
  const [shopId, itemId] = [m[1], m[2]];
  if (!env.SHOPEE_APP_ID || !env.SHOPEE_SECRET) return { fonte: "shopee-sem-credencial" };

  const d = await shopeeGQL(env, `{ productOfferV2(shopId: ${shopId}, itemId: ${itemId}, limit: 1) { nodes { productName imageUrl priceMin priceMax priceDiscountRate } } }`);
  const p = d?.productOfferV2?.nodes?.[0];
  if (!p) throw new Error("A Shopee não encontrou este produto");
  const preco = num(p.priceMin);
  const desc = Number(p.priceDiscountRate) || 0;
  return { nome: p.productName, imagem: p.imageUrl, preco,
           precoOriginal: preco && desc > 0 && desc < 100 ? Math.round(preco / (1 - desc / 100) * 100) / 100 : null,
           fonte: "API Shopee" };
}

export async function shopeeGQL(env, query) {
  const corpo = JSON.stringify({ query });
  const ts = Math.floor(Date.now() / 1000);
  const assinatura = await sha256(env.SHOPEE_APP_ID + ts + corpo + env.SHOPEE_SECRET);
  const r = await fetch("https://open-api.affiliate.shopee.com.br/graphql", {
    method: "POST", body: corpo,
    headers: { "Content-Type": "application/json",
               "Authorization": `SHA256 Credential=${env.SHOPEE_APP_ID}, Timestamp=${ts}, Signature=${assinatura}` },
  });
  const j = await r.json();
  if (j.errors) throw new Error("Shopee: " + (j.errors[0].message || "erro na API"));
  return j.data;
}

async function sha256(txt) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(txt));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}

/* ---------------- Mercado Livre (API oficial) ---------------- */
let tokenML = null;
async function tokenMercadoLivre(env) {
  if (tokenML && tokenML.expira > Date.now()) return tokenML.valor;
  const r = await fetch("https://api.mercadolibre.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.ML_CLIENT_ID, client_secret: env.ML_CLIENT_SECRET }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Mercado Livre recusou as credenciais: " + (j.message || j.error || r.status));
  tokenML = { valor: j.access_token, expira: Date.now() + (j.expires_in - 300) * 1000 };
  return tokenML.valor;
}

// devolve uma função que consulta a API; null quando a loja não responde aquela consulta
export async function mlApi(env) {
  const tk = await tokenMercadoLivre(env);
  const get = async p => {
    const r = await fetch("https://api.mercadolibre.com" + p, { headers: { Authorization: "Bearer " + tk } });
    if (r.ok) return r.json();
    get.erros.push({ caminho: p, status: r.status });
    return null;
  };
  get.erros = [];  // consultas recusadas, para o robô explicar por que não trouxe nada
  return get;
}

async function mercadoLivre(link, env) {
  const u = new URL(link);
  let item = (u.searchParams.get("item_id") || u.searchParams.get("wid") || "").replace("-", "") ||
               (link.match(/MLB-?(\d{6,})/) && !/\/p\/MLB/.test(link) ? "MLB" + link.match(/MLB-?(\d{6,})/)[1] : "");
  let catalogo = (link.match(/\/p\/(MLB\d+)/) || [])[1];
  const temCredencial = !!(env.ML_CLIENT_ID && env.ML_CLIENT_SECRET);

  // Link de afiliado (meli.la) abre a página /social/..., onde o produto está dentro
  // da página e não no endereço. Sem credencial da API, os dados também vêm da página.
  let daPagina = null;
  if ((!item && !catalogo) || !temCredencial) {
    daPagina = await paginaMercadoLivre(link);
    if (daPagina.nome && daPagina.preco) return daPagina;
    item = item || daPagina.item;
    catalogo = catalogo || daPagina.catalogo;
    if (!temCredencial) {
      if (daPagina.nome) return daPagina;
      throw new Error("Abri o link, mas não achei o produto na página do Mercado Livre");
    }
    if (!item && !catalogo) throw new Error("Não achei o código do produto no link do Mercado Livre");
  }

  const get = await mlApi(env);
  if (item) {
    const it = await get(`/items/${item}`);
    if (it && it.title) {
      return { nome: it.title, imagem: (it.pictures?.[0]?.secure_url || it.thumbnail || "").replace(/-[A-Z]\.(jpg|webp)$/, "-O.$1"),
               preco: it.price, precoOriginal: it.original_price, catalogo: catalogo || it.catalog_product_id || "", fonte: "API Mercado Livre" };
    }
  }
  if (catalogo) {
    const p = await get(`/products/${catalogo}`);
    if (p && p.name) {
      const bb = p.buy_box_winner || {};
      return { nome: p.name, imagem: p.pictures?.[0]?.url || "", preco: bb.price || null, precoOriginal: bb.original_price || null, catalogo,
               fonte: "API Mercado Livre" };
    }
  }
  throw new Error("O Mercado Livre não devolveu este produto");
}

// Lê o produto em destaque na página. Se o Mercado Livre recusar o acesso, avisa e para.
async function paginaMercadoLivre(link) {
  const r = await fetch(link, { headers: { "User-Agent": UA, "Accept-Language": "pt-BR,pt;q=0.9", "Accept": "text/html" } });
  if (/verification|verify|login/i.test(new URL(r.url || link).pathname)) throw new Error("O Mercado Livre pediu verificação para abrir o link");
  if (!r.ok) throw new Error("O Mercado Livre bloqueou a consulta (erro " + r.status + ")");
  return lerPaginaML(await r.text());
}

export function lerPaginaML(h) {
  // página de afiliado: o produto do link fica no bloco "card-featured"; o resto são recomendações
  const p = h.indexOf('"id":"card-featured"'), card = p < 0 ? null : objetoDepois(h.slice(p), '"polycards":[');
  if (card) {
    const comp = t => (card.components || []).find(c => c.type === t)?.[t];
    const meta = card.metadata || {}, preco = comp("price") || {};
    const foto = card.pictures?.pictures?.[0]?.id;
    return { nome: limpa(comp("title")?.text) || metaTag(h, "og:title").replace(/ - R\$ [\d.,]+$/, ""), imagem: foto ? `https://http2.mlstatic.com/D_NQ_NP_2X_${foto}-F.jpg` : metaTag(h, "og:image"),
             preco: preco.current_price?.value || null, precoOriginal: preco.previous_price?.value || null,
             item: /^MLB\d+$/.test(meta.id) ? meta.id : "", catalogo: /^MLB\d+$/.test(meta.product_id) ? meta.product_id : "",
             fonte: "página do Mercado Livre" };
  }
  // página normal de produto
  const ehProduto = /ui-pdp-title/.test(h);
  const titulo = h.match(/<h1[^>]*ui-pdp-title[^>]*>([\s\S]*?)<\/h1>/);
  const atual = h.match(/<meta[^>]*itemprop="price"[^>]*content="([\d.]+)"/);
  const antigo = h.match(/"original_price"\s*:\s*([\d.]+)/);
  return { nome: titulo ? limpa(titulo[1].replace(/<[^>]+>/g, "")) : "", imagem: ehProduto ? metaTag(h, "og:image") : "",
           preco: ehProduto && atual ? Number(atual[1]) : null, precoOriginal: ehProduto && antigo ? Number(antigo[1]) : null,
           item: "", catalogo: "", fonte: "página do Mercado Livre" };
}

function metaTag(h, nome) {
  const m = h.match(new RegExp(`<meta[^>]*property="${nome}"[^>]*content="([^"]+)"`));
  return m ? limpa(m[1]) : "";
}

// recorta e lê o objeto JSON que vem logo depois de uma chave
function objetoDepois(h, chave) {
  const k = h.indexOf(chave);
  const ini = k < 0 ? -1 : h.indexOf("{", k);
  if (ini < 0) return null;
  let nivel = 0, texto = false;
  for (let i = ini; i < h.length; i++) {
    const c = h[i];
    if (texto) { if (c === "\\") i++; else if (c === '"') texto = false; continue; }
    if (c === '"') texto = true;
    else if (c === "{") nivel++;
    else if (c === "}" && --nivel === 0) { try { return JSON.parse(h.slice(ini, i + 1)); } catch { return null; } }
  }
  return null;
}

/* ---------------- foto ---------------- */
async function imagem(link, cors) {
  let url;
  try { url = new URL(link); } catch { return new Response("", { status: 400, headers: cors }); }
  if (!HOSTS_IMG.test(url.hostname)) return new Response("", { status: 403, headers: cors });
  const r = await fetch(url.toString(), { headers: { "User-Agent": UA }, cf: { cacheTtl: 86400 } });
  if (!r.ok) return new Response("", { status: 502, headers: cors });
  return new Response(r.body, { headers: { ...cors, "Content-Type": r.headers.get("Content-Type") || "image/jpeg",
                                           "Cache-Control": "public, max-age=86400" } });
}
