import { LOJAS, temCredencial, pontuar, BUSCAS } from "./robos.js";

export var MAX_FILA = 80;
var VALIDADE = 24 * 36e5;
var REPETE = 15 * 24 * 36e5;
var INTERVALOS = [10, 15, 20, 30, 60, 120];
var CONFIG_PADRAO = {
  ativo: true,
  palavras: ["casa", "beleza", "moda", "tecnologia"],
  robos: Object.fromEntries(LOJAS.map((l) => [l, { ativo: true, intervalo: 15 }])),
  horaInicio: 8,
  horaFim: 22,
  // horário de Brasília
  descontoMin: 30,
  // % mínimo de desconto
  notaMin: 4.5,
  // avaliação mínima (Shopee e Amazon)
  porPalavra: 3,
  // ofertas novas por busca
  avisos: { ativo: false, modo: "intervalo", cada: 15, horarios: ["09:00", "12:00", "15:00", "18:00", "20:30"], qtd: 2 }
  // avisos no celular (avisos.js)
};
var CADA = [10, 15, 20, 30, 60, 120];
function limparAvisos(n, a) {
  // de 5 em 5 minutos, porque é quando o servidor acorda
  const horarios = Array.isArray(n.horarios) ? [...new Set(n.horarios.map(String).filter((h) => /^([01]\d|2[0-3]):[0-5]\d$/.test(h)).map((h) => h.slice(0, 3) + String(Math.floor(Number(h.slice(3)) / 5) * 5).padStart(2, "0")))].sort().slice(0, 12) : a.horarios;
  if (!horarios.length) throw new Error("Deixe pelo menos um horário");
  return {
    ativo: n.ativo !== void 0 ? !!n.ativo : a.ativo,
    modo: ["intervalo", "horarios"].includes(n.modo) ? n.modo : a.modo,
    cada: CADA.includes(Number(n.cada)) ? Number(n.cada) : a.cada,
    horarios,
    qtd: clamp(Math.round(n.qtd ?? a.qtd), 1, 3)
  };
}
export async function lerConfig(env) {
  const c = await env.DADOS.get("config", "json") || {};
  const robos = {};
  for (const l of LOJAS) robos[l] = { ...CONFIG_PADRAO.robos[l], ...c.robos?.[l] || {} };
  const descontoMin = Math.max(2, Number(c.descontoMin ?? CONFIG_PADRAO.descontoMin) || 0);
  return { ...CONFIG_PADRAO, ...c, descontoMin, robos, avisos: { ...CONFIG_PADRAO.avisos, ...c.avisos || {} } };
}
export async function salvarConfig(env, nova) {
  const c = await lerConfig(env);
  const robos = {};
  for (const l of LOJAS) {
    const n = nova.robos?.[l] || {};
    robos[l] = {
      ativo: n.ativo !== void 0 ? !!n.ativo : c.robos[l].ativo,
      intervalo: INTERVALOS.includes(Number(n.intervalo)) ? Number(n.intervalo) : c.robos[l].intervalo
    };
  }
  const nichos = Array.isArray(nova.palavras) ? [...new Set(nova.palavras.map((p) => String(p).trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 15) : c.palavras;
  const limpo = {
    ativo: nova.ativo !== void 0 ? !!nova.ativo : c.ativo,
    palavras: nichos,
    robos,
    horaInicio: clamp(nova.horaInicio ?? c.horaInicio, 0, 23),
    horaFim: clamp(nova.horaFim ?? c.horaFim, 1, 24),
    descontoMin: clamp(nova.descontoMin ?? c.descontoMin, 2, 95),
    notaMin: clamp(nova.notaMin ?? c.notaMin, 0, 5),
    porPalavra: clamp(nova.porPalavra ?? c.porPalavra, 1, 10),
    avisos: limparAvisos(nova.avisos || {}, c.avisos)
  };
  if (limpo.horaFim <= limpo.horaInicio) throw new Error("O horário final precisa ser maior que o inicial");
  await env.DADOS.put("config", JSON.stringify(limpo));
  return limpo;
}
var clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v) || 0));
export async function lerFila(env) {
  const fila = await env.DADOS.get("fila", "json") || [];
  return fila.filter((o) => Date.now() - o.criada < VALIDADE);
}
export async function marcar(env, ids) {
  const fila = await lerFila(env), fora = new Set(ids);
  const nova = fila.filter((o) => !fora.has(o.id));
  // nada saiu: não gasta gravação
  if (nova.length !== fila.length) await env.DADOS.put("fila", JSON.stringify(nova));
  return { removidas: fila.length - nova.length, restantes: nova.length };
}
export async function limparFila(env) {
  await env.DADOS.put("fila", "[]");
}
export async function lerRobos(env) {
  const estado = await env.DADOS.get("robos", "json") || {};
  return Object.fromEntries(LOJAS.map((l) => [l, { ...estado[l] || {}, ligada: temCredencial(env, l) }]));
}
export async function atualizarFila(env, { agora = false, quando = Date.now() } = {}) {
  const cfg = await lerConfig(env);
  if (!agora) {
    if (!cfg.ativo) return { novas: 0, aviso: "Robôs pausados" };
    const hora = new Date(quando - 3 * 36e5).getUTCHours();
    if (hora < cfg.horaInicio || hora >= cfg.horaFim) return { novas: 0, aviso: "Fora do horário" };
  }
  if (!cfg.palavras.length) return { novas: 0, aviso: "Escolha pelo menos um nicho" };
  const estado = await env.DADOS.get("robos", "json") || {};
  const vez = LOJAS.filter((l) => cfg.robos[l].ativo && temCredencial(env, l) && (agora || !estado[l]?.quando || quando - estado[l].quando >= (cfg.robos[l].intervalo - 1) * 6e4));
  if (!vez.length) return { novas: 0, aviso: agora ? "Nenhum robô ligado tem a conta conectada" : "Nenhum robô na hora" };
  const antesFila = await lerFila(env);
  const palavras = new Map(antesFila.map((o) => [o.id, palavrasDe(o.nome)]));
  const conhecidas = [...palavras.values()];
  const rodadas = await Promise.all(vez.map((l) => rodar(env, l, cfg, estado[l] || {}, quando, { agora, conhecidas })));
  let total = 0;
  if (rodadas.some((r) => r.novas.length)) {
    // relê a fila e grava em seguida, sem esperar rede no meio
    const fila = await lerFila(env), ids = new Set(rodadas.flatMap((r) => r.novas.map((o) => o.id)));
    const ficam = fila.filter((o) => !ids.has(o.id));
    const sets = ficam.map((o) => palavras.get(o.id) || palavrasDe(o.nome)), entram = [];
    for (const r of rodadas) {
      const antes = entram.length;
      for (const o of r.novas) {
        const p = palavrasDe(o.nome);
        if (sets.some((s) => parecido(p, s))) {
          delete r.vistos[o.id]; // não entrou: pode voltar depois
          continue;
        }
        sets.push(p);
        entram.push(o);
      }
      r.estado.novas = entram.length - antes;
      if (r.novas.length && !r.estado.novas) r.estado.erro = `nada novo em ${r.estado.nicho}: ${r.novas.length} parecidos`;
    }
    total = entram.length;
    if (total) await env.DADOS.put("fila", JSON.stringify([...entram, ...ficam].slice(0, MAX_FILA)));
    for (const r of rodadas) if (r.estado.novas) await env.DADOS.put("vistos:" + r.loja, JSON.stringify(r.vistos));
  }
  if (!agora) for (const r of rodadas) await avisar(env, r.loja, r.estado, quando);
  // relê e troca só as lojas desta rodada
  const atual = await env.DADOS.get("robos", "json") || {};
  for (const r of rodadas) atual[r.loja] = r.estado;
  await env.DADOS.put("robos", JSON.stringify(atual));
  return { novas: total, erros: rodadas.filter((r) => r.estado.erro).map((r) => `${r.loja}: ${r.estado.erro}`) };
}
// aviso no Telegram quando uma loja falha várias vezes seguidas
async function avisar(env, loja, estado, quando) {
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT) return;
  if (!(estado.falhas >= 3) || quando - (estado.avisadoEm || 0) < 6 * 36e5) return;
  try {
    const erro = String(estado.erro).replace(/https?:\/\/\S+/g, "");
    const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_TOKEN + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT, text: `Gerador de Ofertas: o robô da loja ${loja} falhou ${estado.falhas} vezes seguidas. Erro: ${erro}` }),
      signal: AbortSignal.timeout(5e3)
    });
    if (r.ok) estado.avisadoEm = quando;
  } catch {
  }
}
var IGNORADAS = new Set("de da do para com e em kit original promocao oferta".split(" "));
function palavrasDe(nome) {
  const t = String(nome || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return new Set(t.split(/[^a-z0-9]+/).filter((p) => p.length > 1 && !IGNORADAS.has(p)));
}
// o mesmo produto anunciado com nomes um pouco diferentes
export function parecido(a, b) {
  if (typeof a === "string") a = palavrasDe(a);
  if (typeof b === "string") b = palavrasDe(b);
  let comum = 0;
  for (const p of a) if (b.has(p)) comum++;
  const menor = Math.min(a.size, b.size);
  if (menor < 3) return a.size > 0 && a.size === b.size && comum === a.size;
  return comum / (a.size + b.size - comum) >= 0.6 || menor >= 4 && comum / menor >= 0.8;
}
async function rodar(env, loja, cfg, antes, quando, { agora, conhecidas }) {
  const volta = antes.volta || 0, n = cfg.palavras.length;
  const qtd = Math.min(n, cfg.porPalavra, loja === "mercadolivre" ? 3 : 4), cota = Math.ceil(cfg.porPalavra / qtd), usados = {}; const buscas = Array.from({ length: qtd }, (_, i) => ({ nicho: cfg.palavras[(volta + i) % n], pagina: 1 + Math.floor((volta + i) / n) % 5 })); const nicho = buscas.map((b) => b.nicho).join(", ");
  // cada rodada mistura varios nichos
  const estado = { quando, nicho, novas: 0, erro: "", volta: volta + qtd, falhas: antes.falhas || 0, avisadoEm: antes.avisadoEm || 0 };
  const novas = [], sets = [...conhecidas];
  let parecidos = 0, vistos = {};
  try {
    vistos = await env.DADOS.get("vistos:" + loja, "json") || {};
    for (const id in vistos) if (quando - vistos[id] > REPETE) delete vistos[id];
    const buscar = (b) => BUSCAS[loja](env, { ...b, cfg, jaVisto: (id) => !!vistos[id] });
    let falha = null, repetidas = 0, semDesconto = 0, notaBaixa = 0; const achadas = []; const listas = await Promise.all(buscas.map((b) => buscar(b).then((l) => l.map((o) => ({ ...o, palavra: b.nicho })), (e) => { if (!falha || falha.vazio) falha = e; return []; }))); if (falha && listas.every((l) => !l.length)) throw falha; for (const l of listas) l.sort((a, b) => pontuar(b) - pontuar(a)); for (let i = 0; i < 40; i++) for (const l of listas) if (l[i]) achadas.push(l[i]);
    for (const o of achadas) {
      if (novas.length >= cfg.porPalavra) break;
      if (!o.nome || !o.preco && !o.semPreco || usados[o.palavra] >= cota) continue;
      if (vistos[o.id]) {
        repetidas++;
        continue;
      }
      if (!o.semPreco && o.desconto < Math.max(2, cfg.descontoMin)) {
        semDesconto++;
        continue;
      }
      if (o.nota && o.nota < cfg.notaMin) {
        notaBaixa++;
        continue;
      }
      // por último, para gastar menos processador
      const p = palavrasDe(o.nome);
      if (sets.some((s) => parecido(p, s))) {
        parecidos++;
        continue;
      }
      sets.push(p);
      novas.push({ ...o, loja, criada: quando }); usados[o.palavra] = (usados[o.palavra] || 0) + 1;
      vistos[o.id] = quando;
    }
    if (!novas.length) {
      const m = [
        semDesconto && `${semDesconto} com menos de ${cfg.descontoMin}% de desconto`,
        repetidas && `${repetidas} já mostrados`,
        notaBaixa && `${notaBaixa} com nota baixa`,
        parecidos && `${parecidos} parecidos`
      ].filter(Boolean).join(", ");
      estado.erro = m ? `nada novo em ${nicho}: ${m}` : `nada novo em ${nicho}`;
    }
    estado.novas = novas.length;
    estado.falhas = 0;
  } catch (e) {
    if (e.vazio) estado.falhas = 0;
    else if (!agora) estado.falhas++;
    estado.erro = String(e.message || e).slice(0, 200);
  }
  return { loja, novas, estado, vistos };
}
