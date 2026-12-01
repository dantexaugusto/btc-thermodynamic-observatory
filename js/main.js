/**
 * @fileoverview Reactive State Controller, Centralized Declarative Renderer,
 * and Native HiDPI Oscilloscope Chart for the Bitcoin Thermodynamic Observatory.
 *
 * Architectural Rule:
 *   All dynamic DOM text updates flow exclusively through a single `render(metrics)`
 *   pass iterating over `[data-metric]` attributes.
 */

import {
  SI_CONSTANTS,
  SIMULATION_BOUNDS,
  clampSimulationParams,
  computeThermodynamics,
} from './physics.js?v=5';
import {
  fetchNetworkTelemetry,
  getCustomNodeUrl,
  setCustomNodeUrl,
  loadCachedTelemetry,
  loadSavedSimulationParams,
  saveSimulationParams,
} from './adapters.js?v=5';
import { renderQrSvg, lightningAddressToLnurl } from './qrcode.js?v=5';

const LIGHTNING_DONATION_ADDRESS = 'sensualchime47@walletofsatoshi.com';
const POLL_INTERVAL_MS = 60_000;

// Deterministic pt-BR / scientific formatters
const fmtInt = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });
const fmtDec1 = new Intl.NumberFormat('pt-BR', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const fmtDec2 = new Intl.NumberFormat('pt-BR', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const fmtDec3 = new Intl.NumberFormat('pt-BR', {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});

const SUPERSCRIPTS = {
  '-': '⁻',
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
};

/**
 * Formats a positive number in scientific notation `a,bc × 10ⁿ`.
 * @param {number} value
 * @param {number} [decimals=2]
 * @returns {string}
 */
export function formatScientific(value, decimals = 2) {
  if (!Number.isFinite(value) || value === 0) return '0';
  const exp = Math.floor(Math.log10(Math.abs(value)));
  const mantissa = value / Math.pow(10, exp);
  const expStr = String(exp)
    .split('')
    .map((ch) => SUPERSCRIPTS[ch] || ch)
    .join('');
  const formattedMantissa = mantissa.toLocaleString('pt-BR', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${formattedMantissa} × 10${expStr}`;
}

function formatUtcTimestamp(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '--:--:-- UTC';
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${day}/${mon} ${hh}:${mm}:${ss} UTC`;
}

/**
 * Maps raw physical calculation output + adapter status into a flat dictionary
 * matching every `[data-metric]` key declared in `index.html`.
 *
 * @param {ReturnType<typeof computeThermodynamics>} calc
 * @param {object} status
 * @returns {Record<string, string>}
 */
export function formatMetricsViewModel(calc, status = {}) {
  const { params, consensus, panel1, panel2, panel3, panel4, series } = calc;

  const diffSign = consensus.difficultyChangePct >= 0 ? '+' : '';
  const spreadSign = panel2.priceFloorSpreadPct >= 0 ? '+' : '';

  const regimeLabels = {
    SURPLUS: 'SUPERÁVIT TERMODINÂMICO',
    EQUILIBRIUM: 'FRONTEIRA DE EQUILÍBRIO',
    CAPITULATION: 'ZONA DE CAPITULAÇÃO',
    UNKNOWN: 'AGUARDANDO COTAÇÃO',
  };

  const subsidyFormatted = consensus.blockSubsidyBTC.toLocaleString('pt-BR', {
    minimumFractionDigits: 3,
    maximumFractionDigits: 4,
  });

  return {
    // Header & Consensus Strip
    telemetry_badge: status.badgeText || 'TELEMETRY: LIVE',
    telemetry_source: status.endpointLabel || 'mempool.space (Public API)',
    telemetry_updated_at:
      status.mode === 'CACHED'
        ? `CACHE ${formatUtcTimestamp(status.timestamp)}`
        : formatUtcTimestamp(status.timestamp),
    telemetry_error_detail: status.error
      ? `Falha na conexão ao vivo (${status.error}). Exibindo último estado válido salvo em localStorage.`
      : 'Operando sobre último estado válido salvo em localStorage.',

    block_height: `#${fmtInt.format(consensus.blockHeight)}`,
    halving_countdown: `Época #${consensus.halvingEpoch + 1} • ${fmtInt.format(
      consensus.blocksUntilHalving
    )} blocos p/ halving`,
    block_subsidy_btc: `${subsidyFormatted} BTC / bloco`,
    daily_issuance_btc: `${fmtDec2.format(consensus.dailyIssuanceBTC)} BTC/dia (144 blocos)`,
    difficulty_trillions: `${fmtDec2.format(consensus.difficultyTrillions)} T`,
    expected_hashes_block: `${formatScientific(consensus.expectedHashesPerBlock, 2)} hashes/bloco`,
    epoch_progress_pct: `${fmtDec1.format(consensus.difficultyProgressPct)}%`,
    epoch_retarget_est: `Est. ajuste: ${diffSign}${fmtDec2.format(
      consensus.difficultyChangePct
    )}% (${fmtInt.format(consensus.remainingBlocks)} blocos rest.)`,
    spot_price_usd: `US$ ${fmtInt.format(panel2.spotPriceUSD)}`,
    spot_price_brl: `R$ ${fmtInt.format(panel2.spotPriceBRL)}`,
    usd_brl_rate: `US$ 1 = R$ ${fmtDec2.format(panel2.usdBrlRate)}`,

    // Section A: Interactive Controls & In-Card Live Impact Visors
    sim_efficiency_jth: `${fmtDec1.format(params.efficiencyJTH)} J/TH`,
    sim_electricity_kwh: `US$ ${fmtDec3.format(params.electricityCostKWh)} / kWh`,
    sim_electricity_mwh: `US$ ${fmtDec2.format(params.electricityCostKWh * 1000)} / MWh`,

    sim_impact_power: `${fmtDec2.format(panel1.networkPowerGW)} GW (${fmtDec2.format(
      panel1.itaipuMultiple
    )}× Itaipu)`,
    sim_impact_block_gj: `${fmtDec1.format(panel2.blockEnergyGJ)} GJ (${fmtInt.format(
      panel2.blockEnergyMWh
    )} MWh)`,
    sim_impact_sat_j: `${fmtInt.format(panel2.energyPerSatJ)} J / sat`,
    sim_impact_ratchet: `${fmtInt.format(panel3.siliconMultiplier)}× vs. CPU/GPU`,

    sim_impact_regime: regimeLabels[panel2.minerRegime] || regimeLabels.UNKNOWN,
    sim_impact_cost_vs_spot: `Custo US$ ${fmtInt.format(
      panel2.marginalCostUSD
    )} vs. Spot US$ ${fmtInt.format(panel2.spotPriceUSD)}`,
    sim_impact_margin: `${spreadSign}${fmtDec1.format(
      panel2.priceFloorSpreadPct
    )}% (${fmtDec2.format(panel2.priceToFloorRatio)}× piso)`,
    sim_impact_cost_usd: `US$ ${fmtInt.format(panel2.marginalCostUSD)} / BTC`,
    sim_impact_cost_brl: `R$ ${fmtInt.format(panel2.marginalCostBRL)} / BTC`,
    sim_impact_block_usd: `US$ ${fmtInt.format(panel2.blockElectricCostUSD)}`,
    sim_impact_attack_usd: `US$ ${fmtInt.format(panel3.attack1hElectricityUSD)} / h`,

    // 30-Day Oscilloscope Legend
    chart_avg_hashrate: `${fmtDec1.format(series.avgHashEHs)} EH/s`,
    chart_peak_hashrate: `${fmtDec1.format(series.maxHashEHs)} EH/s`,
    chart_avg_power_gw: `${fmtDec2.format(series.avgPowerGW)} GW`,
    chart_peak_power_gw: `${fmtDec2.format(series.maxPowerGW)} GW`,

    // Panel 1: Instantaneous Power & 1st/2nd Law
    network_hashrate_ehs: `${fmtDec2.format(panel1.hashrateEHs)} EH/s`,
    network_hashrate_sub: `${fmtDec3.format(panel1.hashrateZHs)} ZH/s • Implicado por D: ${fmtDec1.format(
      panel1.impliedHashrateEHs
    )} EH/s`,
    network_power_gw: `${fmtDec2.format(panel1.networkPowerGW)} GW`,
    network_power_annual_twh: `${fmtDec1.format(panel1.annualEnergyTWh)} TWh/ano • ${fmtInt.format(
      panel1.networkPowerMW
    )} MW contínuos`,
    thermal_dissipation_gjs: `${fmtDec2.format(panel1.thermalDissipationGJs)} GJ/s`,
    entropy_export_rate: `Ṡ = ${fmtDec2.format(
      panel1.entropyExportMWPerK
    )} MW/K (a 300 K) • ${fmtDec1.format(panel1.thermalDissipationTJh)} TJ/h`,
    itaipu_multiple: `${fmtDec2.format(panel1.itaipuMultiple)}× Itaipu`,
    itaipu_percent: `${fmtDec1.format(panel1.itaipuPercent)}% da potência nominal de 14,0 GW`,
    solar_area_continuous_km2: `${fmtDec1.format(panel1.solarAreaContinuousKm2)} km²`,
    solar_area_peak_km2: `${fmtDec1.format(
      panel1.solarAreaPeakKm2
    )} km² em pico solar STC (210 MWp/km² • CF 22%)`,

    // Panel 2: Thermodynamic Monetary Backing
    block_energy_gj: `${fmtDec1.format(panel2.blockEnergyGJ)} GJ`,
    block_energy_mwh: `${fmtDec2.format(panel2.blockEnergyMWh)} MWh`,
    block_electric_cost_usd: `US$ ${fmtInt.format(panel2.blockElectricCostUSD)} / bloco`,
    daily_energy_mwh: `${fmtInt.format(panel2.dailyEnergyMWh)} MWh/dia`,
    energy_per_btc_mwh: `${fmtDec2.format(panel2.energyPerBTCMWh)} MWh / BTC`,
    energy_per_btc_gj: `${fmtDec1.format(panel2.energyPerBTCGJ)} GJ / BTC • ${fmtInt.format(
      panel2.energyPerBTCKWh
    )} kWh / BTC`,
    energy_per_sat_j: `${fmtInt.format(panel2.energyPerSatJ)} J / sat`,
    energy_per_sat_equiv: `${fmtDec2.format(panel2.energyPerSatKJ)} kJ (${fmtDec2.format(
      panel2.energyPerSatWh
    )} Wh) • ergue 1 t a ${fmtDec2.format(panel2.satLiftMeters1Ton)} m`,
    miner_regime_label: regimeLabels[panel2.minerRegime] || regimeLabels.UNKNOWN,
    marginal_cost_usd: `US$ ${fmtInt.format(panel2.marginalCostUSD)} / BTC`,
    marginal_cost_brl: `R$ ${fmtInt.format(panel2.marginalCostBRL)} / BTC`,
    price_to_floor_ratio: `Spot = ${fmtDec2.format(panel2.priceToFloorRatio)}× o piso elétrico`,
    price_floor_spread: `${spreadSign}${fmtDec1.format(
      panel2.priceFloorSpreadPct
    )}% frente ao custo marginal puro`,

    // Panel 3: Thermodynamic Wall & Cyber Defense
    attack_1h_power_gw: `${fmtDec2.format(panel3.attack1hPowerGW)} GW`,
    attack_1h_energy_gwh: `${fmtDec2.format(panel3.attack1hEnergyGWh)} GWh`,
    attack_1h_energy_sub: `${fmtInt.format(panel3.attack1hEnergyGJ)} GJ • US$ ${fmtInt.format(
      panel3.attack1hElectricityUSD
    )} em eletricidade/h`,
    attack_1h_asic_units: `${fmtInt.format(panel3.attack1hAsicUnits)} ASICs`,
    attack_1h_asic_sub: `${fmtDec2.format(
      panel3.attack1hAsicMillions
    )} mi chassis de 3,5 kW (~${fmtDec0Or1(
      panel3.attack1hUnitHashTHs
    )} TH/s) • CAPEX ~US$ ${fmtDec1.format(panel3.attack1hHardwareCapexBillionsUSD)} bi`,
    silicon_multiplier: `${fmtInt.format(panel3.siliconMultiplier)}×`,
    cloud_attack_power_gw: `${fmtInt.format(panel3.cloudAttackPowerGW)} GW`,
    cloud_attack_sub: `${fmtDec2.format(panel3.cloudAttackPowerTW)} TW — ${fmtDec1.format(
      panel3.cloudVsEarthMultiple
    )}× toda a carga elétrica média da Terra (${fmtInt.format(
      SI_CONSTANTS.EARTH_MEAN_ELECTRIC_LOAD_GW
    )} GW)`,
    energy_per_hash_pj: `${fmtDec2.format(panel3.energyPerHashPJ)} pJ`,
    landauer_ratio: `${formatScientific(panel3.landauerRatio, 2)} × E_L`,
    landauer_orders: `${fmtDec2.format(
      panel3.landauerOrdersOfMagnitude
    )} ordens acima de E_L = 2,87 × 10⁻²¹ J/bit (T = 300 K)`,

    // Panel 4: Computational Abundance (AI) vs. Thermodynamic Scarcity (PoW)
    joules_per_sat: `${fmtInt.format(panel4.joulesPerSat)} J / sat`,
    joules_per_sat_sub: `${fmtDec2.format(
      panel2.energyPerSatKJ
    )} kJ (${fmtDec2.format(
      panel2.energyPerSatWh
    )} Wh) • Custo físico por 10⁻⁸ BTC`,
    ai_tokens_per_sat: `~${fmtInt.format(panel4.aiTokensPerSat)} tokens / sat`,
    ai_tokens_per_sat_sub: `~${fmtInt.format(
      panel4.aiPagesPerSat
    )} págs. de código/texto (faixa ${fmtInt.format(
      panel4.aiTokensPerSatMin
    )}–${fmtInt.format(panel4.aiTokensPerSatMax)})`,
    ai_compute_cost_ratio: `${fmtDec2.format(
      panel4.satOrdersOfMagnitude
    )} ordens / sat`,
    ai_compute_cost_ratio_sub: `${fmtDec2.format(
      panel4.btcOrdersOfMagnitude
    )} ordens / BTC (${formatScientific(
      panel4.aiTokensPerBTC,
      2
    )} tokens) • 1M tokens ≈ US$ ${panel4.ai1mTokensCostUSD.toLocaleString(
      'pt-BR',
      { minimumFractionDigits: 4, maximumFractionDigits: 4 }
    )}`,
    fiat_hurdle_10y: `−${fmtDec1.format(
      panel4.hurdle10y.purchasingPowerLossPct
    )}% em ${panel4.hurdle10y.years} anos`,
    btc_vs_fiat_inflation: `Expansão Fiat 7,00% a.a. vs. Emissão BTC ${fmtDec2.format(
      panel4.btcAnnualInflationPct
    )}% a.a.`,
    pow_next_halving_floor: `Próx. Halving (2×): ${fmtInt.format(
      panel4.halvingSteps[1].energyMWh
    )} MWh • US$ ${fmtInt.format(panel4.halvingSteps[1].floorUSD)} / BTC`,

    // SVG Halving Staircase Labels (compact fit within 166px steps)
    svg_step0_label: formatSvgStepLabel(panel4.halvingSteps[0]),
    svg_step1_label: formatSvgStepLabel(panel4.halvingSteps[1]),
    svg_step2_label: formatSvgStepLabel(panel4.halvingSteps[2]),
    svg_step3_label: formatSvgStepLabel(panel4.halvingSteps[3]),

    // Property Matrix Live Anchors
    matrix_btc_j_sat: `${fmtInt.format(panel4.joulesPerSat)} J/sat (${fmtInt.format(
      panel2.energyPerBTCMWh
    )} MWh/BTC)`,
    matrix_btc_inflation: `emissão atual de ${fmtDec2.format(
      panel4.btcAnnualInflationPct
    )}% a.a. (${fmtInt.format(panel4.circulatingSupplyBTC)} BTC emitidos)`,

    // Lightning Network Donation Thermodynamic Equivalence
    donation_thermodynamic_note: `Lastro atual: 1 sat = ${fmtInt.format(
      panel2.energyPerSatJ
    )} Joules • 1.000 sats ≈ ${fmtDec2.format(
      (panel2.energyPerSatJ * 1000) / 1e6
    )} MJ (${fmtDec2.format(
      (panel2.energyPerSatWh * 1000) / 1000
    )} kWh) de prova física de trabalho.`,
  };
}

function fmtDec0Or1(v) {
  return fmtDec1.format(v);
}

function formatSvgStepLabel(stepObj) {
  if (!stepObj) return '';
  const mwh = fmtInt.format(stepObj.energyMWh);
  const usd = stepObj.floorUSD;
  const usdCompact =
    usd >= 1_000_000
      ? `$${fmtDec2.format(usd / 1_000_000)}M`
      : usd >= 100_000
        ? `$${fmtInt.format(usd / 1000)}k`
        : `$${fmtDec1.format(usd / 1000)}k`;
  return `${stepObj.multiplier}×: ${mwh} MWh (${usdCompact})`;
}

/**
 * Centralized Declarative DOM Renderer.
 * Updates every `[data-metric]` element in a single deterministic pass,
 * plus derived structural attributes (status indicator, progress bar, regime badge).
 *
 * @param {Record<string, string>} metrics Formatted key-value map
 * @param {ReturnType<typeof computeThermodynamics>} calc Raw calculations
 * @param {object} status Telemetry status metadata
 */
export function render(metrics, calc, status) {
  const metricNodes = document.querySelectorAll('[data-metric]');
  for (const node of metricNodes) {
    const key = node.getAttribute('data-metric');
    if (key && Object.prototype.hasOwnProperty.call(metrics, key)) {
      const nextText = metrics[key];
      if (node.textContent !== nextText) {
        node.textContent = nextText;
      }
    }
  }

  // Update visual state indicators cleanly alongside metric text
  const statusContainer = document.getElementById('telemetry-status-container');
  if (statusContainer) {
    statusContainer.setAttribute(
      'data-state',
      status?.mode === 'CACHED' ? 'cached' : 'live'
    );
  }

  const warningBanner = document.getElementById('telemetry-warning-banner');
  if (warningBanner) {
    warningBanner.hidden = status?.mode !== 'CACHED';
  }

  const btnFallbackPublic = document.getElementById('btn-fallback-public');
  if (btnFallbackPublic) {
    btnFallbackPublic.hidden = !(status?.mode === 'CACHED' && status?.isCustomNode);
  }

  const epochBar = document.getElementById('epoch-progress-bar');
  if (epochBar && calc?.consensus) {
    epochBar.style.width = `${calc.consensus.difficultyProgressPct.toFixed(2)}%`;
  }

  const floorCard = document.getElementById('floor-comparison-card');
  if (floorCard && calc?.panel2) {
    floorCard.setAttribute('data-regime', calc.panel2.minerRegime);
  }

  const simCostDrawer = document.getElementById('sim-cost-drawer');
  if (simCostDrawer && calc?.panel2) {
    simCostDrawer.setAttribute('data-regime', calc.panel2.minerRegime);
  }

  const costVsSpotBar = document.getElementById('sim-cost-vs-spot-bar');
  if (costVsSpotBar && calc?.panel2) {
    const spot = calc.panel2.spotPriceUSD;
    const cost = calc.panel2.marginalCostUSD;
    // Spot parity marker sits at 75% width (allowing >100% cost capitulation up to 133% of Spot)
    const widthPct =
      spot > 0 ? Math.min(100, Math.max(2, (cost / spot) * 75)) : 50;
    costVsSpotBar.style.width = `${widthPct.toFixed(1)}%`;
  }
}

/**
 * Native HiDPI Oscilloscope Renderer (<canvas>) for 30-day Hashrate (EH/s) & Power (GW).
 * Left Y-axis: Hashrate (EH/s) | Right Y-axis: Power (GW, fixed base [0..max] so moving
 * slider eta visually shifts the active GW curve against the Itaipu 14.0 GW reference).
 */
class TelemetryOscilloscope {
  constructor(canvas, tooltip) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    this.ctx = canvas.getContext('2d');
    this.series = null;
    this.hoverIndex = -1;
    this.layout = { padL: 58, padR: 58, padT: 20, padB: 30 };

    this.bindEvents();
  }

  bindEvents() {
    this.canvas.addEventListener('mousemove', (ev) => {
      if (!this.series || this.series.points.length === 0) return;
      const rect = this.canvas.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const plotW = rect.width - this.layout.padL - this.layout.padR;
      if (plotW <= 0) return;
      const ratio = Math.max(0, Math.min(1, (x - this.layout.padL) / plotW));
      const idx = Math.round(ratio * (this.series.points.length - 1));
      if (idx !== this.hoverIndex) {
        this.hoverIndex = idx;
        this.draw();
      }
      this.updateTooltip(idx, rect.width);
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.hoverIndex = -1;
      if (this.tooltip) this.tooltip.hidden = true;
      this.draw();
    });

    window.addEventListener('resize', () => this.draw());
  }

  setSeries(series) {
    this.series = series;
    this.draw();
    if (this.hoverIndex >= 0 && this.tooltip && !this.tooltip.hidden) {
      const rect = this.canvas.getBoundingClientRect();
      this.updateTooltip(this.hoverIndex, rect.width);
    }
  }

  updateTooltip(idx, canvasWidth) {
    if (!this.tooltip || !this.series || !this.series.points[idx]) return;
    const pt = this.series.points[idx];
    const dateStr = new Date(pt.timestamp).toLocaleDateString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'UTC',
    });

    this.tooltip.innerHTML =
      `<div><strong>DATA:</strong> ${dateStr} (UTC)</div>` +
      `<div><strong>HASHRATE:</strong> ${fmtDec2.format(pt.hashrateEHs)} EH/s</div>` +
      `<div><strong>POTÊNCIA ATIVA:</strong> ${fmtDec2.format(pt.powerGW)} GW (${fmtDec2.format(
        pt.thermalGJs
      )} GJ/s)</div>`;
    this.tooltip.hidden = false;

    const plotW = canvasWidth - this.layout.padL - this.layout.padR;
    const xPos =
      this.layout.padL +
      (idx / Math.max(1, this.series.points.length - 1)) * plotW;
    const tooltipW = this.tooltip.offsetWidth || 230;
    const left =
      xPos + 16 + tooltipW > canvasWidth - 10
        ? Math.max(10, xPos - tooltipW - 14)
        : xPos + 14;
    this.tooltip.style.left = `${left}px`;
  }

  draw() {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(300, rect.width);
    const height = Math.max(200, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    if (
      this.canvas.width !== Math.round(width * dpr) ||
      this.canvas.height !== Math.round(height * dpr)
    ) {
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const { padL, padR, padT, padB } = this.layout;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    if (!this.series || this.series.points.length < 2 || plotW <= 20) {
      ctx.restore();
      return;
    }

    const pts = this.series.points;
    const n = pts.length;

    // Left Axis Domain: Hashrate EH/s (tight technical window around 30d range)
    const hashMin = Math.floor(this.series.minHashEHs * 0.92);
    const hashMax = Math.ceil(this.series.maxHashEHs * 1.06);
    const hashSpan = Math.max(1, hashMax - hashMin);

    // Right Axis Domain: Active Power GW (anchored at 0 GW so changing eta shifts curve vertically)
    const powerMin = 0;
    const powerMax = Math.max(36, Math.ceil(this.series.maxPowerGW * 1.15));
    const powerSpan = powerMax - powerMin;

    const xOf = (i) => padL + (i / (n - 1)) * plotW;
    const yHash = (eh) => padT + plotH - ((eh - hashMin) / hashSpan) * plotH;
    const yPower = (gw) => padT + plotH - ((gw - powerMin) / powerSpan) * plotH;

    // 1. Technical Gridlines & Y-Axis Ticks
    const rows = 4;
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.lineWidth = 1;

    for (let r = 0; r <= rows; r++) {
      const frac = r / rows;
      const y = Math.round(padT + plotH - frac * plotH) + 0.5;

      ctx.strokeStyle = r === 0 ? '#18191d' : '#dedbd0';
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();

      const hVal = hashMin + frac * hashSpan;
      ctx.fillStyle = '#18191d';
      ctx.textAlign = 'right';
      ctx.fillText(`${Math.round(hVal)}`, padL - 7, y + 3.5);

      const pVal = powerMin + frac * powerSpan;
      ctx.fillStyle = '#9a3412';
      ctx.textAlign = 'left';
      ctx.fillText(`${pVal.toFixed(1)} GW`, padL + plotW + 7, y + 3.5);
    }

    // Axis unit headers
    ctx.fillStyle = '#686c76';
    ctx.textAlign = 'left';
    ctx.fillText('EH/s', 8, padT - 6);
    ctx.fillStyle = '#9a3412';
    ctx.textAlign = 'right';
    ctx.fillText('POTÊNCIA', width - 8, padT - 6);

    // 2. X-Axis Date Ticks
    ctx.fillStyle = '#686c76';
    ctx.textAlign = 'center';
    const xTicks = 5;
    for (let t = 0; t <= xTicks; t++) {
      const idx = Math.round((t / xTicks) * (n - 1));
      const x = xOf(idx);
      const label = new Date(pts[idx].timestamp).toLocaleDateString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        timeZone: 'UTC',
      });
      ctx.fillText(label, x, height - 9);
    }

    // 3. Itaipu Benchmark Line (14.0 GW on Right Axis)
    const yItaipu = yPower(SI_CONSTANTS.ITAIPU_NAMEPLATE_GW);
    if (yItaipu >= padT && yItaipu <= padT + plotH) {
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(30, 58, 138, 0.55)';
      ctx.beginPath();
      ctx.moveTo(padL, yItaipu);
      ctx.lineTo(padL + plotW, yItaipu);
      ctx.stroke();
      ctx.fillStyle = '#1e3a8a';
      ctx.textAlign = 'left';
      ctx.fillText('REFERÊNCIA ITAIPU (14,0 GW)', padL + 6, yItaipu - 5);
      ctx.restore();
    }

    // 4. Power (GW) Shaded Area & Trace
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = xOf(i);
      const y = yPower(pts[i].powerGW);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(xOf(n - 1), padT + plotH);
    ctx.lineTo(xOf(0), padT + plotH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(154, 52, 18, 0.09)';
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = xOf(i);
      const y = yPower(pts[i].powerGW);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#9a3412';
    ctx.lineWidth = 2;
    ctx.stroke();

    // 5. Hashrate (EH/s) Primary Trace
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = xOf(i);
      const y = yHash(pts[i].hashrateEHs);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#18191d';
    ctx.lineWidth = 1.75;
    ctx.stroke();

    // 6. Interactive Crosshair
    if (this.hoverIndex >= 0 && this.hoverIndex < n) {
      const hx = xOf(this.hoverIndex);
      const hyH = yHash(pts[this.hoverIndex].hashrateEHs);
      const hyP = yPower(pts[this.hoverIndex].powerGW);

      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = '#3f424a';
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = '#18191d';
      ctx.beginPath();
      ctx.arc(hx, hyH, 4, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#9a3412';
      ctx.beginPath();
      ctx.arc(hx, hyP, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }
}

/**
 * Bootstraps the interactive observatory in the browser DOM.
 */
function initObservatory() {
  const savedParams = clampSimulationParams(loadSavedSimulationParams() || {});
  const cachedBoot = loadCachedTelemetry();

  const state = {
    network: cachedBoot?.data || null,
    status: cachedBoot
      ? {
          mode: 'SYNCING',
          badgeText: 'TELEMETRY: SYNCING...',
          timestamp: cachedBoot.savedAt,
          endpointLabel: cachedBoot.endpointLabel || 'mempool.space',
          error: null,
        }
      : {
          mode: 'SYNCING',
          badgeText: 'TELEMETRY: SYNCING...',
          timestamp: Date.now(),
          endpointLabel: 'mempool.space',
          error: null,
        },
    params: savedParams,
  };

  const sliderEta = document.getElementById('slider-efficiency');
  const sliderTariff = document.getElementById('slider-tariff');
  const chartCanvas = document.getElementById('telemetry-chart');
  const chartTooltip = document.getElementById('chart-tooltip');
  const oscilloscope = chartCanvas
    ? new TelemetryOscilloscope(chartCanvas, chartTooltip)
    : null;

  if (sliderEta) sliderEta.value = String(state.params.efficiencyJTH);
  if (sliderTariff) sliderTariff.value = String(state.params.electricityCostKWh);

  function syncPresetActiveButtons() {
    document.querySelectorAll('[data-preset-eta]').forEach((btn) => {
      const val = Number(btn.getAttribute('data-preset-eta'));
      btn.classList.toggle('is-active', Math.abs(val - state.params.efficiencyJTH) < 0.05);
    });
    document.querySelectorAll('[data-preset-cost]').forEach((btn) => {
      const val = Number(btn.getAttribute('data-preset-cost'));
      btn.classList.toggle(
        'is-active',
        Math.abs(val - state.params.electricityCostKWh) < 0.0005
      );
    });
  }

  function recomputeAndRender() {
    syncPresetActiveButtons();
    if (!state.network) return;
    const calc = computeThermodynamics(state.network, state.params);
    const viewModel = formatMetricsViewModel(calc, state.status);
    render(viewModel, calc, state.status);
    if (oscilloscope) {
      oscilloscope.setSeries(calc.series);
    }
  }

  // Immediate paint from localStorage cache if available (zero perceived latency)
  if (state.network) {
    recomputeAndRender();
  } else {
    syncPresetActiveButtons();
  }

  let dragHighlightTimer = null;
  function pulseCoupledHighlight(kind) {
    document.body.setAttribute('data-dragging', kind);
    if (dragHighlightTimer) clearTimeout(dragHighlightTimer);
    dragHighlightTimer = setTimeout(() => {
      document.body.removeAttribute('data-dragging');
    }, 750);
  }

  // Slider 1: Silicon Efficiency (eta)
  if (sliderEta) {
    sliderEta.addEventListener('input', (e) => {
      state.params = clampSimulationParams({
        ...state.params,
        efficiencyJTH: Number(e.target.value),
      });
      saveSimulationParams(state.params);
      pulseCoupledHighlight('eta');
      recomputeAndRender();
    });
  }

  // Slider 2: Global Electricity Tariff (C_kWh)
  if (sliderTariff) {
    sliderTariff.addEventListener('input', (e) => {
      state.params = clampSimulationParams({
        ...state.params,
        electricityCostKWh: Number(e.target.value),
      });
      saveSimulationParams(state.params);
      pulseCoupledHighlight('cost');
      recomputeAndRender();
    });
  }

  // Hardware & Tariff Quick Presets + Standard Calibration Reset
  document.querySelectorAll('[data-preset-eta]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const eta = Number(btn.getAttribute('data-preset-eta'));
      state.params = clampSimulationParams({ ...state.params, efficiencyJTH: eta });
      if (sliderEta) sliderEta.value = String(state.params.efficiencyJTH);
      saveSimulationParams(state.params);
      pulseCoupledHighlight('eta');
      recomputeAndRender();
    });
  });

  document.querySelectorAll('[data-preset-cost]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cost = Number(btn.getAttribute('data-preset-cost'));
      state.params = clampSimulationParams({ ...state.params, electricityCostKWh: cost });
      if (sliderTariff) sliderTariff.value = String(state.params.electricityCostKWh);
      saveSimulationParams(state.params);
      pulseCoupledHighlight('cost');
      recomputeAndRender();
    });
  });

  const btnResetSim = document.getElementById('btn-reset-sim');
  if (btnResetSim) {
    btnResetSim.addEventListener('click', () => {
      state.params = clampSimulationParams({
        efficiencyJTH: SIMULATION_BOUNDS.efficiencyJTH.default,
        electricityCostKWh: SIMULATION_BOUNDS.electricityCostKWh.default,
      });
      if (sliderEta) sliderEta.value = String(state.params.efficiencyJTH);
      if (sliderTariff) sliderTariff.value = String(state.params.electricityCostKWh);
      saveSimulationParams(state.params);
      recomputeAndRender();
    });
  }

  // Live Telemetry Refresh Cycle
  const btnRefresh = document.getElementById('btn-refresh');
  let isFetching = false;

  async function refreshTelemetry() {
    if (isFetching) return;
    isFetching = true;
    if (btnRefresh) {
      btnRefresh.disabled = true;
      btnRefresh.textContent = 'SINCRONIZANDO...';
    }
    try {
      const result = await fetchNetworkTelemetry();
      state.network = result.data;
      state.status = result.status;
      recomputeAndRender();
    } finally {
      isFetching = false;
      if (btnRefresh) {
        btnRefresh.disabled = false;
        btnRefresh.textContent = 'ATUALIZAR LEITURA';
      }
    }
  }

  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => refreshTelemetry());
  }

  // Custom Node Endpoint Modal Controls
  const modal = document.getElementById('node-modal');
  const btnOpenModal = document.getElementById('btn-open-node-modal');
  const btnCloseModal = document.getElementById('btn-close-node-modal');
  const btnCancelModal = document.getElementById('btn-cancel-node');
  const btnResetNode = document.getElementById('btn-reset-node');
  const nodeForm = document.getElementById('node-config-form');
  const nodeInput = document.getElementById('input-node-url');
  const nodeFeedback = document.getElementById('node-modal-feedback');

  function openNodeModal() {
    if (!modal) return;
    if (nodeInput) nodeInput.value = getCustomNodeUrl();
    if (nodeFeedback) nodeFeedback.hidden = true;
    if (typeof modal.showModal === 'function') modal.showModal();
    else modal.setAttribute('open', '');
  }

  function closeNodeModal() {
    if (!modal) return;
    if (typeof modal.close === 'function') modal.close();
    else modal.removeAttribute('open');
  }

  if (btnOpenModal) btnOpenModal.addEventListener('click', openNodeModal);
  if (btnCloseModal) btnCloseModal.addEventListener('click', closeNodeModal);
  if (btnCancelModal) btnCancelModal.addEventListener('click', closeNodeModal);

  const btnFallbackPublic = document.getElementById('btn-fallback-public');
  if (btnFallbackPublic) {
    btnFallbackPublic.addEventListener('click', async () => {
      setCustomNodeUrl('');
      if (nodeInput) nodeInput.value = '';
      await refreshTelemetry();
    });
  }

  if (btnResetNode) {
    btnResetNode.addEventListener('click', async () => {
      setCustomNodeUrl('');
      if (nodeInput) nodeInput.value = '';
      closeNodeModal();
      await refreshTelemetry();
    });
  }

  if (nodeForm) {
    nodeForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const raw = nodeInput ? nodeInput.value : '';
        setCustomNodeUrl(raw);
        closeNodeModal();
        await refreshTelemetry();
      } catch (err) {
        if (nodeFeedback) {
          nodeFeedback.textContent =
            err instanceof Error ? err.message : 'URL inválida.';
          nodeFeedback.hidden = false;
        }
      }
    });
  }

  // Lightning Donation QR Code (<svg>) & One-Click Copy
  const qrContainer = document.getElementById('lightning-qr-svg');
  const btnCopyLightning = document.getElementById('btn-copy-lightning');
  const linkOpenLightning = document.getElementById('link-open-lightning');

  function updateLightningQr(mode = 'lud16') {
    if (!qrContainer) return;
    const payload =
      mode === 'lnurl'
        ? `LIGHTNING:${lightningAddressToLnurl(LIGHTNING_DONATION_ADDRESS)}`
        : `lightning:${LIGHTNING_DONATION_ADDRESS}`;
    qrContainer.innerHTML = renderQrSvg(payload, {
      ariaLabel: `QR Code Lightning (${mode.toUpperCase()}) para ${LIGHTNING_DONATION_ADDRESS}`,
    });
    if (linkOpenLightning) {
      linkOpenLightning.href =
        mode === 'lnurl'
          ? `lightning:${lightningAddressToLnurl(LIGHTNING_DONATION_ADDRESS).toLowerCase()}`
          : `lightning:${LIGHTNING_DONATION_ADDRESS}`;
    }
    document.querySelectorAll('[data-qr-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-qr-mode') === mode);
    });
  }

  updateLightningQr('lud16');

  document.querySelectorAll('[data-qr-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateLightningQr(btn.getAttribute('data-qr-mode') || 'lud16');
    });
  });

  if (btnCopyLightning) {
    let copyTimer = null;
    btnCopyLightning.addEventListener('click', async () => {
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(LIGHTNING_DONATION_ADDRESS);
          copied = true;
        }
      } catch (_) {
        // Fallback below
      }
      if (!copied) {
        const temp = document.createElement('textarea');
        temp.value = LIGHTNING_DONATION_ADDRESS;
        temp.setAttribute('readonly', '');
        temp.style.position = 'fixed';
        temp.style.opacity = '0';
        document.body.appendChild(temp);
        temp.select();
        try {
          copied = document.execCommand('copy');
        } catch (_) {
          copied = false;
        }
        document.body.removeChild(temp);
      }

      if (copied) {
        btnCopyLightning.textContent = 'ENDEREÇO COPIADO ✓';
        btnCopyLightning.classList.add('is-copied');
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          btnCopyLightning.textContent = 'COPIAR ENDEREÇO';
          btnCopyLightning.classList.remove('is-copied');
        }, 2200);
      }
    });
  }

  // Silent VPS Visit Beacon (captures cached reloads & upgrades P2P tunnel loopback IPs)
  async function recordSiteVisit() {
    try {
      const res = await fetch('./api/visit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: window.location.pathname || '/' }),
      });
      if (!res.ok) return;
      const info = await res.json();
      if (info?.needsClientIp && info?.visitId) {
        const traceRes = await fetch('https://cloudflare.com/cdn-cgi/trace');
        if (!traceRes.ok) return;
        const traceText = await traceRes.text();
        const ipMatch = traceText.match(/^ip=(.+)$/m);
        const clientIp = ipMatch ? ipMatch[1].trim() : '';
        if (clientIp) {
          await fetch('./api/visit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              visitId: info.visitId,
              clientIp,
              path: window.location.pathname || '/',
            }),
          });
        }
      }
    } catch (_) {
      // Silently ignore on pure static hosts without /api/visit
    }
  }

  recordSiteVisit();

  // Initial live fetch + periodic 60s telemetry loop
  refreshTelemetry();
  setInterval(refreshTelemetry, POLL_INTERVAL_MS);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initObservatory);
  } else {
    initObservatory();
  }
}
