/**
 * @fileoverview Reactive State Controller, Centralized Declarative Renderer,
 * and Native HiDPI Oscilloscope Chart for the Bitcoin Thermodynamic Observatory.
 *
 * Architectural Rules:
 *   1. All dynamic DOM text updates for telemetry metrics flow exclusively
 *      through a single `render(metrics)` pass iterating over `[data-metric]`
 *      attributes.
 *   2. All textual formatting of those metrics happens inside
 *      `formatMetricsViewModel(calc, status, dict)` using locale-aware number
 *      formatters and template strings looked up on the active translation
 *      dictionary (see `js/i18n.js`).
 *   3. Static UI text (titles, labels, captions) is i18n-translated outside
 *      the metric render loop by `applyStaticTranslations()`.
 */

import {
  SI_CONSTANTS,
  SIMULATION_BOUNDS,
  clampSimulationParams,
  computeThermodynamics,
} from './physics.js?v=13';
import {
  fetchNetworkTelemetry,
  getCustomNodeUrl,
  setCustomNodeUrl,
  loadCachedTelemetry,
  loadSavedSimulationParams,
  saveSimulationParams,
} from './adapters.js?v=13';
import { renderQrSvg, lightningAddressToLnurl } from './qrcode.js?v=13';
import I18N, {
  loadDict,
  getCurrentLang,
  setCurrentLang,
  applyStaticTranslations,
  setLanguageLoading,
  t,
  DEFAULT_LANG,
} from './i18n.js?v=13';

// Depois de tudo carregado, inicializar i18n
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    I18N.init().catch(console.error);
  });
}

const LIGHTNING_DONATION_ADDRESS = 'sensualchime47@walletofsatoshi.com';
const POLL_INTERVAL_MS = 60_000;

/**
 * Minimal Portuguese fallback dictionary. Only the `fmt.*` subset is needed
 * here — this ensures `formatMetricsViewModel(calc, status)` (called without
 * a dict in Node by the AGENTS.md audit test) still produces valid strings
 * without ever hitting `fetch` or a browser-only API.
 *
 * In the browser, this fallback is still used only for the first render pass
 * (before the real JSON dict has loaded) and then superseded.
 */
const DEFAULT_PT_FMT = Object.freeze({
  _locale: 'pt-BR',
  'fmt.utc_placeholder': '--:--:-- UTC',
  'fmt.badge_live': 'TELEMETRY: LIVE',
  'fmt.badge_syncing': 'TELEMETRY: SYNCING...',
  'fmt.badge_initializing': 'TELEMETRY: INITIALIZING',
  'fmt.source_public': 'mempool.space (Public API)',
  'fmt.cache_prefix': 'CACHE ',
  'fmt.error_live_detail':
    'Falha na conexão ao vivo ({error}). Exibindo último estado válido salvo em localStorage.',
  'fmt.error_cached_fallback':
    'Operando sobre último estado válido salvo em localStorage.',
  'fmt.invalid_url': 'URL inválida.',
  'fmt.err_invalid_protocol': 'O endpoint deve utilizar protocolo http:// ou https://',
  'fmt.block_height': '#{height}',
  'fmt.halving_countdown': 'Época #{epoch} • {blocks} blocos p/ halving',
  'fmt.block_subsidy': '{subsidy} BTC / bloco',
  'fmt.daily_issuance': '{btc} BTC/dia (144 blocos)',
  'fmt.difficulty_t': '{value} T',
  'fmt.hashes_block': '{hashes} hashes/bloco',
  'fmt.epoch_progress_pct': '{pct}%',
  'fmt.epoch_retarget':
    'Est. ajuste: {sign}{pct}% ({remaining} blocos rest.)',
  'fmt.spot_usd': 'US$ {value}',
  'fmt.spot_brl': 'R$ {value}',
  'fmt.usdbrl_rate': 'US$ 1 = R$ {rate}',
  'fmt.sim_eff': '{eff} J/TH',
  'fmt.sim_cost_kwh': 'US$ {cost} / kWh',
  'fmt.sim_cost_mwh': 'US$ {cost} / MWh',
  'fmt.sim_impact_power': '{gw} GW ({itaipu}× Itaipu)',
  'fmt.sim_impact_block_gj': '{gj} GJ ({mwh} MWh)',
  'fmt.sim_impact_sat_j': '{joules} J / sat',
  'fmt.sim_impact_ratchet': '{mult}× vs. CPU/GPU',
  'fmt.sim_impact_cost_vs_spot': 'Custo US$ {cost} vs. Spot US$ {spot}',
  'fmt.sim_impact_margin': '{sign}{pct}% ({ratio}× piso)',
  'fmt.sim_impact_cost_usd': 'US$ {value} / BTC',
  'fmt.sim_impact_cost_brl': 'R$ {value} / BTC',
  'fmt.sim_impact_block_usd': 'US$ {value}',
  'fmt.sim_impact_attack_usd': 'US$ {value} / h',
  'fmt.chart_avg_hashrate': '{value} EH/s',
  'fmt.chart_peak_hashrate': '{value} EH/s',
  'fmt.chart_avg_power': '{value} GW',
  'fmt.chart_peak_power': '{value} GW',
  'fmt.net_hashrate_ehs': '{value} EH/s',
  'fmt.net_hashrate_sub': '{zh} ZH/s • Implicado por D: {ehs} EH/s',
  'fmt.net_power_gw': '{value} GW',
  'fmt.net_power_annual': '{twh} TWh/ano • {mw} MW contínuos',
  'fmt.thermal_gjs': '{value} GJ/s',
  'fmt.entropy_export': 'Ṡ = {mwk} MW/K (a 300 K) • {tjh} TJ/h',
  'fmt.itaipu_mult': '{value}× Itaipu',
  'fmt.itaipu_pct': '{value}% da potência nominal de 14,0 GW',
  'fmt.solar_cont': '{value} km²',
  'fmt.solar_peak': '{value} km² em pico solar STC (210 MWp/km² • CF 22%)',
  'fmt.block_energy_gj': '{value} GJ',
  'fmt.block_energy_mwh': '{value} MWh',
  'fmt.block_electric_usd': 'US$ {value} / bloco',
  'fmt.daily_energy_mwh': '{value} MWh/dia',
  'fmt.energy_per_btc_mwh': '{value} MWh / BTC',
  'fmt.energy_per_btc_gj': '{gj} GJ / BTC • {kwh} kWh / BTC',
  'fmt.energy_per_sat_j': '{value} J / sat',
  'fmt.energy_per_sat_equiv': '{kj} kJ ({wh} Wh) • ergue 1 t a {m} m',
  'fmt.marginal_cost_usd': 'US$ {value} / BTC',
  'fmt.marginal_cost_brl': 'R$ {value} / BTC',
  'fmt.price_to_floor': 'Spot = {value}× o piso elétrico',
  'fmt.price_floor_spread': '{sign}{pct}% frente ao custo marginal puro',
  'fmt.attack_power_gw': '{value} GW',
  'fmt.attack_energy_gwh': '{value} GWh',
  'fmt.attack_energy_sub': '{gj} GJ • US$ {usd} em eletricidade/h',
  'fmt.attack_asics': '{value} ASICs',
  'fmt.attack_asic_sub':
    '{mi} mi chassis de 3,5 kW (~{th} TH/s) • CAPEX ~US$ {capex} bi',
  'fmt.silicon_mult': '{value}×',
  'fmt.cloud_attack_gw': '{value} GW',
  'fmt.cloud_attack_sub':
    '{tw} TW — {mult}× toda a carga elétrica média da Terra ({earth} GW)',
  'fmt.energy_hash_pj': '{value} pJ',
  'fmt.landauer_ratio': '{value} × E_L',
  'fmt.landauer_orders':
    '{value} ordens acima de E_L = 2,87 × 10⁻²¹ J/bit (T = 300 K)',
  'fmt.joules_per_sat': '{value} J / sat',
  'fmt.joules_per_sat_sub': '{kj} kJ ({wh} Wh) • Custo físico por 10⁻⁸ BTC',
  'fmt.ai_tokens_per_sat': '~{value} tokens / sat',
  'fmt.ai_tokens_per_sat_sub':
    '~{pages} págs. de código/texto (faixa {min}–{max})',
  'fmt.ai_cost_ratio': '{value} ordens / sat',
  'fmt.ai_cost_ratio_sub':
    '{value} ordens / BTC ({tokens} tokens) • 1M tokens ≈ US$ {usd}',
  'fmt.fiat_hurdle_10y': '−{pct}% em {years} anos',
  'fmt.btc_vs_fiat_inflation':
    'Expansão Fiat 7,00% a.a. vs. Emissão BTC {pct}% a.a.',
  'fmt.pow_next_halving_floor':
    'Próx. Halving (2×): {mwh} MWh • US$ {usd} / BTC',
  'fmt.matrix_btc_j_sat': '{sats} J/sat ({mwh} MWh/BTC)',
  'fmt.matrix_btc_inflation':
    'emissão atual de {pct}% a.a. ({supply} BTC emitidos)',
  'fmt.donation_thermo_note':
    'Lastro atual: 1 sat = {joules} Joules • 1.000 sats ≈ {mj} MJ ({kwh} kWh) de prova física de trabalho.',
  'fmt.regime_surplus': 'SUPERÁVIT TERMODINÂMICO',
  'fmt.regime_equilibrium': 'FRONTEIRA DE EQUILÍBRIO',
  'fmt.regime_capitulation': 'ZONA DE CAPITULAÇÃO',
  'fmt.regime_unknown': 'AGUARDANDO COTAÇÃO',
  'fmt.btn_syncing': 'SINCRONIZANDO...',
  'fmt.chart_axis_eh': 'EH/s',
  'fmt.chart_axis_power': 'POTÊNCIA',
  'fmt.chart_itaipu_ref': 'REFERÊNCIA ITAIPU (14,0 GW)',
  'fmt.tooltip_date': 'DATA:',
  'fmt.tooltip_hashrate': 'HASHRATE:',
  'fmt.tooltip_power': 'POTÊNCIA ATIVA:',
  'fmt.tooltip_power_full': '{gw} GW ({gjs} GJ/s)',
  'fmt.date_locale': 'pt-BR',
  'fmt.qr_aria': 'QR Code Lightning ({mode}) para {address}',
  'header.btn_refresh': 'ATUALIZAR LEITURA',
  'donation.btn_copy': 'COPIAR ENDEREÇO',
  'donation.btn_copied': 'ENDEREÇO COPIADO ✓',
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
 * Locale-aware number formatter factory. Returns the four `Intl.NumberFormat`
 * instances used by the rest of the module. English locale swaps the decimal
 * separator (`.`) and grouping separator (`,`) for consistent typography.
 *
 * @param {string} locale
 */
function getFormatters(locale) {
  return {
    locale,
    int: new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }),
    dec1: new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }),
    dec2: new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
    dec3: new Intl.NumberFormat(locale, {
      minimumFractionDigits: 3,
      maximumFractionDigits: 3,
    }),
    dec4: new Intl.NumberFormat(locale, {
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
    }),
  };
}

/**
 * Formats a positive number in scientific notation `a.bc × 10ⁿ` using the
 * supplied locale's decimal separator.
 * @param {number} value
 * @param {number} [decimals=2]
 * @param {string} [locale='pt-BR']
 * @returns {string}
 */
export function formatScientific(value, decimals = 2, locale = 'pt-BR') {
  if (!Number.isFinite(value) || value === 0) return '0';
  const exp = Math.floor(Math.log10(Math.abs(value)));
  const mantissa = value / Math.pow(10, exp);
  const expStr = String(exp)
    .split('')
    .map((ch) => SUPERSCRIPTS[ch] || ch)
    .join('');
  const formattedMantissa = mantissa.toLocaleString(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${formattedMantissa} × 10${expStr}`;
}

function formatUtcTimestamp(ms, placeholder) {
  if (!Number.isFinite(ms) || ms <= 0) return placeholder;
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
 * Accepts an optional `dict` argument carrying both the translation strings
 * (template keys prefixed with `fmt.*`) and the target `_locale` used to build
 * `Intl.NumberFormat` instances. When omitted (e.g., the Node-based audit test
 * invoked with 2 args), falls back to the embedded `DEFAULT_PT_FMT`.
 *
 * @param {ReturnType<typeof computeThermodynamics>} calc
 * @param {object} [status]
 * @param {Record<string,string>} [dict]
 * @returns {Record<string, string>}
 */
export function formatMetricsViewModel(calc, status = {}, dict = DEFAULT_PT_FMT) {
  const { params, consensus, panel1, panel2, panel3, panel4, series } = calc;
  const locale = (dict && dict._locale) || 'pt-BR';
  const F = getFormatters(locale);

  const diffSign = consensus.difficultyChangePct >= 0 ? '+' : '';
  const spreadSign = panel2.priceFloorSpreadPct >= 0 ? '+' : '';

  const regimeKey = {
    SURPLUS: 'fmt.regime_surplus',
    EQUILIBRIUM: 'fmt.regime_equilibrium',
    CAPITULATION: 'fmt.regime_capitulation',
    UNKNOWN: 'fmt.regime_unknown',
  }[panel2.minerRegime] || 'fmt.regime_unknown';
  const regimeLabel = t(dict, regimeKey);

  const utcPlaceholder = t(dict, 'fmt.utc_placeholder');
  const subsidyFormatted = consensus.blockSubsidyBTC.toLocaleString(locale, {
    minimumFractionDigits: 3,
    maximumFractionDigits: 4,
  });

  return {
    // Header & Consensus Strip ------------------------------------------------
    telemetry_badge: status.badgeText || t(dict, 'fmt.badge_live'),
    telemetry_source: status.endpointLabel || t(dict, 'fmt.source_public'),
    telemetry_updated_at:
      status.mode === 'CACHED'
        ? `${t(dict, 'fmt.cache_prefix')}${formatUtcTimestamp(status.timestamp, utcPlaceholder)}`
        : formatUtcTimestamp(status.timestamp, utcPlaceholder),
    telemetry_error_detail: status.error
      ? t(dict, 'fmt.error_live_detail', {
          error: status.errorI18nKey
            ? t(dict, status.errorI18nKey)
            : status.error,
        })
      : t(dict, 'fmt.error_cached_fallback'),

    block_height: t(dict, 'fmt.block_height', {
      height: F.int.format(consensus.blockHeight),
    }),
    halving_countdown: t(dict, 'fmt.halving_countdown', {
      epoch: consensus.halvingEpoch + 1,
      blocks: F.int.format(consensus.blocksUntilHalving),
    }),
    block_subsidy_btc: t(dict, 'fmt.block_subsidy', { subsidy: subsidyFormatted }),
    daily_issuance_btc: t(dict, 'fmt.daily_issuance', {
      btc: F.dec2.format(consensus.dailyIssuanceBTC),
    }),
    difficulty_trillions: t(dict, 'fmt.difficulty_t', {
      value: F.dec2.format(consensus.difficultyTrillions),
    }),
    expected_hashes_block: t(dict, 'fmt.hashes_block', {
      hashes: formatScientific(consensus.expectedHashesPerBlock, 2, locale),
    }),
    epoch_progress_pct: t(dict, 'fmt.epoch_progress_pct', {
      pct: F.dec1.format(consensus.difficultyProgressPct),
    }),
    epoch_retarget_est: t(dict, 'fmt.epoch_retarget', {
      sign: diffSign,
      pct: F.dec2.format(consensus.difficultyChangePct),
      remaining: F.int.format(consensus.remainingBlocks),
    }),
    spot_price_usd: t(dict, 'fmt.spot_usd', {
      value: F.int.format(panel2.spotPriceUSD),
    }),
    spot_price_brl: t(dict, 'fmt.spot_brl', {
      value: F.int.format(panel2.spotPriceBRL),
    }),
    usd_brl_rate: t(dict, 'fmt.usdbrl_rate', {
      rate: F.dec2.format(panel2.usdBrlRate),
    }),

    // Section A: Interactive Controls & In-Card Live Impact Visors ------------
    sim_efficiency_jth: t(dict, 'fmt.sim_eff', {
      eff: F.dec1.format(params.efficiencyJTH),
    }),
    sim_electricity_kwh: t(dict, 'fmt.sim_cost_kwh', {
      cost: F.dec3.format(params.electricityCostKWh),
    }),
    sim_electricity_mwh: t(dict, 'fmt.sim_cost_mwh', {
      cost: F.dec2.format(params.electricityCostKWh * 1000),
    }),

    sim_impact_power: t(dict, 'fmt.sim_impact_power', {
      gw: F.dec2.format(panel1.networkPowerGW),
      itaipu: F.dec2.format(panel1.itaipuMultiple),
    }),
    sim_impact_block_gj: t(dict, 'fmt.sim_impact_block_gj', {
      gj: F.dec1.format(panel2.blockEnergyGJ),
      mwh: F.int.format(panel2.blockEnergyMWh),
    }),
    sim_impact_sat_j: t(dict, 'fmt.sim_impact_sat_j', {
      joules: F.int.format(panel2.energyPerSatJ),
    }),
    sim_impact_ratchet: t(dict, 'fmt.sim_impact_ratchet', {
      mult: F.int.format(panel3.siliconMultiplier),
    }),

    sim_impact_regime: regimeLabel,
    sim_impact_cost_vs_spot: t(dict, 'fmt.sim_impact_cost_vs_spot', {
      cost: F.int.format(panel2.marginalCostUSD),
      spot: F.int.format(panel2.spotPriceUSD),
    }),
    sim_impact_margin: t(dict, 'fmt.sim_impact_margin', {
      sign: spreadSign,
      pct: F.dec1.format(panel2.priceFloorSpreadPct),
      ratio: F.dec2.format(panel2.priceToFloorRatio),
    }),
    sim_impact_cost_usd: t(dict, 'fmt.sim_impact_cost_usd', {
      value: F.int.format(panel2.marginalCostUSD),
    }),
    sim_impact_cost_brl: t(dict, 'fmt.sim_impact_cost_brl', {
      value: F.int.format(panel2.marginalCostBRL),
    }),
    sim_impact_block_usd: t(dict, 'fmt.sim_impact_block_usd', {
      value: F.int.format(panel2.blockElectricCostUSD),
    }),
    sim_impact_attack_usd: t(dict, 'fmt.sim_impact_attack_usd', {
      value: F.int.format(panel3.attack1hElectricityUSD),
    }),

    // 30-Day Oscilloscope Legend ----------------------------------------------
    chart_avg_hashrate: t(dict, 'fmt.chart_avg_hashrate', {
      value: F.dec1.format(series.avgHashEHs),
    }),
    chart_peak_hashrate: t(dict, 'fmt.chart_peak_hashrate', {
      value: F.dec1.format(series.maxHashEHs),
    }),
    chart_avg_power_gw: t(dict, 'fmt.chart_avg_power', {
      value: F.dec2.format(series.avgPowerGW),
    }),
    chart_peak_power_gw: t(dict, 'fmt.chart_peak_power', {
      value: F.dec2.format(series.maxPowerGW),
    }),

    // Panel 1: Instantaneous Power & 1st/2nd Law ------------------------------
    network_hashrate_ehs: t(dict, 'fmt.net_hashrate_ehs', {
      value: F.dec2.format(panel1.hashrateEHs),
    }),
    network_hashrate_sub: t(dict, 'fmt.net_hashrate_sub', {
      zh: F.dec3.format(panel1.hashrateZHs),
      ehs: F.dec1.format(panel1.impliedHashrateEHs),
    }),
    network_power_gw: t(dict, 'fmt.net_power_gw', {
      value: F.dec2.format(panel1.networkPowerGW),
    }),
    network_power_annual_twh: t(dict, 'fmt.net_power_annual', {
      twh: F.dec1.format(panel1.annualEnergyTWh),
      mw: F.int.format(panel1.networkPowerMW),
    }),
    thermal_dissipation_gjs: t(dict, 'fmt.thermal_gjs', {
      value: F.dec2.format(panel1.thermalDissipationGJs),
    }),
    entropy_export_rate: t(dict, 'fmt.entropy_export', {
      mwk: F.dec2.format(panel1.entropyExportMWPerK),
      tjh: F.dec1.format(panel1.thermalDissipationTJh),
    }),
    itaipu_multiple: t(dict, 'fmt.itaipu_mult', {
      value: F.dec2.format(panel1.itaipuMultiple),
    }),
    itaipu_percent: t(dict, 'fmt.itaipu_pct', {
      value: F.dec1.format(panel1.itaipuPercent),
    }),
    solar_area_continuous_km2: t(dict, 'fmt.solar_cont', {
      value: F.dec1.format(panel1.solarAreaContinuousKm2),
    }),
    solar_area_peak_km2: t(dict, 'fmt.solar_peak', {
      value: F.dec1.format(panel1.solarAreaPeakKm2),
    }),

    // Panel 2: Thermodynamic Monetary Backing ---------------------------------
    block_energy_gj: t(dict, 'fmt.block_energy_gj', {
      value: F.dec1.format(panel2.blockEnergyGJ),
    }),
    block_energy_mwh: t(dict, 'fmt.block_energy_mwh', {
      value: F.dec2.format(panel2.blockEnergyMWh),
    }),
    block_electric_cost_usd: t(dict, 'fmt.block_electric_usd', {
      value: F.int.format(panel2.blockElectricCostUSD),
    }),
    daily_energy_mwh: t(dict, 'fmt.daily_energy_mwh', {
      value: F.int.format(panel2.dailyEnergyMWh),
    }),
    energy_per_btc_mwh: t(dict, 'fmt.energy_per_btc_mwh', {
      value: F.dec2.format(panel2.energyPerBTCMWh),
    }),
    energy_per_btc_gj: t(dict, 'fmt.energy_per_btc_gj', {
      gj: F.dec1.format(panel2.energyPerBTCGJ),
      kwh: F.int.format(panel2.energyPerBTCKWh),
    }),
    energy_per_sat_j: t(dict, 'fmt.energy_per_sat_j', {
      value: F.int.format(panel2.energyPerSatJ),
    }),
    energy_per_sat_equiv: t(dict, 'fmt.energy_per_sat_equiv', {
      kj: F.dec2.format(panel2.energyPerSatKJ),
      wh: F.dec2.format(panel2.energyPerSatWh),
      m: F.dec2.format(panel2.satLiftMeters1Ton),
    }),
    miner_regime_label: regimeLabel,
    marginal_cost_usd: t(dict, 'fmt.marginal_cost_usd', {
      value: F.int.format(panel2.marginalCostUSD),
    }),
    marginal_cost_brl: t(dict, 'fmt.marginal_cost_brl', {
      value: F.int.format(panel2.marginalCostBRL),
    }),
    price_to_floor_ratio: t(dict, 'fmt.price_to_floor', {
      value: F.dec2.format(panel2.priceToFloorRatio),
    }),
    price_floor_spread: t(dict, 'fmt.price_floor_spread', {
      sign: spreadSign,
      pct: F.dec1.format(panel2.priceFloorSpreadPct),
    }),

    // Panel 3: Thermodynamic Wall & Cyber Defense -----------------------------
    attack_1h_power_gw: t(dict, 'fmt.attack_power_gw', {
      value: F.dec2.format(panel3.attack1hPowerGW),
    }),
    attack_1h_energy_gwh: t(dict, 'fmt.attack_energy_gwh', {
      value: F.dec2.format(panel3.attack1hEnergyGWh),
    }),
    attack_1h_energy_sub: t(dict, 'fmt.attack_energy_sub', {
      gj: F.int.format(panel3.attack1hEnergyGJ),
      usd: F.int.format(panel3.attack1hElectricityUSD),
    }),
    attack_1h_asic_units: t(dict, 'fmt.attack_asics', {
      value: F.int.format(panel3.attack1hAsicUnits),
    }),
    attack_1h_asic_sub: t(dict, 'fmt.attack_asic_sub', {
      mi: F.dec2.format(panel3.attack1hAsicMillions),
      th: F.dec1.format(panel3.attack1hUnitHashTHs),
      capex: F.dec1.format(panel3.attack1hHardwareCapexBillionsUSD),
    }),
    silicon_multiplier: t(dict, 'fmt.silicon_mult', {
      value: F.int.format(panel3.siliconMultiplier),
    }),
    cloud_attack_power_gw: t(dict, 'fmt.cloud_attack_gw', {
      value: F.int.format(panel3.cloudAttackPowerGW),
    }),
    cloud_attack_sub: t(dict, 'fmt.cloud_attack_sub', {
      tw: F.dec2.format(panel3.cloudAttackPowerTW),
      mult: F.dec1.format(panel3.cloudVsEarthMultiple),
      earth: F.int.format(SI_CONSTANTS.EARTH_MEAN_ELECTRIC_LOAD_GW),
    }),
    energy_per_hash_pj: t(dict, 'fmt.energy_hash_pj', {
      value: F.dec2.format(panel3.energyPerHashPJ),
    }),
    landauer_ratio: t(dict, 'fmt.landauer_ratio', {
      value: formatScientific(panel3.landauerRatio, 2, locale),
    }),
    landauer_orders: t(dict, 'fmt.landauer_orders', {
      value: F.dec2.format(panel3.landauerOrdersOfMagnitude),
    }),

    // Panel 4: Computational Abundance (AI) vs. Thermodynamic Scarcity (PoW)
    joules_per_sat: t(dict, 'fmt.joules_per_sat', {
      value: F.int.format(panel4.joulesPerSat),
    }),
    joules_per_sat_sub: t(dict, 'fmt.joules_per_sat_sub', {
      kj: F.dec2.format(panel2.energyPerSatKJ),
      wh: F.dec2.format(panel2.energyPerSatWh),
    }),
    ai_tokens_per_sat: t(dict, 'fmt.ai_tokens_per_sat', {
      value: F.int.format(panel4.aiTokensPerSat),
    }),
    ai_tokens_per_sat_sub: t(dict, 'fmt.ai_tokens_per_sat_sub', {
      pages: F.int.format(panel4.aiPagesPerSat),
      min: F.int.format(panel4.aiTokensPerSatMin),
      max: F.int.format(panel4.aiTokensPerSatMax),
    }),
    ai_compute_cost_ratio: t(dict, 'fmt.ai_cost_ratio', {
      value: F.dec2.format(panel4.satOrdersOfMagnitude),
    }),
    ai_compute_cost_ratio_sub: t(dict, 'fmt.ai_cost_ratio_sub', {
      value: F.dec2.format(panel4.btcOrdersOfMagnitude),
      tokens: formatScientific(panel4.aiTokensPerBTC, 2, locale),
      usd: F.dec4.format(panel4.ai1mTokensCostUSD),
    }),
    fiat_hurdle_10y: t(dict, 'fmt.fiat_hurdle_10y', {
      pct: F.dec1.format(panel4.hurdle10y.purchasingPowerLossPct),
      years: panel4.hurdle10y.years,
    }),
    btc_vs_fiat_inflation: t(dict, 'fmt.btc_vs_fiat_inflation', {
      pct: F.dec2.format(panel4.btcAnnualInflationPct),
    }),
    pow_next_halving_floor: t(dict, 'fmt.pow_next_halving_floor', {
      mwh: F.int.format(panel4.halvingSteps[1].energyMWh),
      usd: F.int.format(panel4.halvingSteps[1].floorUSD),
    }),

    // SVG Halving Staircase Labels (compact fit within 166px steps) -----------
    svg_step0_label: formatSvgStepLabel(panel4.halvingSteps[0], F),
    svg_step1_label: formatSvgStepLabel(panel4.halvingSteps[1], F),
    svg_step2_label: formatSvgStepLabel(panel4.halvingSteps[2], F),
    svg_step3_label: formatSvgStepLabel(panel4.halvingSteps[3], F),

    // Property Matrix Live Anchors --------------------------------------------
    matrix_btc_j_sat: t(dict, 'fmt.matrix_btc_j_sat', {
      sats: F.int.format(panel4.joulesPerSat),
      mwh: F.int.format(panel2.energyPerBTCMWh),
    }),
    matrix_btc_inflation: t(dict, 'fmt.matrix_btc_inflation', {
      pct: F.dec2.format(panel4.btcAnnualInflationPct),
      supply: F.int.format(panel4.circulatingSupplyBTC),
    }),

    // Lightning Network Donation Thermodynamic Equivalence --------------------
    donation_thermodynamic_note: t(dict, 'fmt.donation_thermo_note', {
      joules: F.int.format(panel2.energyPerSatJ),
      mj: F.dec2.format((panel2.energyPerSatJ * 1000) / 1e6),
      kwh: F.dec2.format((panel2.energyPerSatWh * 1000) / 1000),
    }),
  };
}

function formatSvgStepLabel(stepObj, F) {
  if (!stepObj) return '';
  const mwh = F.int.format(stepObj.energyMWh);
  const usd = stepObj.floorUSD;
  const usdCompact =
    usd >= 1_000_000
      ? `$${F.dec2.format(usd / 1_000_000)}M`
      : usd >= 100_000
        ? `$${F.int.format(usd / 1000)}k`
        : `$${F.dec1.format(usd / 1000)}k`;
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
    this.dict = DEFAULT_PT_FMT;
    this.locale = 'pt-BR';
    this.formatters = getFormatters(this.locale);

    this.bindEvents();
  }

  setDict(dict) {
    this.dict = dict || DEFAULT_PT_FMT;
    this.locale = (this.dict && this.dict._locale) || 'pt-BR';
    this.formatters = getFormatters(this.locale);
    this.draw();
    if (this.hoverIndex >= 0 && this.tooltip && !this.tooltip.hidden) {
      const rect = this.canvas.getBoundingClientRect();
      this.updateTooltip(this.hoverIndex, rect.width);
    }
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
    const dateStr = new Date(pt.timestamp).toLocaleDateString(this.locale, {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'UTC',
    });
    const F = this.formatters;
    const powerFull = t(this.dict, 'fmt.tooltip_power_full', {
      gw: F.dec2.format(pt.powerGW),
      gjs: F.dec2.format(pt.thermalGJs),
    });

    this.tooltip.innerHTML =
      `<div><strong>${t(this.dict, 'fmt.tooltip_date')}</strong> ${dateStr} (UTC)</div>` +
      `<div><strong>${t(this.dict, 'fmt.tooltip_hashrate')}</strong> ${F.dec2.format(pt.hashrateEHs)} EH/s</div>` +
      `<div><strong>${t(this.dict, 'fmt.tooltip_power')}</strong> ${powerFull}</div>`;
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
    ctx.fillText(t(this.dict, 'fmt.chart_axis_eh'), 8, padT - 6);
    ctx.fillStyle = '#9a3412';
    ctx.textAlign = 'right';
    ctx.fillText(t(this.dict, 'fmt.chart_axis_power'), width - 8, padT - 6);

    // 2. X-Axis Date Ticks
    ctx.fillStyle = '#686c76';
    ctx.textAlign = 'center';
    const xTicks = 5;
    for (let t_ = 0; t_ <= xTicks; t_++) {
      const idx = Math.round((t_ / xTicks) * (n - 1));
      const x = xOf(idx);
      const label = new Date(pts[idx].timestamp).toLocaleDateString(this.locale, {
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
      ctx.fillText(t(this.dict, 'fmt.chart_itaipu_ref'), padL + 6, yItaipu - 5);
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
    lang: getCurrentLang(),
    dict: DEFAULT_PT_FMT,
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
    const viewModel = formatMetricsViewModel(calc, state.status, state.dict);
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

  // Language Switching Infrastructure --------------------------------------
  function updateLangSelectorActive(lang) {
    document.querySelectorAll('[data-lang]').forEach((btn) => {
      const isSelected = btn.getAttribute('data-lang') === lang;
      btn.classList.toggle('active', isSelected);
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    });
  }

  async function applyLanguage(lang) {
    setLanguageLoading(true);
    try {
      const dict = await loadDict(lang);
      state.lang = setCurrentLang(lang);
      state.dict = { ...DEFAULT_PT_FMT, ...dict };
      applyStaticTranslations(dict);
      if (oscilloscope) oscilloscope.setDict(state.dict);
      updateLangSelectorActive(state.lang);
      // Refresh dynamic UI strings that are set programmatically by JS
      if (btnRefresh && !btnRefresh.disabled) {
        const refreshLabel = dict['header.btn_refresh'] || dict.btn_refresh;
        if (refreshLabel) btnRefresh.textContent = refreshLabel;
      }
      if (btnCopyLightning && !btnCopyLightning.classList.contains('is-copied')) {
        const copyLabel = dict['donation.btn_copy'];
        if (copyLabel) btnCopyLightning.textContent = copyLabel;
      }
      if (typeof updateLightningQr === 'function') {
        updateLightningQr(currentQrMode);
      }
      recomputeAndRender();
    } catch (err) {
      console.warn('[i18n] Failed to load dictionary for', lang, err);
    } finally {
      setLanguageLoading(false);
    }
  }

  // Initial language load: applies static translations + re-renders metrics
  applyLanguage(state.lang);

  // Language selector buttons
  document.querySelectorAll('[data-lang]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const lang = btn.getAttribute('data-lang');
      if (lang && lang !== state.lang) {
        applyLanguage(lang);
      }
    });
  });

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
      btnRefresh.textContent = t(state.dict, 'fmt.btn_syncing');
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
        btnRefresh.textContent = t(state.dict, 'header.btn_refresh');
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
            err && typeof err === 'object' && err.i18nKey && state.dict[err.i18nKey]
              ? t(state.dict, err.i18nKey)
              : err instanceof Error
                ? err.message
                : t(state.dict, 'fmt.invalid_url');
          nodeFeedback.hidden = false;
        }
      }
    });
  }

  // Lightning Donation QR Code (<svg>) & One-Click Copy
  const qrContainer = document.getElementById('lightning-qr-svg');
  const btnCopyLightning = document.getElementById('btn-copy-lightning');
  const linkOpenLightning = document.getElementById('link-open-lightning');

  let currentQrMode = 'lud16';

  function updateLightningQr(mode = 'lud16') {
    currentQrMode = mode;
    if (!qrContainer) return;
    const payload =
      mode === 'lnurl'
        ? `LIGHTNING:${lightningAddressToLnurl(LIGHTNING_DONATION_ADDRESS)}`
        : `lightning:${LIGHTNING_DONATION_ADDRESS}`;
    qrContainer.innerHTML = renderQrSvg(payload, {
      ariaLabel: t(state.dict, 'fmt.qr_aria', {
        mode: mode.toUpperCase(),
        address: LIGHTNING_DONATION_ADDRESS,
      }),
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
        btnCopyLightning.textContent = t(state.dict, 'donation.btn_copied');
        btnCopyLightning.classList.add('is-copied');
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          btnCopyLightning.textContent = t(state.dict, 'donation.btn_copy');
          btnCopyLightning.classList.remove('is-copied');
        }, 2200);
      }
    });
  }

  // Resolve the /api/visit endpoint. On the Cloudflare Pages production domain
  // the static site has no backend, so we must POST cross-origin to the staging
  // server exposed via the Diode public gateway (NGINX already whitelists this
  // Origin for CORS on /api/*). Everywhere else (localhost, 127.0.0.1, the
  // Diode preview URL itself, or any same-origin deployment of server.mjs) we
  // keep the relative path so the beacon continues to work same-origin.
  //
  // This resolution is browser-only and MUST stay inside initObservatory() so
  // `window` is never touched at module load time — the AGENTS.md §5 audit
  // imports js/main.js in Node to call formatMetricsViewModel().
  const PRODUCTION_HOSTS = new Set([
    'bitcoin.thermometron.site',
    'www.bitcoin.thermometron.site',
  ]);
  const STAGING_API_BASE =
    'https://0x8458c4d9d3b3c514f02b72bc294d6f7d7d73ede3.diode.link';
  const VISIT_ENDPOINT = PRODUCTION_HOSTS.has(window.location.hostname)
    ? `${STAGING_API_BASE}/api/visit`
    : './api/visit';

  // Silent VPS Visit Beacon (captures cached reloads & upgrades P2P tunnel loopback IPs).
  // In production the TCP source IP observed by server.mjs is the Cloudflare /
  // Diode edge, which looks loopback/private to the server, so the server will
  // respond `needsClientIp: true` and we upgrade using cloudflare.com's public
  // /cdn-cgi/trace (which sets Access-Control-Allow-Origin: *).
  async function recordSiteVisit() {
    try {
      const res = await fetch(VISIT_ENDPOINT, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: window.location.pathname || '/' }),
      });
      if (!res.ok) return;
      const info = await res.json();
      if (info?.needsClientIp && info?.visitId) {
        const traceRes = await fetch('https://cloudflare.com/cdn-cgi/trace', {
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
        });
        if (!traceRes.ok) return;
        const traceText = await traceRes.text();
        const ipMatch = traceText.match(/^ip=(.+)$/m);
        const clientIp = ipMatch ? ipMatch[1].trim() : '';
        if (clientIp) {
          await fetch(VISIT_ENDPOINT, {
            method: 'POST',
            mode: 'cors',
            credentials: 'omit',
            cache: 'no-store',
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
      // Silently ignore on pure static hosts without /api/visit, on offline
      // tunnels, or when ad-blockers/privacy extensions block the beacon.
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
