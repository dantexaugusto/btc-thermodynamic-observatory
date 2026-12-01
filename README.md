# Observatório Termodinâmico e Painel de Telemetria do Bitcoin

Aplicação web estática de instrumentação científica que correlaciona em tempo real a **física da energia, potência elétrica, exportação de entropia e o Limite de Landauer** da mineração *Proof-of-Work* (PoW) com o valor intrínseco e a defesa cibernética da rede Bitcoin.

Construída sob arquitetura **Vanilla Stack Modular** (HTML5 semântico, CSS3 moderno e ES Modules nativos), **zero etapa de build** e **zero dependências externas**.

---

## 1. Estrutura do Projeto

```text
/
├── index.html          # Marcação semântica, equações SI explícitas e atributos [data-metric]
├── styles.css          # Estética de metrologia científica, CSS Grid e tipografia tabular-nums
├── README.md           # Documentação física, endpoints e guia de node próprio
└── js/
    ├── physics.js      # Motor físico puro e determinístico (unidades SI, zero acesso ao DOM)
    ├── adapters.js     # Telemetria resiliente (mempool.space + BRL, cache localStorage e node local)
    ├── qrcode.js       # Gerador puro ISO/IEC 18004 QR Code (<svg>) e codificador Bech32 LNURL
    └── main.js         # Estado reativo, sliders, render(metrics) único e oscilograma <canvas> HiDPI
```

---

## 2. Fórmulas Físicas e Constantes SI (`js/physics.js`)

Todas as grandezas seguem rigorosamente o Sistema Internacional de Unidades ($\text{W}, \text{J}, \text{K}, \text{s}$):

### Painel 1 — Potência Instantânea e 1ª/2ª Leis da Termodinâmica
- **Fluxo de Hash ($H$)**: $1\ \text{TH/s} = 10^{12}\ \text{H/s}$, $1\ \text{EH/s} = 10^{18}\ \text{H/s}$. Quando derivado exclusivamente da dificuldade criptográfica $D$:
  $$H_{\text{implícito}}\ [\text{H/s}] = \frac{D \cdot 2^{32}}{600\ \text{s}}$$
- **Potência Elétrica Ativa ($P_{\text{rede}}$)** a partir da eficiência média da frota $\eta\ [\text{J/TH}]$:
  $$P_{\text{rede}}\ [\text{W}] = H\ [\text{TH/s}] \times \eta\ [\text{J/TH}], \qquad P_{\text{rede}}\ [\text{GW}] = \frac{P_{\text{rede}}\ [\text{W}]}{10^9}$$
- **Dissipação Térmica ($\dot{Q}$) e Exportação de Entropia ($\dot{S}$)**:
  Em regime estacionário ($\Delta U = 0$, trabalho mecânico $W = 0$), pela 1ª Lei $\dot{Q} = P_{\text{rede}}$ ($1\ \text{GW} = 1\ \text{GJ/s}$). Pela 2ª Lei a $T_0 = 300\ \text{K}$:
  $$\dot{S} = \frac{\dot{Q}}{T_0}\ [\text{W}\cdot\text{K}^{-1}]$$
- **Equivalências Físicas**:
  - Usina de Itaipu: $N_{\text{Itaipu}} = P_{\text{rede, GW}} / 14{,}0\ \text{GW}$.
  - Área Solar Fotovoltaica Contínua (24/7): $A_{\text{PV}} = P_{\text{rede, MW}} / 46{,}2\ \text{MW/km}^2$ (assumindo irradiância STC $1000\ \text{W/m}^2$, eficiência industrial de módulo $\eta_{\text{PV}} = 21\%$ e fator de capacidade global $CF = 22\%$).

### Painel 2 — Lastro Termodinâmico por Unidade Monetária
- **Trabalho Físico por Bloco ($600\ \text{s}$)**:
  $$E_{\text{bloco}}\ [\text{GJ}] = P_{\text{rede, GW}} \times 600, \qquad E_{\text{bloco}}\ [\text{MWh}] = \frac{E_{\text{bloco}}\ [\text{GJ}]}{3{,}6}$$
- **Subsídio Dinâmico e Custo Energético Marginal**:
  Para altura de bloco $h$, $\text{época} = \lfloor h / 210.000 \rfloor$, subsídio $S(h) = 50 \cdot 2^{-\text{época}}\ \text{BTC}$ e emissão diária $I_{\text{dia}} = 144 \cdot S(h)$:
  $$e_{\text{BTC}}\ [\text{MWh/BTC}] = \frac{P_{\text{rede, GW}} \times 24.000}{I_{\text{dia}}}, \qquad e_{\text{sat}}\ [\text{J/sat}] = \frac{P_{\text{rede, W}} \times 86.400}{I_{\text{dia}} \times 10^8}$$
- **Piso Termodinâmico Elétrico**:
  $$\text{Custo}_{\text{USD/BTC}} = e_{\text{BTC}}\ [\text{kWh/BTC}] \times C_{\text{kWh}}$$

### Painel 3 — Muralha Termodinâmica, Assimetria do Silício e Limite de Landauer
- **Ataque de 1 Hora (Reorganização de 6 Blocos)**: Exige mobilizar $P_{\text{ataque}} = P_{\text{rede, GW}}$, consumindo $E_{1\text{h}} = P_{\text{rede, GW}}\ [\text{GWh}]$ e $N_{\text{ASICs}} = P_{\text{rede, W}} / 3.500\ \text{W}$ chassis industriais.
- **Assimetria do Silício (*Silicon Ratchet*)**:
  Frente a servidores genéricos de nuvem ($\eta_{\text{datacenter}} \approx 37.000\ \text{J/TH}$, i.e., $2.000\times$ menos eficientes que ASICs a $18{,}5\ \text{J/TH}$):
  $$M_{\text{silício}} = \frac{37.000}{\eta}, \qquad P_{\text{cloud}}\ [\text{GW}] = P_{\text{rede, GW}} \times M_{\text{silício}}$$
- **Proximidade com o Limite de Landauer ($T = 300\ \text{K}$)**:
  Com $k_B = 1{,}380649 \times 10^{-23}\ \text{J}\cdot\text{K}^{-1}$ e $E_{\text{hash}} = \eta \times 10^{-12}\ \text{J}$:
  $$E_L = k_B T \ln(2) \approx 2{,}871 \times 10^{-21}\ \text{J/bit}, \qquad R_L = \frac{E_{\text{hash}}}{E_L}$$

### Painel 4 — Abundância Computacional (IA) vs. Escassez Termodinâmica (PoW)
- **Assimetria Energética Inferência LLM vs. 1 Satoshi**:
  Adotando consumo médio moderno de inferência $E_{\text{token}} = 0{,}5\ \text{J/token}$ (faixa $[0{,}3;\ 1{,}0]\ \text{J/token}$):
  $$N_{\text{tokens/sat}} = \frac{E_{\text{sat}}}{E_{\text{token}}}, \qquad \text{Ordens de Escassez (sat)} = \log_{10}\left(N_{\text{tokens/sat}}\right)$$
- **Taxa de Obstáculo Monetária (*Hurdle Rate* de $7\%\ \text{a.a.}$)**:
  $$PP_{\text{fiat}}(10) = (1 + 0{,}07)^{-10} \approx 50{,}83\% \implies \text{Perda de } -49{,}2\%\ \text{em 10 anos}$$
- **Degraus de Halving do Piso Termodinâmico**:
  Para hashrate $H$, eficiência $\eta$ e tarifa $C_{\text{kWh}}$ constantes, o custo energético e elétrico por BTC dobra a cada $210.000$ blocos ($1\times \to 2\times \to 4\times \to 8\times$).

---

## 3. Fontes de Dados e Resiliência (`js/adapters.js`)

Por padrão, o painel consome endpoints públicos com CORS aberto:
- `GET https://mempool.space/api/v1/mining/hashrate/1m`
- `GET https://mempool.space/api/v1/difficulty-adjustment`
- `GET https://mempool.space/api/v1/prices`
- `GET https://mempool.space/api/blocks/tip/height`
- Cotação complementar `USD -> BRL` via `api.frankfurter.dev` / `api.coinbase.com` quando `BRL` não estiver presente no payload primário.

Cada leitura válida é persistida automaticamente em `localStorage` com *timestamp*. Se houver queda de conexão, *timeout* ou *rate-limit*, o painel carrega o último estado salvo e alterna o indicador para **`TELEMETRY: CACHED`** (âmbar).

---

## 4. Execução Local e Deploy Estático

Como utiliza ES Modules (`<script type="module">`), sirva a pasta via protocolo HTTP/HTTPS:

```bash
python3 -m http.server 8080
```

Acesse `http://localhost:8080` no navegador. Para deploy em produção, basta publicar a raiz do diretório diretamente no **Nginx**, **Cloudflare Pages** ou **GitHub Pages**.

---

## 5. Conectando a um Node Próprio (Mempool / Esplora / Electrs)

1. Clique no botão **`CUSTOM NODE ENDPOINT`** no canto superior direito do painel.
2. Informe a URL base da sua API HTTP/HTTPS acessível pelo navegador (via LAN, WireGuard ou Cloudflare Tunnel), por exemplo:
   - Instância própria do Mempool: `https://mempool.meunode.local/api`
   - Servidor Electrs / Esplora local: `http://10.8.0.2:3006` (ou `/api`)
3. **Detecção automática**: se o seu servidor for um **Electrs/Esplora puro** (sem as rotas estendidas `/v1/mining/*` do Mempool), o adaptador consultará diretamente `/blocks/tip/height`, `/blocks/tip/hash` e `/block/:hash`, extraindo os `bits` e a dificuldade real validada pelo cabeçalho do seu próprio node Bitcoin.
4. Certifique-se de que o proxy reverso (Nginx/Caddy) do seu node inclua o cabeçalho `Access-Control-Allow-Origin: *` (ou a origem onde o painel está hospedado).
