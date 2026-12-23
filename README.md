# Gerador de Ofertas

App para quem divulga promoções como afiliado. Os robôs procuram as ofertas, e a pessoa só confere e toca em enviar.

![Fila de ofertas, robôs e resultados, com dados de demonstração](docs/telas.png)

<sub>Telas com dados de demonstração.</sub>

## O que ele faz

- **Busca sozinho** na Shopee e no Mercado Livre, no intervalo e nos nichos escolhidos
- **Escolhe as melhores ofertas** por desconto, vendas, nota e comissão, sem repetir produtos parecidos
- **Mistura os nichos** em cada busca, para a lista não ficar com um assunto só
- **Monta a arte e o texto** para grupo, feed e Story
- **Confere o preço** da Shopee na hora do envio e avisa se mudou ou acabou
- **Mostra os resultados**: envios do dia e comissões por canal

## Como funciona

```mermaid
flowchart LR
  A[Cron a cada 5 min] --> B[Worker]
  B --> C[APIs da Shopee e do Mercado Livre]
  B --> D[(Fila no KV)]
  D --> E[App no celular]
  E --> F[WhatsApp e Instagram]
```

| Parte | Tecnologia |
|---|---|
| App | PWA em HTML, CSS e JavaScript puro, com Canvas para as artes |
| Servidor | Cloudflare Workers, KV e Cron Triggers |
| Integrações | API de afiliados da Shopee (GraphQL) e API do Mercado Livre |

## Rodar os testes

```bash
node servidor/test/teste.mjs
```

As instruções de publicação e a lista de credenciais estão em [`servidor/LEIA-ME.md`](servidor/LEIA-ME.md). Nenhuma chave fica no repositório.

---

Feito por [Gabriel Viegas](https://github.com/viegas1409)
