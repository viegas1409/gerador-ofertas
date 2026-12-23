// teste sem rede: node servidor/test/teste.mjs
import assert from "node:assert/strict";
import worker, { parecido, pontuar } from "../src/index.js";

let chamadas = [], responder;
globalThis.fetch = async (url, op = {}) => {
  chamadas.push({ url: String(url), corpo: typeof op.body === "string" ? JSON.parse(op.body) : op.body || null, h: op.headers });
  return responder(String(url), chamadas.at(-1).corpo);
};
const resp = (o) => new Response(JSON.stringify(o), { status: 200 });
function kv(inicial = {}) {
  const d = { ...inicial }, c = { le: 0, grava: 0, puts: [] };
  return {
    d, c,
    async get(k) { c.le++; return d[k] == null ? null : JSON.parse(d[k]); },
    async put(k, v) { c.grava++; c.puts.push(k); d[k] = v; }
  };
}
const env = (extra = {}) => ({ CHAVE_APP: "x", SHOPEE_APP_ID: "1", SHOPEE_SECRET: "s", DADOS: kv(), ...extra });
async function req(e, rota, corpo, chave = "x") {
  const r = await worker.fetch(new Request("https://w" + rota, {
    method: corpo === undefined ? "GET" : "POST",
    headers: chave ? { "X-Chave": chave } : {},
    body: corpo === undefined ? undefined : JSON.stringify(corpo)
  }), e);
  return { status: r.status, j: await r.json().catch(() => null) };
}
async function cron(e) {
  let p;
  await worker.scheduled({}, e, { waitUntil: (x) => p = x });
  await p;
}

// 1. chave
for (const rota of ["/produto?url=a", "/img?url=a", "/preparar", "/resultados", "/fila"])
  for (const c of ["", "errada"]) assert.equal((await req(env(), rota, undefined, c)).status, 401, rota);
assert.equal((await req(env(), "/", undefined, "")).status, 200);
assert.equal((await worker.fetch(new Request("https://w/fila", { method: "OPTIONS" }), env())).status, 200);

// 2. pontuação, cota e erro em commissionRate
const no = (id, nome, extra = {}) => ({ itemId: id, productName: nome, priceMin: "50", priceDiscountRate: 40, ratingStar: "4.8", sales: 10, offerLink: "https://s.shopee.com.br/" + id, ...extra });
const config = (o = {}) => JSON.stringify({ palavras: ["a"], porPalavra: 1, horaInicio: 0, horaFim: 24, robos: { shopee: { ativo: true, intervalo: 10 } }, ...o });
assert.ok(pontuar({ desconto: 70, vendas: 1e5, nota: 5, comissao: 0.2 }) === 100);
{
  const e = env(); e.DADOS = kv({ config: config() });
  responder = (u, c) => c.query.includes("commissionRate")
    ? resp({ errors: [{ message: 'Cannot query field "commissionRate"' }] })
    : resp({ data: { productOfferV2: { nodes: [no(1, "Coisa fraca qualquer"), no(2, "Outro objeto muito bom", { priceDiscountRate: 60, sales: 9000 })] } } });
  await cron(e);
  const fila = JSON.parse(e.DADOS.d.fila);
  assert.deepEqual(fila.map((o) => o.id), ["shopee-2"]);
}

// 3 e 4. preparar e resultados
let situacao = "ok", mutacaoFalha = false;
responder = (u, c) => {
  if (c.query.startsWith("mutation")) return mutacaoFalha ? resp({ errors: [{ message: "x" }] }) : resp({ data: { generateShortLink: { shortLink: "https://shope.ee/abc" } } });
  if (situacao === "indisponivel") return resp({ errors: [{ message: "x" }] });
  return resp({ data: { productOfferV2: { nodes: situacao === "acabou" ? [] : [{ priceMin: "50", priceDiscountRate: 50 }] } } });
};
const corpo = { linkProduto: "https://shopee.com.br/product/11/22?tel=999", preco: 50, canal: "video" };
for (const [nome, preco, esperado] of [["ok", 50, "ok"], ["ok", 60, "mudou"], ["acabou", 50, "acabou"], ["indisponivel", 50, "indisponivel"]]) {
  situacao = nome; chamadas = [];
  const e = env(), r = await req(e, "/preparar", { ...corpo, preco });
  assert.equal(r.j.situacao, esperado);
  assert.equal(r.j.link, "https://shope.ee/abc");
  if (esperado === "indisponivel") assert.equal(r.j.preco, null);
  assert.equal(e.DADOS.c.le + e.DADOS.c.grava, 0);
  const m = chamadas.find((x) => x.corpo.query.startsWith("mutation")).corpo.query;
  assert.ok(m.includes('subIds: ["video"]') && m.includes("/product/11/22") && !m.includes("tel="));
}
situacao = "ok"; mutacaoFalha = true;
assert.equal((await req(env(), "/preparar", corpo)).j.link, "");
assert.equal((await req(env(), "/preparar", { linkProduto: "https://shopee.com.br/x" })).status, 400);
{
  const agora = Math.floor(Date.now() / 1000);
  const n = (v, st, canal) => ({ purchaseTime: agora - 100, totalCommission: v, utmContent: canal + "----", orders: [{ orderStatus: st }] });
  responder = () => resp({ data: { conversionReport: { nodes: [n("1.10", "PENDING", "grupo"), n("2.20", "COMPLETED", "video"), n("9", "CANCELLED", "grupo")], pageInfo: { hasNextPage: false } } } });
  const e = env(); chamadas = [];
  const r = (await req(e, "/resultados")).j;
  assert.deepEqual(r.dias7, { total: 3.3, pendente: 1.1, concluida: 2.2, cancelada: 9 });
  assert.deepEqual(r.canais, { grupo: 1.1, instagram: 0, video: 2.2, outros: 0 });
  assert.ok(!/name|phone|address|orderId|buyerType|device/i.test(chamadas[0].corpo.query));
  await req(e, "/resultados");
  assert.equal(chamadas.length, 1);
}

// 5. parecidos
assert.ok(parecido("Fone Bluetooth Sem Fio TWS i12 Preto", "Fone de Ouvido Bluetooth TWS i12 Sem Fio Branco"));
assert.ok(!parecido("Air Fryer Mondial 4L", "Jogo de Panelas Tramontina"));

// 6. aviso no Telegram
{
  const real = Date.now;
  let relogio = Date.UTC(2026, 11, 22, 15), modo = "erro";
  Date.now = () => relogio;
  responder = (u) => u.includes("telegram") ? resp({ ok: true }) : modo === "erro" ? resp({ errors: [{ message: "quebrou" }] }) : resp({ data: { productOfferV2: { nodes: [] } } });
  const e = env({ TELEGRAM_TOKEN: "t", TELEGRAM_CHAT: "c" }); e.DADOS = kv({ config: config() });
  const rodar = async () => {
    chamadas = [];
    // o agendamento usa o horário atual
    await cron(e);
    relogio += 15 * 60000;
    return chamadas.filter((x) => x.url.includes("telegram")).length;
  };
  assert.deepEqual([await rodar(), await rodar(), await rodar(), await rodar()], [0, 0, 1, 0]);
  modo = "vazio"; await rodar();
  assert.equal(JSON.parse(e.DADOS.d.robos).shopee.falhas, 0);
  modo = "erro"; delete e.TELEGRAM_TOKEN; relogio += 7 * 36e5 - (relogio % 36e5);
  relogio = Date.UTC(2026, 11, 23, 15);
  assert.deepEqual([await rodar(), await rodar(), await rodar()], [0, 0, 0]);
  Date.now = real;
}

// 7. gravações
{
  const fila = Array.from({ length: 12 }, (_, i) => ({ id: "o" + i, criada: Date.now() }));
  const e = env(); e.DADOS = kv({ fila: JSON.stringify(fila) });
  const r = await req(e, "/fila/remover", { ids: fila.slice(0, 10).map((o) => o.id) });
  assert.deepEqual(r.j, { removidas: 10, restantes: 2 });
  assert.equal(e.DADOS.c.grava, 1);
  await req(e, "/fila/remover", { ids: ["nao"] });
  await req(e, "/fila/nao/descartar", {});
  assert.equal(e.DADOS.c.grava, 1);
  assert.equal((await req(e, "/config", { descontoMin: 0 })).j.config.descontoMin, 2);
}

// 8. painel e histórico
{
  assert.equal((await req(env(), "/painel", undefined, "")).status, 401);
  const agora = Date.now(), o = (id, e = {}) => ({ id, nome: "Produto " + id, preco: 10, link: "https://s.shopee.com.br/x", loja: "shopee", criada: agora, ...e });
  const e = env(); e.DADOS = kv({ fila: JSON.stringify([o("a"), o("b"), o("c", { link: "" })]) });
  assert.equal((await req(e, "/painel")).j.prontas, 2);
  await req(e, "/fila/a/enviada", {}); await req(e, "/fila/b/descartar", {});
  const j = (await req(e, "/painel")).j; assert.equal(j.prontas, 0); assert.deepEqual(j.enviadas.map((x) => x.id), ["a"]);
  assert.equal((await req(e, "/avisos/teste", {})).status, 404);
}
console.log("OK: critérios 1 a 8");
