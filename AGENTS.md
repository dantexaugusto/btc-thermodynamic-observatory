# AGENTS.md — Guia de Arquitetura e Regras para Agentes de Codificação

Este documento define as invariantes técnicas, físicas, visuais e operacionais do **Observatório Termodinâmico e Painel de Telemetria do Bitcoin**. Leia e siga estritamente estas diretrizes antes de editar qualquer arquivo.

---

## 1. Visão Geral e Identidade do Projeto

Aplicação web de telemetria científica em tempo real que correlaciona a **física da energia, potência elétrica, dissipação térmica, entropia e o Limite de Landauer** da mineração *Proof-of-Work* (PoW) com o valor intrínseco do Bitcoin, a segurança cibernética e a assimetria frente à deflação computacional da Inteligência Artificial.

- **Estética Obrigatória**: Instrumentação científica e metrologia de bancada (fundo claro estilo papel técnico `#f3f1ea` / `#fcfbf7` / `#ffffff`, tinta escura de alto contraste `#121316`, bordas nítidas `1px solid`, zero sombras difusas).
- **Proibições Visuais**: Nunca introduza clichês de "cripto/cassino" (zero gradientes neon, zero modo escuro cyberpunk, zero foguetes/luas, zero gráficos poluídos).
- **Tipografia Numérica**: Todo contador, leitura dinâmica, tabela, eixo e controle interativo **deve** manter `font-variant-numeric: tabular-nums lining-nums` para impedir tremor de layout durante atualizações em tempo real ou arraste de sliders.

---

## 2. Mapa de Arquivos e Responsabilidades

```text
./
├── .gitignore          # Bloqueia o versionamento de visits.json, logs e arquivos locais
├── AGENTS.md           # Este guia de regras para agentes (bloqueado 403 na web pública)
├── README.md           # Documentação pública das fórmulas SI, APIs e node próprio
├── index.html          # Estrutura HTML5 semântica, equações, SVG comparativo e [data-metric]
├── styles.css          # Sistema de design científico, CSS Grid responsivo e realces ativos
├── server.mjs          # Servidor HTTP Node.js zero-deps + logger atômico de visitas/GeoIP
├── visits.json         # Log local privado (0600, ignorado no Git e bloqueado 403 na web)
└── js/
    ├── physics.js      # Motor físico 100% puro e determinístico em unidades SI (zero DOM/rede)
    ├── adapters.js     # Telemetria resiliente (cascata 3 níveis CORS, cache localStorage e node local)
    ├── qrcode.js       # Codificador puro ISO/IEC 18004 QR Code (<svg>) e BIP-173 Bech32 LNURL
    └── main.js         # Estado reativo, sliders, loop único render(metrics), oscilograma <canvas> e beacon
```

---

## 3. Invariantes Arquiteturais Inquebráveis

1. **Zero Build Step & Zero Dependências Externas**:
   - Use exclusivamente HTML5 semântico, CSS3 moderno, JavaScript ES Modules nativos (`type="module"`) no navegador e módulos nativos do Node.js (`node:http`, `node:fs/promises`, `node:path`, `node:net`, `node:crypto`) em `server.mjs`.
   - **Proibido** adicionar `package.json` com pacotes npm, `node_modules`, bundlers (Vite/Webpack) ou scripts/imagens de CDNs externas (ex.: Chart.js, Tailwind CDN ou APIs terceiras de geração de QR Code que vazem o IP do visitante).

2. **Pureza Estrita de `js/physics.js`**:
   - Todas as funções em `js/physics.js` devem ser **100% puras e determinísticas**, operando em unidades explícitas do Sistema Internacional ($\text{W}, \text{J}, \text{K}, \text{s}$).
   - **Proibido** referenciar `document`, `window`, `localStorage`, `fetch` ou `XMLHttpRequest` dentro de `js/physics.js`.
   - Cálculos de subsídio pós-halving devem usar deslocamento exato de bits em inteiros (`5000000000n >> BigInt(halvings)`), idêntico ao `GetBlockSubsidy` do Bitcoin Core.

3. **Renderização Declarativa Centralizada (`[data-metric]`)**:
   - Todo valor textual/numérico dinâmico em `index.html` (incluindo elementos `<text>` dentro de diagramas `<svg>`) deve ser declarado com `data-metric="chave_snake_case"`.
   - Toda formatação deve ocorrer em `formatMetricsViewModel(calc, status)` e toda escrita textual no DOM deve passar exclusivamente pelo loop único `render(metrics, calc, status)` em `js/main.js`. Nunca espalhe `getElementById(...).textContent = ...` fora de `render()` para métricas de telemetria.
   - Qualquer nova chave `data-metric` adicionada ao `index.html` **deve** ter chave correspondente em `formatMetricsViewModel()` e jamais produzir `NaN`, `undefined`, `null` ou `Infinity`.

4. **Acoplamento Visual e Feedback Imediato dos Sliders**:
   - Os dois controles da Seção A — **Eficiência da Frota ASIC ($\eta \in [13{,}0;\ 30{,}0]\ \text{J/TH}$, padrão `18.5`)** e **Tarifa Elétrica ($C_{\text{kWh}} \in [0{,}01;\ 0{,}12]\ \text{US\$/kWh}$, padrão `0.045`)** — recalculam instantaneamente todas as seções dependentes (visores internos dos sliders, curva de potência do oscilograma `<canvas>`, Painéis 01–04, degraus do `<svg>` de Halving e nota termodinâmica da seção Lightning).
   - Novos cartões de métricas devem declarar `data-coupled="none" | "eta" | "both"` para participar do destaque visual ativo durante o arraste.

5. **Resiliência Multi-Provedor Anti-AdBlock (`js/adapters.js`)**:
   - Nunca substitua a coleta pública por um `Promise.all` "tudo-ou-nada" em um único domínio.
   - Mantenha a cascata `Promise.allSettled` de 3 níveis com CORS aberto:
     1. `https://mempool.space/api`
     2. `https://mempool.emzy.de/api` (failover contra `HTTP 429` em redes móveis CGNAT)
     3. `https://blockstream.info/api` + `https://api.blockchain.info` (rotas **sem** a substring `/mining/` na URL, garantindo `TELEMETRY: LIVE` mesmo sob Brave Shields, uBlock Origin e AdGuard DNS).
   - Preserve o suporte híbrido a **Custom Node Endpoint** (compatível tanto com instâncias completas do Mempool quanto com servidores **Electrs/Esplora puros** via inspeção direta de `/blocks/tip/hash` e `/block/:hash`).

6. **Cache-Busting Sincronizado (`?v=N`)**:
   - Sempre que alterar `styles.css` ou qualquer arquivo em `js/*.js`, incremente o sufixo `?v=N` **tanto** em `index.html` (`./styles.css?v=N`, `./js/main.js?v=N`) **quanto** nos `import` relativos no topo de `js/main.js` (`./physics.js?v=N`, `./adapters.js?v=N`, `./qrcode.js?v=N`) para evitar que navegadores móveis sirvam submódulos ES antigos em cache.

---

## 4. Operação Local / VPS e Segurança de Dados

### Execução e Serviços (`systemd --user` / Túnel Opcional)
Em servidores Linux com `systemd --user` (`Linger=yes`), o projeto pode operar através de duas unidades em `~/.config/systemd/user/`:
1. **`btc-thermo-http.service`**: Executa `node ./server.mjs` escutando apenas em `127.0.0.1:8080`.
2. **`btc-thermo-diode.service`** *(opcional para preview)*: Executa `diode publish -public 8080:80`, expondo `127.0.0.1:8080` em `https://<0xCLIENT_ADDRESS>.diode.link/`.
   - **Atenção à sintaxe do Diode CLI (`v1.18.10`)**: a ordem dos parâmetros é `<porta_local>:<porta_externa>` (`8080:80`, e **não** `80:8080`).

Comandos operacionais úteis:
```bash
# Verificar saúde dos serviços
systemctl --user status btc-thermo-http.service btc-thermo-diode.service --no-pager

# Reiniciar apenas o servidor HTTP após editar server.mjs (preserva visitas salvas)
systemctl --user restart btc-thermo-http.service
```

### Proteção Estrita de `visits.json`
- `./visits.json` armazena localmente registros reais de visitantes (`ip`, `location` via GeoIP `ipwho.is` / `geojs.io`, `date`, `time` em `America/Sao_Paulo` e `timestampUtc`) com permissão `0600`.
- **NUNCA** apague, sobrescreva ou trunque `visits.json` em produção.
- **NUNCA** remova `visits.json` do `.gitignore` nem o adicione em commits (`git add -f` proibido).
- **NUNCA** remova `'visits.json'`, `'visits.json.tmp'`, `'server.mjs'` ou `'agents.md'` de `FORBIDDEN_BASENAMES` em `server.mjs` (todos devem retornar `HTTP 403 Forbidden` externamente).

---

## 5. Checklist de Verificação Obrigatória Antes de Concluir Qualquer Tarefa

Execute os comandos abaixo a partir da raiz do projeto antes de considerar qualquer alteração concluída:

```bash
# 1. Auditar pureza de physics.js e cobertura 100% de [data-metric] sem NaN/undefined
node --input-type=module -e '
import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { computeThermodynamics } from "./js/physics.js";
import { fetchNetworkTelemetry } from "./js/adapters.js";
import { formatMetricsViewModel } from "./js/main.js";

const physSrc = await fs.readFile("./js/physics.js", "utf8");
assert.equal(/\b(document|window|localStorage|fetch|XMLHttpRequest)\b/.test(physSrc), false, "physics.js impuro!");

const html = await fs.readFile("./index.html", "utf8");
const keys = [...new Set([...html.matchAll(/data-metric="([^"]+)"/g)].map((m) => m[1]))];
const live = await fetchNetworkTelemetry({ customNodeUrl: "" });
assert.equal(live.status.mode, "LIVE");
const vm = formatMetricsViewModel(computeThermodynamics(live.data), live.status);

for (const k of keys) {
  assert.ok(Object.hasOwn(vm, k), `Chave data-metric ausente: ${k}`);
  assert.equal(/\b(NaN|undefined|null|Infinity)\b/.test(vm[k]), false, `Valor inválido em ${k}: ${vm[k]}`);
}
console.log(`OK: ${keys.length} métricas verificadas em modo ${live.status.mode}`);
'

# 2. Auditar entrega HTTP 200 pública e bloqueio HTTP 403 de arquivos internos
curl -s -A "InternalHealthCheck/1.0" -o /dev/null -w "index -> %{http_code}\n" http://127.0.0.1:8080/
curl -s -A "InternalHealthCheck/1.0" -o /dev/null -w "visits.json -> %{http_code}\n" http://127.0.0.1:8080/visits.json
curl -s -A "InternalHealthCheck/1.0" -o /dev/null -w "AGENTS.md -> %{http_code}\n" http://127.0.0.1:8080/AGENTS.md
```
*(Nota: o User-Agent `InternalHealthCheck/1.0` é ignorado pelo logger de `server.mjs` para não poluir `visits.json` durante testes automatizados).*
