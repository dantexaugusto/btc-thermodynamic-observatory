/**
 * @fileoverview Pure Computational Physics Engine for Bitcoin Proof-of-Work Telemetry.
 *
 * Strictly pure, deterministic functions operating in explicit International System (SI)
 * units. Zero DOM, network, or storage side effects.
 *
 * Core Thermodynamic Identities:
 *   - 1 TH/s = 10^12 H/s; 1 EH/s = 10^18 H/s; 1 ZH/s = 10^21 H/s
 *   - P [W]  = H [TH/s] * eta [J/TH]  (since 1 (H/s) * (J/H) = 1 J/s = 1 W)
 *   - 1st Law steady-state CMOS: dU = 0, W_shaft = 0 => Q_dot [J/s] = P_elec [W]
 *   - 2nd Law entropy export: S_dot [W/K] = Q_dot [W] / T_ambient [K]
 *   - Landauer minimum bit erasure energy: E_L = k_B * T * ln(2)
 */

export const SI_CONSTANTS = Object.freeze({
  // Fundamental Physical Constants (2019 SI exact redefinition)
  BOLTZMANN_J_PER_K: 1.380649e-23,
  AMBIENT_TEMP_K: 300.0,
  LANDAUER_LIMIT_J: 1.380649e-23 * 300.0 * Math.LN2, // ~2.870996e-21 J/bit
  STANDARD_GRAVITY_M_S2: 9.80665,

  // SI Multipliers & Energy Conversions
  TH_IN_HS: 1e12,
  PH_IN_HS: 1e15,
  EH_IN_HS: 1e18,
  ZH_IN_HS: 1e21,
  MW_IN_W: 1e6,
  GW_IN_W: 1e9,
  TW_IN_W: 1e12,
  GJ_IN_J: 1e9,
  TJ_IN_J: 1e12,
  JOULES_PER_KWH: 3.6e6,
  JOULES_PER_MWH: 3.6e9,
  JOULES_PER_GWH: 3.6e12,
  HOURS_PER_YEAR: 8760,

  // Real-World Infrastructure Benchmarks
  ITAIPU_NAMEPLATE_GW: 14.0,
  // Industrial monocrystalline PV: 1000 W/m^2 STC * 21% module eff. = 210 MWp/km^2 peak;
  // multiplied by 22% global utility capacity factor => 46.2 MW/km^2 continuous 24/7 mean.
  SOLAR_PV_PEAK_MW_PER_KM2: 210.0,
  SOLAR_PV_CONTINUOUS_MW_PER_KM2: 46.2,
  EARTH_MEAN_ELECTRIC_LOAD_GW: 3300.0,

  // Silicon Asymmetry & Hardware Reference Envelopes
  // General-purpose datacenter CPU/GPU SHA-256d efficiency (~370 W server @ ~0.01 TH/s = 37,000 J/TH),
  // yielding an exact 2,000x efficiency asymmetry against a 18.5 J/TH ASIC fleet.
  DATACENTER_GENERIC_J_PER_TH: 37000.0,
  ASIC_CHASSIS_POWER_W: 3500.0, // Standard ~3.5 kW industrial air/hydro ASIC slot (e.g., S21 class)
  ASIC_CAPEX_USD_PER_TH: 16.5,  // Reference industrial market CAPEX per TH/s

  // AI Inference vs. Thermodynamic Scarcity & Monetary Hurdle Constants
  AI_LLM_JOULES_PER_TOKEN: 0.5, // Modern accelerator batch inference midpoint (0.3 - 1.0 J/token)
  AI_LLM_JOULES_MIN: 0.3,
  AI_LLM_JOULES_MAX: 1.0,
  AI_TOKENS_PER_PAGE: 350,
  FIAT_HURDLE_RATE_ANNUAL: 0.07, // 7.0% p.a. global fiat monetary expansion benchmark
  HURDLE_HORIZON_YEARS: 10,

  // Bitcoin Consensus Constants
  TWO_POW_32: 4294967296,
  TARGET_BLOCK_TIME_S: 600,
  BLOCKS_PER_DAY: 144,
  SECONDS_PER_DAY: 86400,
  HALVING_INTERVAL_BLOCKS: 210000,
  DIFFICULTY_EPOCH_BLOCKS: 2016,
  SATS_PER_BTC: 100000000,
  INITIAL_SUBSIDY_SATS: 5000000000n,
});

export const SIMULATION_BOUNDS = Object.freeze({
  efficiencyJTH: Object.freeze({
    min: 13.0,
    max: 30.0,
    step: 0.1,
    default: 18.5,
  }),
  electricityCostKWh: Object.freeze({
    min: 0.01,
    max: 0.12,
    step: 0.001,
    default: 0.045,
  }),
});

/**
 * Clamps a numeric value into [min, max], returning fallback if non-finite.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Sanitizes interactive simulation parameters within physical bounds.
 * @param {Partial<{efficiencyJTH: number, electricityCostKWh: number}>} [params]
 * @returns {{efficiencyJTH: number, electricityCostKWh: number}}
 */
export function clampSimulationParams(params = {}) {
  return {
    efficiencyJTH: clampNumber(
      params.efficiencyJTH,
      SIMULATION_BOUNDS.efficiencyJTH.min,
      SIMULATION_BOUNDS.efficiencyJTH.max,
      SIMULATION_BOUNDS.efficiencyJTH.default
    ),
    electricityCostKWh: clampNumber(
      params.electricityCostKWh,
      SIMULATION_BOUNDS.electricityCostKWh.min,
      SIMULATION_BOUNDS.electricityCostKWh.max,
      SIMULATION_BOUNDS.electricityCostKWh.default
    ),
  };
}

/**
 * Exact Bitcoin Core GetBlockSubsidy implementation in satoshis using integer bit shifts.
 * @param {number} blockHeight
 * @returns {number} Subsidy in satoshis
 */
export function getBlockSubsidySats(blockHeight) {
  const safeHeight = Math.max(0, Math.floor(Number(blockHeight) || 0));
  const halvings = Math.floor(safeHeight / SI_CONSTANTS.HALVING_INTERVAL_BLOCKS);
  if (halvings >= 64) return 0;
  return Number(SI_CONSTANTS.INITIAL_SUBSIDY_SATS >> BigInt(halvings));
}

/**
 * Returns the block subsidy in BTC for a given block height.
 * @param {number} blockHeight
 * @returns {number} Subsidy in BTC
 */
export function getBlockSubsidyBTC(blockHeight) {
  return getBlockSubsidySats(blockHeight) / SI_CONSTANTS.SATS_PER_BTC;
}

/**
 * Computes exact programmatic Bitcoin supply issued from Genesis (block 0) up to `blockHeight`.
 * @param {number} blockHeight
 * @returns {number} Circulating programmatic supply in BTC
 */
export function getCirculatingSupplyBTC(blockHeight) {
  const safeHeight = Math.max(0, Math.floor(Number(blockHeight) || 0));
  const currentEpoch = Math.floor(safeHeight / SI_CONSTANTS.HALVING_INTERVAL_BLOCKS);
  let totalSats = 0n;

  for (let epoch = 0; epoch < Math.min(currentEpoch, 64); epoch++) {
    const sub = SI_CONSTANTS.INITIAL_SUBSIDY_SATS >> BigInt(epoch);
    totalSats += sub * BigInt(SI_CONSTANTS.HALVING_INTERVAL_BLOCKS);
  }
  if (currentEpoch < 64) {
    const blocksInCurrentEpoch =
      (safeHeight % SI_CONSTANTS.HALVING_INTERVAL_BLOCKS) + 1;
    const currentSub = SI_CONSTANTS.INITIAL_SUBSIDY_SATS >> BigInt(currentEpoch);
    totalSats += currentSub * BigInt(blocksInCurrentEpoch);
  }

  return Number(totalSats) / SI_CONSTANTS.SATS_PER_BTC;
}

/**
 * Computes fiat purchasing-power erosion under an annual monetary hurdle rate.
 * PP(t) = 1 / (1 + r)^t
 * @param {number} [years=10]
 * @param {number} [annualRate=0.07]
 */
export function computeMonetaryHurdle(
  years = SI_CONSTANTS.HURDLE_HORIZON_YEARS,
  annualRate = SI_CONSTANTS.FIAT_HURDLE_RATE_ANNUAL
) {
  const safeYears = Math.max(0, Number(years) || 0);
  const r = Math.max(0, Number(annualRate) || 0);
  const retention = 1 / Math.pow(1 + r, safeYears);
  return {
    years: safeYears,
    annualRatePct: r * 100,
    purchasingPowerRemainingPct: retention * 100,
    purchasingPowerLossPct: (1 - retention) * 100,
    nominalCostMultiplier: Math.pow(1 + r, safeYears),
  };
}

/**
 * Pure calculator contrasting AI LLM inference deflation (C_info -> 0) and fiat
 * monetary dilution against Bitcoin's incompressible Proof-of-Work floor.
 */
export function computeAiVsPowMetrics({
  blockHeight = 0,
  dailyIssuanceBTC = 450,
  energyPerSatJ = 0,
  energyPerBTCMWh = 0,
  marginalCostUSD = 0,
  electricityCostKWh = 0.045,
}) {
  const aiJoulesPerToken = SI_CONSTANTS.AI_LLM_JOULES_PER_TOKEN;
  const aiTokensPerSat =
    energyPerSatJ > 0 ? energyPerSatJ / aiJoulesPerToken : 0;
  const aiTokensPerSatMin =
    energyPerSatJ > 0 ? energyPerSatJ / SI_CONSTANTS.AI_LLM_JOULES_MAX : 0;
  const aiTokensPerSatMax =
    energyPerSatJ > 0 ? energyPerSatJ / SI_CONSTANTS.AI_LLM_JOULES_MIN : 0;
  const aiPagesPerSat = aiTokensPerSat / SI_CONSTANTS.AI_TOKENS_PER_PAGE;
  const aiTokensPerBTC = aiTokensPerSat * SI_CONSTANTS.SATS_PER_BTC;

  // Orders of magnitude separating 1 satoshi (and 1 BTC) from 1 synthetic LLM token
  const satOrdersOfMagnitude =
    aiTokensPerSat > 0 ? Math.log10(aiTokensPerSat) : 0;
  const btcOrdersOfMagnitude =
    aiTokensPerBTC > 0 ? Math.log10(aiTokensPerBTC) : 0;

  // Pure electricity cost of 1,000,000 LLM tokens vs. 1 BTC
  const ai1mTokensKWh =
    (1_000_000 * aiJoulesPerToken) / SI_CONSTANTS.JOULES_PER_KWH;
  const ai1mTokensCostUSD = ai1mTokensKWh * electricityCostKWh;

  // Monetary Hurdle Rate (7% p.a. over 10 years) vs. Bitcoin programmatic issuance
  const hurdle10y = computeMonetaryHurdle(
    SI_CONSTANTS.HURDLE_HORIZON_YEARS,
    SI_CONSTANTS.FIAT_HURDLE_RATE_ANNUAL
  );
  const circulatingSupplyBTC = getCirculatingSupplyBTC(blockHeight);
  const annualIssuanceBTC = dailyIssuanceBTC * 365.25;
  const btcAnnualInflationPct =
    circulatingSupplyBTC > 0
      ? (annualIssuanceBTC / circulatingSupplyBTC) * 100
      : 0;

  // Halving Step-Function Staircase (for constant hashrate H & efficiency eta,
  // energy and USD floor per BTC double every 210,000 blocks)
  const halvingSteps = [
    { step: 0, multiplier: 1, energyMWh: energyPerBTCMWh, floorUSD: marginalCostUSD },
    { step: 1, multiplier: 2, energyMWh: energyPerBTCMWh * 2, floorUSD: marginalCostUSD * 2 },
    { step: 2, multiplier: 4, energyMWh: energyPerBTCMWh * 4, floorUSD: marginalCostUSD * 4 },
    { step: 3, multiplier: 8, energyMWh: energyPerBTCMWh * 8, floorUSD: marginalCostUSD * 8 },
  ];

  return {
    joulesPerSat: energyPerSatJ,
    aiJoulesPerToken,
    aiTokensPerSat,
    aiTokensPerSatMin,
    aiTokensPerSatMax,
    aiPagesPerSat,
    aiTokensPerBTC,
    satOrdersOfMagnitude,
    btcOrdersOfMagnitude,
    ai1mTokensCostUSD,
    hurdle10y,
    circulatingSupplyBTC,
    btcAnnualInflationPct,
    halvingSteps,
  };
}

/**
 * Derives equilibrium network hashrate (H/s) implied by difficulty D and block interval.
 * E[hashes/block] = D * 2^32  =>  H = (D * 2^32) / t_block
 * @param {number} difficulty
 * @param {number} [blockTimeSeconds=600]
 * @returns {number} Implied hashrate in H/s
 */
export function deriveImpliedHashrateHs(
  difficulty,
  blockTimeSeconds = SI_CONSTANTS.TARGET_BLOCK_TIME_S
) {
  const diff = Math.max(0, Number(difficulty) || 0);
  const dt = blockTimeSeconds > 0 ? blockTimeSeconds : SI_CONSTANTS.TARGET_BLOCK_TIME_S;
  return (diff * SI_CONSTANTS.TWO_POW_32) / dt;
}

/**
 * Transforms raw historical hashrate samples into coupled Hashrate (EH/s) & Power (GW) series.
 * @param {Array<{timestamp: number, avgHashrate: number}>} hashrates
 * @param {number} efficiencyJTH
 */
export function computeHistoricalPowerSeries(hashrates = [], efficiencyJTH = 18.5) {
  const eta = clampNumber(
    efficiencyJTH,
    SIMULATION_BOUNDS.efficiencyJTH.min,
    SIMULATION_BOUNDS.efficiencyJTH.max,
    SIMULATION_BOUNDS.efficiencyJTH.default
  );

  if (!Array.isArray(hashrates) || hashrates.length === 0) {
    return {
      points: [],
      minHashEHs: 0,
      maxHashEHs: 0,
      avgHashEHs: 0,
      minPowerGW: 0,
      maxPowerGW: 0,
      avgPowerGW: 0,
    };
  }

  let minHashEHs = Infinity;
  let maxHashEHs = -Infinity;
  let sumHashEHs = 0;

  const points = hashrates
    .filter((d) => d && Number.isFinite(Number(d.avgHashrate)) && Number(d.avgHashrate) > 0)
    .map((d) => {
      const hs = Number(d.avgHashrate);
      const hashrateEHs = hs / SI_CONSTANTS.EH_IN_HS;
      const hashrateTHs = hs / SI_CONSTANTS.TH_IN_HS;
      const powerGW = (hashrateTHs * eta) / SI_CONSTANTS.GW_IN_W;

      if (hashrateEHs < minHashEHs) minHashEHs = hashrateEHs;
      if (hashrateEHs > maxHashEHs) maxHashEHs = hashrateEHs;
      sumHashEHs += hashrateEHs;

      return {
        timestamp: Number(d.timestamp) * 1000, // ms epoch
        hashrateEHs,
        powerGW,
        thermalGJs: powerGW,
      };
    });

  if (points.length === 0) {
    return {
      points: [],
      minHashEHs: 0,
      maxHashEHs: 0,
      avgHashEHs: 0,
      minPowerGW: 0,
      maxPowerGW: 0,
      avgPowerGW: 0,
    };
  }

  const avgHashEHs = sumHashEHs / points.length;
  const ehToGwFactor = (SI_CONSTANTS.EH_IN_HS / SI_CONSTANTS.TH_IN_HS) * eta / SI_CONSTANTS.GW_IN_W;

  return {
    points,
    minHashEHs,
    maxHashEHs,
    avgHashEHs,
    minPowerGW: minHashEHs * ehToGwFactor,
    maxPowerGW: maxHashEHs * ehToGwFactor,
    avgPowerGW: avgHashEHs * ehToGwFactor,
  };
}

/**
 * Master Thermodynamic Calculator.
 * Computes all Panel 1, Panel 2, Panel 3, consensus, and historical quantities from
 * raw network telemetry and interactive silicon/tariff parameters.
 *
 * @param {object} network Raw telemetry snapshot
 * @param {object} [rawParams] User simulation parameters
 */
export function computeThermodynamics(network = {}, rawParams = {}) {
  const params = clampSimulationParams(rawParams);
  const { efficiencyJTH, electricityCostKWh } = params;

  // --- Consensus & Network Inputs ---
  const blockHeight = Math.max(0, Math.floor(Number(network.blockHeight) || 0));
  const difficulty = Math.max(0, Number(network.difficulty) || 0);
  const impliedHs = deriveImpliedHashrateHs(difficulty, SI_CONSTANTS.TARGET_BLOCK_TIME_S);
  const hashrateHs =
    Number(network.hashrateHs) > 0 ? Number(network.hashrateHs) : impliedHs;

  const hashrateTHs = hashrateHs / SI_CONSTANTS.TH_IN_HS;
  const hashratePHs = hashrateHs / SI_CONSTANTS.PH_IN_HS;
  const hashrateEHs = hashrateHs / SI_CONSTANTS.EH_IN_HS;
  const hashrateZHs = hashrateHs / SI_CONSTANTS.ZH_IN_HS;
  const impliedHashrateEHs = impliedHs / SI_CONSTANTS.EH_IN_HS;

  const halvingEpoch = Math.floor(blockHeight / SI_CONSTANTS.HALVING_INTERVAL_BLOCKS);
  const nextHalvingHeight = (halvingEpoch + 1) * SI_CONSTANTS.HALVING_INTERVAL_BLOCKS;
  const blocksUntilHalving = Math.max(0, nextHalvingHeight - blockHeight);

  const blockSubsidySats = getBlockSubsidySats(blockHeight);
  const blockSubsidyBTC = blockSubsidySats / SI_CONSTANTS.SATS_PER_BTC;
  const dailyIssuanceBTC = blockSubsidyBTC * SI_CONSTANTS.BLOCKS_PER_DAY;
  const dailyIssuanceSats = blockSubsidySats * SI_CONSTANTS.BLOCKS_PER_DAY;

  const expectedHashesPerBlock = difficulty * SI_CONSTANTS.TWO_POW_32;
  const difficultyTrillions = difficulty / 1e12;

  const difficultyProgressPct = clampNumber(
    network.difficultyProgress,
    0,
    100,
    ((blockHeight % SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS) /
      SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS) *
      100
  );
  const difficultyChangePct = Number.isFinite(Number(network.difficultyChange))
    ? Number(network.difficultyChange)
    : 0;
  const remainingBlocks = Number.isFinite(Number(network.remainingBlocks))
    ? Math.max(0, Math.floor(Number(network.remainingBlocks)))
    : SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS -
      (blockHeight % SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS);
  const epochBlockTimeSec =
    Number(network.timeAvgMs) > 0
      ? Number(network.timeAvgMs) / 1000
      : SI_CONSTANTS.TARGET_BLOCK_TIME_S;

  // --- Panel 1: Instantaneous Power & 1st/2nd Law of Thermodynamics ---
  // P [W] = H [TH/s] * eta [J/TH]
  const networkPowerW = hashrateTHs * efficiencyJTH;
  const networkPowerMW = networkPowerW / SI_CONSTANTS.MW_IN_W;
  const networkPowerGW = networkPowerW / SI_CONSTANTS.GW_IN_W;
  const annualEnergyTWh = (networkPowerGW * SI_CONSTANTS.HOURS_PER_YEAR) / 1000;

  // 1st Law: ~100% electrical work converted to thermal flux (1 GW = 1 GJ/s)
  const thermalDissipationGJs = networkPowerGW;
  const thermalDissipationTJh = (networkPowerW * 3600) / SI_CONSTANTS.TJ_IN_J;

  // 2nd Law: Entropy export rate to 300 K surroundings: S_dot = Q_dot / T [W/K -> MW/K]
  const entropyExportMWPerK =
    networkPowerW / SI_CONSTANTS.AMBIENT_TEMP_K / SI_CONSTANTS.MW_IN_W;

  // Real-world infrastructure equivalences
  const itaipuMultiple = networkPowerGW / SI_CONSTANTS.ITAIPU_NAMEPLATE_GW;
  const itaipuPercent = itaipuMultiple * 100;
  const solarAreaContinuousKm2 =
    networkPowerMW / SI_CONSTANTS.SOLAR_PV_CONTINUOUS_MW_PER_KM2;
  const solarAreaPeakKm2 =
    networkPowerMW / SI_CONSTANTS.SOLAR_PV_PEAK_MW_PER_KM2;

  // --- Panel 2: Thermodynamic Monetary Backing (Intrinsic Value) ---
  // Physical work sealed in a single 600-second block
  const blockEnergyJ = networkPowerW * SI_CONSTANTS.TARGET_BLOCK_TIME_S;
  const blockEnergyGJ = blockEnergyJ / SI_CONSTANTS.GJ_IN_J;
  const blockEnergyMWh = blockEnergyJ / SI_CONSTANTS.JOULES_PER_MWH;
  const blockEnergyKWh = blockEnergyJ / SI_CONSTANTS.JOULES_PER_KWH;
  const blockElectricCostUSD = blockEnergyKWh * electricityCostKWh;

  // Daily network energy & marginal energy per monetary unit
  const dailyEnergyJ = networkPowerW * SI_CONSTANTS.SECONDS_PER_DAY;
  const dailyEnergyGJ = dailyEnergyJ / SI_CONSTANTS.GJ_IN_J;
  const dailyEnergyMWh = dailyEnergyJ / SI_CONSTANTS.JOULES_PER_MWH;
  const dailyEnergyKWh = dailyEnergyJ / SI_CONSTANTS.JOULES_PER_KWH;

  const energyPerBTCMWh =
    dailyIssuanceBTC > 0 ? dailyEnergyMWh / dailyIssuanceBTC : 0;
  const energyPerBTCKWh =
    dailyIssuanceBTC > 0 ? dailyEnergyKWh / dailyIssuanceBTC : 0;
  const energyPerBTCGJ =
    dailyIssuanceBTC > 0 ? dailyEnergyGJ / dailyIssuanceBTC : 0;

  const energyPerSatJ =
    dailyIssuanceSats > 0 ? dailyEnergyJ / dailyIssuanceSats : 0;
  const energyPerSatKJ = energyPerSatJ / 1000;
  const energyPerSatWh = energyPerSatJ / 3600;
  // Mechanical equivalence: height (m) a 1,000 kg mass is lifted against standard gravity
  const satLiftMeters1Ton =
    energyPerSatJ / (1000 * SI_CONSTANTS.STANDARD_GRAVITY_M_S2);

  // Marginal electrical production floor vs. Spot Market Price
  const spotPriceUSD = Math.max(0, Number(network.prices?.usd) || 0);
  const spotPriceBRL = Math.max(0, Number(network.prices?.brl) || 0);
  const usdBrlRate =
    spotPriceUSD > 0 && spotPriceBRL > 0
      ? spotPriceBRL / spotPriceUSD
      : Math.max(0, Number(network.prices?.usdBrl) || 5.5);

  const marginalCostUSD = energyPerBTCKWh * electricityCostKWh;
  const marginalCostBRL = marginalCostUSD * usdBrlRate;

  const priceToFloorRatio =
    marginalCostUSD > 0 && spotPriceUSD > 0 ? spotPriceUSD / marginalCostUSD : 0;
  const priceFloorSpreadPct =
    marginalCostUSD > 0 && spotPriceUSD > 0
      ? ((spotPriceUSD - marginalCostUSD) / marginalCostUSD) * 100
      : 0;
  const minerRegime =
    spotPriceUSD === 0
      ? 'UNKNOWN'
      : priceToFloorRatio >= 1.05
        ? 'SURPLUS'
        : priceToFloorRatio >= 0.95
          ? 'EQUILIBRIUM'
          : 'CAPITULATION';

  // --- Panel 3: Thermodynamic Wall & Cyber Defense ---
  // 1-Hour Attack (6-Block Reorganization — matching 100% of honest active network power)
  const attack1hPowerGW = networkPowerGW;
  const attack1hEnergyGWh = networkPowerGW * 1.0; // 1 hour * GW = GWh
  const attack1hEnergyGJ =
    (attack1hEnergyGWh * SI_CONSTANTS.JOULES_PER_GWH) / SI_CONSTANTS.GJ_IN_J;
  const attack1hElectricityUSD = attack1hEnergyGWh * 1e6 * electricityCostKWh;

  // Physical ASIC Fleet required (3.5 kW industrial chassis envelope)
  const attack1hAsicUnits = networkPowerW / SI_CONSTANTS.ASIC_CHASSIS_POWER_W;
  const attack1hAsicMillions = attack1hAsicUnits / 1e6;
  const attack1hUnitHashTHs = SI_CONSTANTS.ASIC_CHASSIS_POWER_W / efficiencyJTH;
  const attack1hHardwareCapexBillionsUSD =
    (hashrateTHs * SI_CONSTANTS.ASIC_CAPEX_USD_PER_TH) / 1e9;

  // Silicon Asymmetry (Silicon Ratchet vs. General-Purpose Cloud Datacenters)
  const siliconMultiplier =
    SI_CONSTANTS.DATACENTER_GENERIC_J_PER_TH / efficiencyJTH;
  const cloudAttackPowerGW = networkPowerGW * siliconMultiplier;
  const cloudAttackPowerTW = cloudAttackPowerGW / 1000;
  const cloudVsEarthMultiple =
    cloudAttackPowerGW / SI_CONSTANTS.EARTH_MEAN_ELECTRIC_LOAD_GW;

  // Proximity to the Landauer Limit (T = 300 K)
  // eta [J/TH] => eta * 10^-12 J/hash = eta pJ/hash
  const energyPerHashJ = efficiencyJTH * 1e-12;
  const energyPerHashPJ = efficiencyJTH;
  const landauerLimitJ = SI_CONSTANTS.LANDAUER_LIMIT_J;
  const landauerRatio = energyPerHashJ / landauerLimitJ;
  const landauerOrdersOfMagnitude =
    landauerRatio > 0 ? Math.log10(landauerRatio) : 0;

  // --- Panel 4: Computational Abundance (AI) vs. Thermodynamic Scarcity (PoW) ---
  const panel4 = computeAiVsPowMetrics({
    blockHeight,
    dailyIssuanceBTC,
    energyPerSatJ,
    energyPerBTCMWh,
    marginalCostUSD,
    electricityCostKWh,
  });

  // Historical 30-day coupled time series
  const series = computeHistoricalPowerSeries(
    network.hashrateHistory,
    efficiencyJTH
  );

  return {
    params,
    consensus: {
      blockHeight,
      halvingEpoch,
      blocksUntilHalving,
      blockSubsidyBTC,
      blockSubsidySats,
      dailyIssuanceBTC,
      dailyIssuanceSats,
      difficulty,
      difficultyTrillions,
      expectedHashesPerBlock,
      difficultyProgressPct,
      difficultyChangePct,
      remainingBlocks,
      epochBlockTimeSec,
    },
    panel1: {
      hashrateHs,
      hashrateTHs,
      hashratePHs,
      hashrateEHs,
      hashrateZHs,
      impliedHashrateEHs,
      networkPowerW,
      networkPowerMW,
      networkPowerGW,
      annualEnergyTWh,
      thermalDissipationGJs,
      thermalDissipationTJh,
      entropyExportMWPerK,
      itaipuMultiple,
      itaipuPercent,
      solarAreaContinuousKm2,
      solarAreaPeakKm2,
    },
    panel2: {
      blockEnergyJ,
      blockEnergyGJ,
      blockEnergyMWh,
      blockEnergyKWh,
      blockElectricCostUSD,
      dailyEnergyJ,
      dailyEnergyGJ,
      dailyEnergyMWh,
      energyPerBTCMWh,
      energyPerBTCKWh,
      energyPerBTCGJ,
      energyPerSatJ,
      energyPerSatKJ,
      energyPerSatWh,
      satLiftMeters1Ton,
      marginalCostUSD,
      marginalCostBRL,
      spotPriceUSD,
      spotPriceBRL,
      usdBrlRate,
      priceToFloorRatio,
      priceFloorSpreadPct,
      minerRegime,
    },
    panel3: {
      attack1hPowerGW,
      attack1hEnergyGWh,
      attack1hEnergyGJ,
      attack1hElectricityUSD,
      attack1hAsicUnits,
      attack1hAsicMillions,
      attack1hUnitHashTHs,
      attack1hHardwareCapexBillionsUSD,
      siliconMultiplier,
      cloudAttackPowerGW,
      cloudAttackPowerTW,
      cloudVsEarthMultiple,
      energyPerHashJ,
      energyPerHashPJ,
      landauerLimitJ,
      landauerRatio,
      landauerOrdersOfMagnitude,
    },
    panel4,
    series,
  };
}
