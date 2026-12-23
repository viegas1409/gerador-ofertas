// Painel: ofertas prontas e histórico do que foi compartilhado pela fila.
import { lerFila } from "./fila.js";

var MAX_ENVIADAS = 60;
export async function painel(env) {
  const [fila, enviadas] = await Promise.all([lerFila(env), env.DADOS.get("enviadas", "json")]);
  return { prontas: fila.filter((o) => o.link && o.preco).length, enviadas: (enviadas || []).slice(0, 20) };
}
export async function anotarEnviada(env, o) {
  const l = await env.DADOS.get("enviadas", "json") || [];
  const nova = { id: o.id, nome: o.nome, imagem: o.imagem, preco: o.preco, loja: o.loja, quando: Date.now() };
  await env.DADOS.put("enviadas", JSON.stringify([nova, ...l.filter((x) => x.id !== o.id)].slice(0, MAX_ENVIADAS)));
}
