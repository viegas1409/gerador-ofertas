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

// 8. avisos no celular
{
  const { vezDe, proximo, escolher, horariosDoDia } = await import("../src/avisos.js");
  const { createECDH, createPublicKey, verify, hkdfSync, createDecipheriv, randomBytes } = await import("node:crypto");
  const u64 = (b) => Buffer.from(b).toString("base64url");
  // hora de Brasília
  const h = (hh, mm = 0, dia = 23) => Date.UTC(2026, 11, dia, hh + 3, mm);
  const c = (a) => ({ horaInicio: 8, horaFim: 22, avisos: { ativo: true, modo: "intervalo", cada: 15, horarios: ["09:00", "20:30"], qtd: 2, ...a } });
  assert.equal(horariosDoDia(c()).length, 56);
  assert.equal(vezDe(c(), h(7, 59)), ""); assert.match(vezDe(c(), h(8, 0)), / 08:00$/);
  assert.match(vezDe(c(), h(9, 20)), / 09:15$/); assert.match(vezDe(c(), h(21, 55)), / 21:45$/); assert.equal(vezDe(c(), h(22, 0)), "");
  assert.equal(proximo(c(), h(9, 20)), h(9, 30)); assert.equal(proximo(c(), h(21, 50)), h(8, 0, 24)); assert.equal(proximo(c({ ativo: false }), h(9)), null);
  const f = { modo: "horarios" };
  assert.match(vezDe(c(f), h(9, 25)), / 09:00$/); assert.equal(vezDe(c(f), h(9, 30)), ""); assert.equal(proximo(c(f), h(10)), h(20, 30)); assert.equal(proximo(c(f), h(23)), h(9, 0, 24));

  const real = Date.now; let relogio = h(9, 0); Date.now = () => relogio;
  const of = (id, extra = {}) => ({ id: "shopee-" + id, loja: "shopee", nome: "Produto " + id, preco: 50, desconto: 40, nota: 4.8, vendas: 100, palavra: "casa", link: "https://s.shopee.com.br/" + id, linkProduto: "https://shopee.com.br/product/9/" + id, criada: relogio, ...extra });
  assert.deepEqual(escolher([of(1), of(2, { desconto: 60 }), of(3, { palavra: "moda", desconto: 35 }), of(4, { avisada: 1 }), of(5, { loja: "amazon" }), of(6, { link: "" })]).map((o) => o.id), ["shopee-2", "shopee-3", "shopee-1"]);

  // um celular de mentira, com chaves de verdade
  const cel = createECDH("prime256v1"); cel.generateKeys(); const auth = randomBytes(16);
  const ap = { endpoint: "https://fcm.googleapis.com/fcm/send/abcdefghijklmnopqrstuvwxyz", p256dh: u64(cel.getPublicKey()), auth: u64(auth), nome: "Android" };
  const abrir = (corpo) => {
    const b = Buffer.from(corpo), sal = b.subarray(0, 16), n = b[20], dele = b.subarray(21, 21 + n), cif = b.subarray(21 + n);
    const base = Buffer.from(hkdfSync("sha256", cel.computeSecret(dele), auth, Buffer.concat([Buffer.from("WebPush: info\0"), cel.getPublicKey(), dele]), 32));
    const k = Buffer.from(hkdfSync("sha256", base, sal, "Content-Encoding: aes128gcm\0", 16)), nn = Buffer.from(hkdfSync("sha256", base, sal, "Content-Encoding: nonce\0", 12));
    const d = createDecipheriv("aes-128-gcm", k, nn); d.setAuthTag(cif.subarray(-16));
    const claro = Buffer.concat([d.update(cif.subarray(0, -16)), d.final()]); assert.equal(claro.at(-1), 2);
    return JSON.parse(claro.subarray(0, -1).toString());
  };
  const e = env(), robos = Object.fromEntries(["shopee", "amazon", "mercadolivre"].map((l) => [l, { ativo: false }]));
  let push = 201, precos = {};
  responder = (u, q) => u.includes("fcm.googleapis") ? new Response(null, { status: push }) : (() => {
    const id = q.query.match(/itemId: (\d+)/)?.[1], p = precos[id];
    return p === "erro" ? resp({ errors: [{ message: "system error 10000" }] }) : resp({ data: { productOfferV2: { nodes: p === "acabou" ? [] : [{ priceMin: String(p ?? 50), priceDiscountRate: 40 }] } } });
  })();
  const pushes = () => chamadas.filter((x) => x.url.includes("fcm"));
  const tick = async () => { chamadas = []; await cron(e); return pushes(); };
  const fila = () => JSON.parse(e.DADOS.d.fila || "[]");
  // rotas exigem chave e endereço de verdade
  for (const r of ["/painel", "/avisos/aparelho", "/avisos/teste"]) assert.equal((await req(e, r, undefined, "")).status, 401);
  for (const ruim of ["http://fcm.googleapis.com/x", "https://exemplo.com/x", "https://fcm.googleapis.com.exemplo.com/x", "https://fcm.googleapis.com:99/x", "x"]) assert.equal((await req(e, "/avisos/aparelho", { ...ap, endpoint: ruim })).status, 400, ruim);
  assert.equal((await req(e, "/avisos/aparelho", { ...ap, auth: "aa" })).status, 400);
  assert.equal((await req(e, "/avisos/teste", ap)).status, 400);
  let pn = (await req(e, "/painel")).j; const publica = pn.chavePush;
  assert.equal(pn.config.ativo, false); assert.equal(Buffer.from(publica, "base64url").length, 65);
  assert.equal((await req(e, "/painel")).j.chavePush, publica); assert.ok(!JSON.stringify(pn).includes("privada"));
  assert.equal((await req(e, "/avisos/aparelho", ap)).status, 200);
  assert.ok(!JSON.stringify((await req(e, "/painel")).j).includes("fcm.googleapis"));

  await req(e, "/config", { robos, avisos: { ativo: true, cada: 15, horarios: ["9h", "25:00", "09:03"] } });
  assert.deepEqual((await req(e, "/config", { notaMin: 4 })).j.config.avisos, { ativo: true, modo: "intervalo", cada: 15, horarios: ["09:00"], qtd: 2 });
  assert.equal((await req(e, "/config", { avisos: { horarios: [] } })).status, 400);

  // fila vazia: não avisa, tenta de novo no mesmo horário e grava o erro uma vez só
  assert.equal((await tick()).length, 0); const g = e.DADOS.c.grava; await tick(); assert.equal(e.DADOS.c.grava, g);
  assert.match((await req(e, "/painel")).j.erro, /nenhuma oferta/);

  // conteúdo cifrado e assinatura conferem
  e.DADOS.d.fila = JSON.stringify([of(1), of(2, { desconto: 60 })]); relogio = h(9, 5);
  let p = await tick(); assert.equal(p.length, 1);
  const msg = abrir(p[0].corpo); assert.deepEqual(msg.ids, ["shopee-2"]); assert.match(msg.titulo, /R\$ 50,00/);
  const [, jwt, k] = p[0].h.Authorization.match(/^vapid t=(.+), k=(.+)$/), [c1, c2, ass] = jwt.split("."), pub = Buffer.from(k, "base64url");
  const chaveP = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: u64(pub.subarray(1, 33)), y: u64(pub.subarray(33)) } });
  assert.ok(verify("sha256", Buffer.from(c1 + "." + c2), { key: chaveP, dsaEncoding: "ieee-p1363" }, Buffer.from(ass, "base64url")));
  assert.equal(JSON.parse(Buffer.from(c2, "base64url")).aud, "https://fcm.googleapis.com"); assert.equal(k, publica);
  assert.equal(fila().length, 2);
  // não repete no mesmo horário; no próximo vai outra
  relogio = h(9, 10); assert.equal((await tick()).length, 0);
  relogio = h(9, 15); assert.deepEqual(abrir((await tick())[0].corpo).ids, ["shopee-1"]);
  relogio = h(9, 30); assert.equal((await tick()).length, 0);

  // preço subiu ou acabou: sai da fila; caiu: avisa com o preço novo; loja fora do ar: segue
  relogio = h(10); precos = { 11: 80, 12: "acabou", 13: 39.9 };
  e.DADOS.d.fila = JSON.stringify([of(11, { desconto: 65 }), of(12, { desconto: 60 }), of(13)]);
  const m2 = abrir((await tick())[0].corpo); assert.deepEqual(m2.ids, ["shopee-13"]); assert.match(m2.titulo, /39,90/);
  assert.deepEqual(fila().map((o) => [o.id, o.preco]), [["shopee-13", 39.9]]);
  relogio = h(10, 15); precos = { 14: "erro" }; e.DADOS.d.fila = JSON.stringify([of(14)]);
  assert.equal((await tick()).length, 1); assert.equal(chamadas.length, 2);

  // falha do push não gasta a oferta
  relogio = h(10, 30); push = 500; precos = {}; e.DADOS.d.fila = JSON.stringify([of(15)]);
  await tick(); assert.ok(!fila()[0].avisada); push = 201; relogio = h(10, 35); assert.equal((await tick()).length, 0); relogio = h(10, 40); assert.equal((await tick()).length, 1);

  // horários fortes, com 3 ofertas de uma vez
  await req(e, "/config", { avisos: { modo: "horarios", horarios: ["12:00", "18:00"], qtd: 3 } });
  relogio = h(11); e.DADOS.d.fila = JSON.stringify([of(21), of(22, { palavra: "moda" }), of(23), of(24)]);
  assert.equal((await tick()).length, 0); relogio = h(12); p = await tick(); assert.equal(abrir(p[0].corpo).ids.length, 3);
  assert.ok(chamadas.length <= 6);

  // histórico: só o que foi enviado
  await req(e, "/fila/shopee-21/enviada", {}); await req(e, "/fila/shopee-22/descartar", {});
  pn = (await req(e, "/painel")).j; assert.deepEqual(pn.enviadas.map((x) => x.id), ["shopee-21"]); assert.equal(pn.enviadasHoje, 1); assert.equal(pn.avisadasHoje, 8); assert.equal(pn.proximo, h(18));

  // já agendado no WhatsApp: não avisa até lá, e o próximo aviso vem depois
  relogio = h(12, 30); await req(e, "/config", { avisos: { modo: "intervalo", cada: 15 } }); e.DADOS.d.fila = JSON.stringify([of(31), of(32)]);
  await req(e, "/fila/shopee-31/enviada", { programada: h(13) });
  assert.equal((await tick()).length, 0); relogio = h(13); assert.equal((await tick()).length, 0);
  relogio = h(12, 40); pn = (await req(e, "/painel")).j; assert.equal(pn.programadoAte, h(13)); assert.equal(pn.programadas, 1); assert.equal(pn.proximo, h(13, 15));
  relogio = h(13, 15); assert.equal((await tick()).length, 1); assert.equal((await req(e, "/painel")).j.programadoAte, null);

  // celular desinstalado sai da lista
  push = 410; assert.equal((await req(e, "/avisos/teste", ap)).status, 400);
  assert.equal((await req(e, "/painel")).j.aparelhos.length, 0);
  Date.now = real;
}

// 9. pior caso cabe no limite de 50 chamadas externas do plano gratuito
{
  const e = env({ ML_CLIENT_ID: "a", ML_CLIENT_SECRET: "b" }), agora = Date.now();
  const nichos = ["a", "b", "c", "d"], pares = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = Buffer.from(await crypto.subtle.exportKey("raw", pares.publicKey)).toString("base64url");
  await req(e, "/painel");
  for (const n of [1, 2, 3, 4]) await req(e, "/avisos/aparelho", { endpoint: "https://fcm.googleapis.com/fcm/send/" + "x".repeat(20) + n, p256dh: pub, auth: Buffer.alloc(16).toString("base64url") });
  assert.equal(JSON.parse(e.DADOS.d.aparelhos).length, 3);
  const hh = new Date(agora - 108e5).toISOString().slice(11, 16);
  e.DADOS.d.config = JSON.stringify({ palavras: nichos, porPalavra: 10, horaInicio: 0, horaFim: 24, robos: Object.fromEntries(["shopee", "amazon", "mercadolivre"].map((l) => [l, { ativo: true, intervalo: 10 }])), avisos: { ativo: true, modo: "horarios", horarios: [hh], qtd: 3 } });
  e.DADOS.d.fila = JSON.stringify([1, 2, 3].map((i) => ({ id: "shopee-" + i, loja: "shopee", nome: "Produto numero " + i, preco: 50, desconto: 40, palavra: "a", link: "https://s.shopee.com.br/x", linkProduto: "https://shopee.com.br/product/9/" + i, criada: agora })));
  const st = globalThis.setTimeout; globalThis.setTimeout = (f, t, ...a) => st(f, t > 100 && t < 7000 ? 0 : t, ...a);
  responder = (u, q) => u.includes("fcm") ? new Response(null, { status: push }) : u.includes("shopee") ? resp({ errors: [{ message: "system error 10000" }] })
    : /oauth|auth\/o2/.test(u) ? resp({ access_token: "t", expires_in: 3600 }) : u.includes("domain_discovery") ? resp([{ category_id: "MLB1" }])
    : u.includes("/products/search") ? resp({ results: Array.from({ length: 20 }, (_, i) => ({ id: "MLB" + i + u.length })) }) : u.includes("highlights") ? resp({ content: [] })
    : u.includes("/items") ? new Response("{}", { status: 403 }) : u.includes("/products/") ? resp({ name: "Item " + u.slice(-9), pictures: [] }) : resp({ searchResult: { items: [] } });
  let push = 500, maior = 0; const real = Date.now; let relogio = agora; Date.now = () => relogio;
  const rodada = async () => { chamadas = []; await cron(e); maior = Math.max(maior, chamadas.length); return chamadas.length; };
  assert.equal(await rodada(), 6); assert.ok(!e.DADOS.d.robos);              // só o aviso
  relogio += 5 * 6e4; await rodada(); assert.ok(e.DADOS.d.robos);            // só a busca, mesmo com o aviso falhando
  push = 201; relogio += 5 * 6e4; assert.equal(await rodada(), 6);
  relogio += 5 * 6e4; await rodada(); Date.now = real;
  console.log("pior caso simulado:", maior, "chamadas"); assert.ok(maior <= 50);
  globalThis.setTimeout = st;
}
console.log("OK: critérios 1 a 9");
