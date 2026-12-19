// Robôs de ofertas (versão 3): um para cada loja.
// O cron acorda a cada 5 minutos. Cada robô roda quando chega a hora dele (intervalo escolhido no app),
// pega UM nicho por vez (reveza entre eles) e coloca as ofertas na fila de aprovação.
//
// KV "DADOS":
//   config         -> { ativo, palavras (nichos), robos: {loja: {ativo, intervalo}}, horas, filtros }
//   fila           -> [ oferta, ... ]  (mais novas primeiro, até MAX_FILA, somem depois de 24 h)
//   robos          -> { loja: { quando, novas, nicho, erro, volta } }
//   vistos:<loja>  -> { id: quando }   (não repete o mesmo produto por 15 dias)

import { BUSCAS, LOJAS, temCredencial } from "./robos.js";

const MAX_FILA = 80;
const VALIDADE = 24 * 3600e3;        // preço velho não serve: a oferta some da fila depois de 24 h
const REPETE = 15 * 24 * 3600e3;
export const INTERVALOS = [10, 15, 20, 30, 60, 120];

const CONFIG_PADRAO = {
  ativo: true,
  palavras: ["casa", "beleza", "moda", "tecnologia"],
  robos: Object.fromEntries(LOJAS.map(l => [l, { ativo: true, intervalo: 15 }])),
  horaInicio: 8, horaFim: 22,  // horário de Brasília
  descontoMin: 30,             // % mínimo de desconto
  notaMin: 4.5,                // avaliação mínima (Shopee e Amazon)
  porPalavra: 3,               // ofertas novas por busca
};

export async function lerConfig(env) {
  const c = (await env.DADOS.get("config", "json")) || {};
  const robos = {};
  for (const l of LOJAS) robos[l] = { ...CONFIG_PADRAO.robos[l], ...(c.robos?.[l] || {}) };
  return { ...CONFIG_PADRAO, ...c, robos };
}

export async function salvarConfig(env, nova) {
  const c = await lerConfig(env);
  const robos = {};
  for (const l of LOJAS) {
    const n = nova.robos?.[l] || {};
    robos[l] = { ativo: n.ativo !== undefined ? !!n.ativo : c.robos[l].ativo,
                 intervalo: INTERVALOS.includes(Number(n.intervalo)) ? Number(n.intervalo) : c.robos[l].intervalo };
  }
  const nichos = Array.isArray(nova.palavras)
    ? [...new Set(nova.palavras.map(p => String(p).trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 15) : c.palavras;
  const limpo = {
    ativo: nova.ativo !== undefined ? !!nova.ativo : c.ativo,
    palavras: nichos, robos,
    horaInicio: clamp(nova.horaInicio ?? c.horaInicio, 0, 23),
    horaFim: clamp(nova.horaFim ?? c.horaFim, 1, 24),
    descontoMin: clamp(nova.descontoMin ?? c.descontoMin, 0, 95),
    notaMin: clamp(nova.notaMin ?? c.notaMin, 0, 5),
    porPalavra: clamp(nova.porPalavra ?? c.porPalavra, 1, 10),
  };
  if (limpo.horaFim <= limpo.horaInicio) throw new Error("O horário final precisa ser maior que o inicial");
  await env.DADOS.put("config", JSON.stringify(limpo));
  return limpo;
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v) || 0));

export async function lerFila(env) {
  const fila = (await env.DADOS.get("fila", "json")) || [];
  return fila.filter(o => Date.now() - o.criada < VALIDADE);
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

export async function lerRobos(env) {
  const estado = (await env.DADOS.get("robos", "json")) || {};
  return Object.fromEntries(LOJAS.map(l => [l, { ...(estado[l] || {}), ligada: temCredencial(env, l) }]));
}

// Roda os robôs. No cron, só os que chegaram na hora; com agora=true (botão do app), todos os ligados.
export async function atualizarFila(env, { agora = false, quando = Date.now() } = {}) {
  const cfg = await lerConfig(env);
  if (!agora) {
    if (!cfg.ativo) return { novas: 0, aviso: "Robôs pausados" };
    const hora = new Date(quando - 3 * 3600e3).getUTCHours();
    if (hora < cfg.horaInicio || hora >= cfg.horaFim) return { novas: 0, aviso: "Fora do horário" };
  }
  if (!cfg.palavras.length) return { novas: 0, aviso: "Escolha pelo menos um nicho" };

  const estado = (await env.DADOS.get("robos", "json")) || {};
  const vez = LOJAS.filter(l => cfg.robos[l].ativo && temCredencial(env, l) &&
    (agora || !estado[l]?.quando || quando - estado[l].quando >= (cfg.robos[l].intervalo - 1) * 60e3));
  if (!vez.length) return { novas: 0, aviso: agora ? "Nenhum robô ligado tem a conta conectada" : "Nenhum robô na hora" };

  const rodadas = await Promise.all(vez.map(l => rodar(env, l, cfg, estado[l] || {}, quando)));
  const novas = rodadas.flatMap(r => r.novas);
  if (novas.length) {
    // lê a fila de novo só agora, para não desfazer o que foi aprovado durante a busca
    const fila = await lerFila(env), ids = new Set(novas.map(o => o.id));
    await env.DADOS.put("fila", JSON.stringify([...novas, ...fila.filter(o => !ids.has(o.id))].slice(0, MAX_FILA)));
  }
  for (const r of rodadas) estado[r.loja] = r.estado;
  await env.DADOS.put("robos", JSON.stringify(estado));
  return { novas: novas.length, erros: rodadas.filter(r => r.estado.erro).map(r => `${r.loja}: ${r.estado.erro}`) };
}

async function rodar(env, loja, cfg, antes, quando) {
  const volta = antes.volta || 0, n = cfg.palavras.length;
  const nicho = cfg.palavras[volta % n];
  const pagina = 1 + Math.floor(volta / n) % 5;  // depois de passar por todos os nichos, vai para a página seguinte
  const estado = { quando, nicho, novas: 0, erro: "", volta: volta + 1 };
  const novas = [];
  try {
    const vistos = (await env.DADOS.get("vistos:" + loja, "json")) || {};
    for (const id in vistos) if (quando - vistos[id] > REPETE) delete vistos[id];
    const achadas = await BUSCAS[loja](env, { nicho, pagina, cfg, jaVisto: id => !!vistos[id] });
    let repetidas = 0, semDesconto = 0, notaBaixa = 0;
    for (const o of achadas) {
      if (novas.length >= cfg.porPalavra) break;
      if (!o.nome || (!o.preco && !o.semPreco)) continue;
      if (vistos[o.id]) { repetidas++; continue; }
      if (!o.semPreco && o.desconto < cfg.descontoMin) { semDesconto++; continue; }
      if (o.nota && o.nota < cfg.notaMin) { notaBaixa++; continue; }
      novas.push({ ...o, loja, palavra: nicho, criada: quando });
      vistos[o.id] = quando;
    }
    // veio vazia: diz o motivo em vez de só "0 novas"
    if (!novas.length) {
      const m = [semDesconto && `${semDesconto} com menos de ${cfg.descontoMin}% de desconto`, repetidas && `${repetidas} já mostrados`,
                 notaBaixa && `${notaBaixa} com nota baixa`].filter(Boolean).join(", ");
      estado.erro = m ? `nada novo em ${nicho}: ${m}` : `nada novo em ${nicho}`;
    }
    if (novas.length) await env.DADOS.put("vistos:" + loja, JSON.stringify(vistos));
    estado.novas = novas.length;
  } catch (e) { estado.erro = String(e.message || e).slice(0, 200); }
  return { loja, novas, estado };
}
