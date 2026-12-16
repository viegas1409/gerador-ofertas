// Diagnóstico temporário: mostra o que a página do Mercado Livre devolve.
const ML = /(^|\.)(mercadolivre\.com\.br|mercadolivre\.com|meli\.la)$/i;
export async function diagnostico(link, ua) {
  const passos = [];
  let atual = link, r, h = "";
  for (let i = 0; i < 7; i++) {
    if (!ML.test(new URL(atual).hostname)) { passos.push("fora do ML"); break; }
    r = await fetch(atual, { redirect: "manual", headers: { "User-Agent": ua, "Accept-Language": "pt-BR,pt;q=0.9", "Accept": "text/html" } });
    passos.push(r.status + " " + atual);
    const loc = r.headers.get("Location");
    if (r.status < 300 || r.status >= 400 || !loc) { h = await r.text(); break; }
    atual = new URL(loc, atual).toString();
  }
  const trechos = {};
  for (const t of ["<title", "og:title", "og:image", "polycard", "poly-", "MLB", "price", "fraction", "featured", "location"]) {
    const p = h.indexOf(t);
    trechos[t] = { vezes: h.split(t).length - 1, trecho: p < 0 ? "" : h.slice(Math.max(0, p - 150), p + 900) };
  }
  return { passos, tamanho: h.length, trechos };
}
