// Avisos no celular (Web Push): na hora marcada, o robô escolhe a oferta da Shopee,
// confere o preço e avisa. Quem envia no WhatsApp é a pessoa, com um toque no aviso.
import { lerConfig, lerFila, lerRobos } from "./fila.js";
import { pontuar } from "./robos.js";

var MAX_APARELHOS = 3, MAX_ENVIADAS = 60;
// só os serviços de push dos navegadores: o servidor nunca chama outro endereço
var HOSTS_PUSH = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[\w-]+\.push\.apple\.com|[\w-]+\.notify\.windows\.com)$/i;
var MIN = 6e4, DIA = 864e5, BRASILIA = 3 * 36e5;

var b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
var de64 = (t) => Uint8Array.from(atob(String(t).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
var bytes = (t) => new TextEncoder().encode(t);
var junta = (...l) => {
  const r = new Uint8Array(l.reduce((n, a) => n + a.length, 0));
  let i = 0;
  for (const a of l) r.set(a, i), i += a.length;
  return r;
};
async function hkdf(sal, chave, info, n) {
  const k = await crypto.subtle.importKey("raw", chave, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: sal, info }, k, n * 8));
}
// par de chaves dos avisos: criado uma vez e guardado no KV
async function chaves(env, criar = false) {
  const g = await env.DADOS.get("push", "json");
  if (g || !criar) return g;
  const par = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const nova = { publica: b64(await crypto.subtle.exportKey("raw", par.publicKey)), privada: await crypto.subtle.exportKey("jwk", par.privateKey) };
  await env.DADOS.put("push", JSON.stringify(nova));
  return nova;
}
// cifra o conteúdo para um aparelho (RFC 8291)
export async function cifrar(texto, ap) {
  const cliente = de64(ap.p256dh), sal = crypto.getRandomValues(new Uint8Array(16));
  const par = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const minha = new Uint8Array(await crypto.subtle.exportKey("raw", par.publicKey));
  const dele = await crypto.subtle.importKey("raw", cliente, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const comum = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: dele }, par.privateKey, 256));
  const base = await hkdf(de64(ap.auth), comum, junta(bytes("WebPush: info\0"), cliente, minha), 32);
  const k = await crypto.subtle.importKey("raw", await hkdf(sal, base, bytes("Content-Encoding: aes128gcm\0"), 16), "AES-GCM", false, ["encrypt"]);
  const nonce = await hkdf(sal, base, bytes("Content-Encoding: nonce\0"), 12);
  const corpo = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, junta(bytes(texto), new Uint8Array([2]))));
  return junta(sal, new Uint8Array([0, 0, 16, 0, minha.length]), minha, corpo);
}
async function cabecalhoVapid(endpoint, ch) {
  const parte = (o) => b64(bytes(JSON.stringify(o)));
  const jwt = parte({ typ: "JWT", alg: "ES256" }) + "." + parte({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1e3) + 12 * 3600, sub: "https://geradordeofertas.pages.dev" });
  const k = await crypto.subtle.importKey("jwk", ch.privada, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const ass = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, bytes(jwt));
  return `vapid t=${jwt}.${b64(ass)}, k=${ch.publica}`;
}
// manda para todos os aparelhos; quem desinstalou sai da lista
async function mandar(env, aparelhos, msg, ttl) {
  const ch = await chaves(env);
  if (!ch) return { ok: 0, erro: "ative os avisos de novo" };
  const mortos = [];
  let ok = 0, erro = "";
  await Promise.all(aparelhos.map(async (ap) => {
    try {
      const r = await fetch(ap.endpoint, {
        method: "POST",
        headers: { "Authorization": await cabecalhoVapid(ap.endpoint, ch), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", "TTL": String(ttl), "Urgency": "high" },
        body: await cifrar(JSON.stringify(msg), ap),
        signal: AbortSignal.timeout(8e3)
      });
      if (r.ok) ok++;
      else if (r.status === 404 || r.status === 410) mortos.push(ap.endpoint);
      else erro = "o serviço de avisos respondeu erro " + r.status;
    } catch {
      erro = "o serviço de avisos não respondeu";
    }
  }));
  if (mortos.length) {
    const atual = await env.DADOS.get("aparelhos", "json") || [];
    await env.DADOS.put("aparelhos", JSON.stringify(atual.filter((a) => !mortos.includes(a.endpoint))));
    if (!ok && !erro) erro = "o celular desativou os avisos";
  }
  return { ok, erro };
}

/* ---------- horário ---------- */
var hhmm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
var emMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
// horários do dia, em minutos desde a meia-noite de Brasília
export function horariosDoDia(cfg) {
  const a = cfg.avisos;
  if (a.modo === "horarios") return a.horarios.map(emMin).sort((x, y) => x - y);
  const l = [];
  for (let m = cfg.horaInicio * 60; m < cfg.horaFim * 60; m += a.cada) l.push(m);
  return l;
}
// horário que está valendo agora ("dia hh:mm") ou ""; tenta por até 30 min
export function vezDe(cfg, quando) {
  const local = quando - BRASILIA, dia = Math.floor(local / DIA), min = Math.floor((local - dia * DIA) / MIN);
  const limite = cfg.avisos.modo === "horarios" ? 30 : cfg.avisos.cada;
  const m = horariosDoDia(cfg).filter((x) => x <= min).pop();
  return m === void 0 || min - m >= limite ? "" : `${dia} ${hhmm(m)}`;
}
export function proximo(cfg, quando) {
  if (!cfg.avisos.ativo) return null;
  const local = quando - BRASILIA, dia = Math.floor(local / DIA), l = horariosDoDia(cfg);
  if (!l.length) return null;
  const min = (local - dia * DIA) / MIN, m = l.find((x) => x > min);
  return (m === void 0 ? (dia + 1) * DIA + l[0] * MIN : dia * DIA + m * MIN) + BRASILIA;
}

// até quando já há mensagens agendadas no WhatsApp
var programadoAte = (enviadas) => Math.max(0, ...(enviadas || []).map((x) => x.programada || 0));

/* ---------- a vez de avisar ---------- */
// as melhores primeiro, alternando o nicho; só Shopee, com link e preço
export function escolher(fila, ultimoNicho) {
  const resta = fila.filter((o) => o.loja === "shopee" && o.link && o.preco && !o.avisada).sort((a, b) => pontuar(b) - pontuar(a));
  const l = [];
  let nicho = ultimoNicho;
  while (resta.length) {
    const i = Math.max(0, resta.findIndex((o) => o.palavra !== nicho));
    const [o] = resta.splice(i, 1);
    l.push(o);
    nicho = o.palavra;
  }
  return l;
}
var brl = (v) => "R$ " + v.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
export async function avisarNaHora(env, precoAtual, quando = Date.now()) {
  const cfg = await lerConfig(env);
  if (!cfg.avisos.ativo) return { aviso: "Avisos desligados" };
  const vez = vezDe(cfg, quando);
  if (!vez) return { aviso: "Fora do horário" };
  const antes = await env.DADOS.get("avisos", "json") || {};
  if (antes.vez === vez) return { aviso: "Já avisou" };
  // este horário já foi agendado no WhatsApp: não avisa de novo
  if (programadoAte(await env.DADOS.get("enviadas", "json")) > quando - 5 * MIN) return { aviso: "Já programado" };
  // tentou há pouco e não deu: deixa esta rodada para a busca
  if (quando - (antes.falhou || 0) < 9 * MIN) return { aviso: "Tenta de novo em 5 minutos" };
  const aparelhos = await env.DADOS.get("aparelhos", "json") || [];
  const falhar = async (erro, usouRede = false) => {
    if (usouRede || antes.erro !== erro) await env.DADOS.put("avisos", JSON.stringify({ ...antes, erro, falhou: usouRede ? quando : antes.falhou }));
    return { aviso: erro, usouRede };
  };
  if (!aparelhos.length) return falhar("nenhum celular com os avisos ativados");
  const qtd = cfg.avisos.modo === "horarios" ? cfg.avisos.qtd : 1;
  const candidatas = escolher(await lerFila(env), antes.nicho).slice(0, 3);
  // no máximo 3 consultas à loja, uma tentativa cada, para caber no limite do plano gratuito
  const conferidas = await Promise.all(candidatas.map(async (o) => ({ o, c: await precoAtual(env, o).catch(() => null) })));
  const saem = new Set(), novos = new Map(), boas = [];
  for (const { o, c } of conferidas) {
    // subiu ou acabou: sai da fila antes de ser enviada
    if (c && (c.acabou || c.preco > o.preco + 0.009 || c.preco && c.desconto < cfg.descontoMin)) { saem.add(o.id); continue; }
    if (c?.preco && c.preco < o.preco) novos.set(o.id, { preco: c.preco, precoOriginal: c.precoOriginal, desconto: c.desconto });
    if (boas.length < qtd) boas.push({ ...o, ...novos.get(o.id) });
  }
  let r = { ok: 0, erro: candidatas.length ? "as ofertas mudaram de preço, procurando outras" : "nenhuma oferta nova da Shopee na fila" };
  if (boas.length) {
    const p = boas[0], varias = boas.length > 1;
    r = await mandar(env, aparelhos, {
      titulo: varias ? `${boas.length} ofertas prontas para enviar` : `${p.desconto ? Math.round(p.desconto) + "% off: " : ""}${brl(p.preco)}`,
      corpo: varias ? boas.map((o) => `${brl(o.preco)} ${o.nome.slice(0, 40)}`).join("\n") : p.nome.slice(0, 110),
      imagem: p.imagem, ids: boas.map((o) => o.id)
    }, cfg.avisos.modo === "horarios" ? 3600 : cfg.avisos.cada * 60);
  }
  const foi = new Set(r.ok ? boas.map((o) => o.id) : []);
  if (saem.size || novos.size || foi.size) {
    // relê: a pessoa pode ter enviado algo enquanto conferia
    const fila = (await lerFila(env)).filter((o) => !saem.has(o.id)).map((o) => ({ ...o, ...novos.get(o.id), ...foi.has(o.id) ? { avisada: quando } : {} }));
    await env.DADOS.put("fila", JSON.stringify(fila));
  }
  if (!r.ok) return falhar(r.erro, candidatas.length > 0);
  const dia = vez.split(" ")[0];
  await env.DADOS.put("avisos", JSON.stringify({ vez, quando, nicho: boas.at(-1).palavra, erro: "", dia, hoje: (antes.dia === dia ? antes.hoje || 0 : 0) + boas.length }));
  return { avisadas: boas.length, usouRede: true };
}

/* ---------- rotas ---------- */
export async function painel(env, quando = Date.now()) {
  const [cfg, estado, aparelhos, enviadas, ch, fila, robos] = await Promise.all([
    lerConfig(env), env.DADOS.get("avisos", "json"), env.DADOS.get("aparelhos", "json"), env.DADOS.get("enviadas", "json"), chaves(env, true), lerFila(env), lerRobos(env)
  ]);
  const dia = (q) => Math.floor((q - BRASILIA) / DIA), hoje = dia(quando), l = enviadas || [], ate = programadoAte(l);
  return {
    config: cfg.avisos, janela: [cfg.horaInicio, cfg.horaFim], porDia: horariosDoDia(cfg).length,
    programadoAte: ate > quando ? ate : null, programadas: l.filter((x) => x.programada > quando).length,
    proximo: proximo(cfg, Math.max(quando, ate)), ultimo: estado?.quando || null, erro: cfg.avisos.ativo ? estado?.erro || "" : "",
    avisadasHoje: estado?.dia === String(hoje) ? estado.hoje : 0,
    enviadasHoje: l.filter((x) => dia(x.quando) === hoje).length,
    enviadas: l.slice(0, 20), chavePush: ch.publica,
    aparelhos: (aparelhos || []).map((a) => ({ nome: a.nome, desde: a.desde, fim: a.endpoint.slice(-16) })),
    prontas: escolher(fila, estado?.nicho).length,
    seguintes: escolher(fila, estado?.nicho).slice(0, 3).map((o) => ({ id: o.id, nome: o.nome, imagem: o.imagem, preco: o.preco, desconto: o.desconto })),
    robos: { ativo: cfg.ativo, shopee: robos.shopee, ligado: cfg.robos.shopee.ativo }
  };
}
export async function registrar(env, corpo) {
  let u;
  try {
    u = new URL(corpo.endpoint);
  } catch {
    throw new Error("Aparelho inválido");
  }
  if (u.protocol !== "https:" || u.port || !HOSTS_PUSH.test(u.hostname) || corpo.endpoint.length > 1200) throw new Error("Aparelho inválido");
  if (de64(corpo.p256dh || "").length !== 65 || de64(corpo.auth || "").length !== 16) throw new Error("Aparelho inválido");
  const l = await env.DADOS.get("aparelhos", "json") || [];
  const novo = { endpoint: corpo.endpoint, p256dh: corpo.p256dh, auth: corpo.auth, nome: String(corpo.nome || "Celular").slice(0, 30), desde: Date.now() };
  await env.DADOS.put("aparelhos", JSON.stringify([novo, ...l.filter((a) => a.endpoint !== novo.endpoint)].slice(0, MAX_APARELHOS)));
  return { ok: true };
}
export async function sair(env, corpo) {
  const l = await env.DADOS.get("aparelhos", "json") || [], fica = l.filter((a) => a.endpoint !== corpo.endpoint);
  if (fica.length !== l.length) await env.DADOS.put("aparelhos", JSON.stringify(fica));
  return { ok: true };
}
export async function testar(env, corpo) {
  const l = (await env.DADOS.get("aparelhos", "json") || []).filter((a) => a.endpoint === corpo.endpoint);
  if (!l.length) throw new Error("Este celular ainda não está ativado");
  const r = await mandar(env, l, { titulo: "Avisos funcionando!", corpo: "É assim que a oferta vai chegar. Toque para abrir o app.", ids: [] }, 60);
  if (!r.ok) throw new Error("Não chegou: " + r.erro);
  return { ok: true };
}
// histórico das ofertas compartilhadas pela fila
export async function anotarEnviada(env, o, programada) {
  if (!o) return;
  const l = await env.DADOS.get("enviadas", "json") || [];
  await env.DADOS.put("enviadas", JSON.stringify([{ id: o.id, nome: o.nome, imagem: o.imagem, preco: o.preco, loja: o.loja, quando: Date.now(), ...programada > Date.now() && programada < Date.now() + 14 * DIA ? { programada: Number(programada) } : {} }, ...l.filter((x) => x.id !== o.id)].slice(0, MAX_ENVIADAS)));
}
