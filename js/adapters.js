/**
 * @fileoverview Resilient Telemetry Adapter Layer for Bitcoin Proof-of-Work Observatory.
 *
 * Responsibilities:
 *   1. Fetch live network telemetry from public CORS-open endpoints (mempool.space + FX BRL).
 *   2. Support custom personal node endpoints (self-hosted Mempool or pure Esplora/Electrs)
 *      for trust-minimized block height, block header difficulty, and epoch verification.
 *   3. Persist every valid telemetry snapshot to localStorage with a timestamp, seamlessly
 *      degrading to TELEMETRY: CACHED upon network failure, timeout, or HTTP 429 rate-limit.
 */

import { deriveImpliedHashrateHs, SI_CONSTANTS } from './physics.js';

export const DEFAULT_MEMPOOL_API = 'https://mempool.space/api';
export const MIRROR_MEMPOOL_API = 'https://mempool.emzy.de/api';
export const BLOCKSTREAM_ESPLORA_API = 'https://blockstream.info/api';

export const STORAGE_KEYS = Object.freeze({
  TELEMETRY_CACHE: 'btc_thermo_telemetry_cache_v1',
  CUSTOM_NODE_URL: 'btc_thermo_custom_node_url_v1',
  SIMULATION_PARAMS: 'btc_thermo_sim_params_v1',
});

const REQUEST_TIMEOUT_MS = 12000;

// Safe storage wrapper supporting both browser localStorage and headless/Node test environments
const memoryStore = new Map();
const safeStorage = {
  getItem(key) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage.getItem(key);
      }
    } catch (_) {
      // Ignore storage security errors (e.g., strict private browsing)
    }
    return memoryStore.get(key) ?? null;
  },
  setItem(key, value) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, value);
        return;
      }
    } catch (_) {
      // Fall through to memory store
    }
    memoryStore.set(key, value);
  },
  removeItem(key) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    } catch (_) {
      // Ignore
    }
    memoryStore.delete(key);
  },
};

/**
 * Deterministic offline calibration snapshot used ONLY if the very first boot occurs
 * completely offline with an empty localStorage cache, preventing NaN/blank states.
 */
function buildCalibrationBaseline() {
  const nowSec = Math.floor(Date.now() / 1000);
  const baseHashrate = 1.008e21; // ~1,008 EH/s
  const hashrateHistory = Array.from({ length: 30 }, (_, idx) => {
    const dayOffset = 29 - idx;
    const wave = 1 + 0.045 * Math.sin(idx * 0.45) - 0.02 * Math.cos(idx * 0.25);
    return {
      timestamp: nowSec - dayOffset * 86400,
      avgHashrate: baseHashrate * wave,
    };
  });

  return {
    hashrateHs: baseHashrate,
    difficulty: 145088938867954.3,
    blockHeight: 977952,
    difficultyProgress: 9.52,
    difficultyChange: -2.15,
    remainingBlocks: 1824,
    nextRetargetHeight: 979776,
    timeAvgMs: 612000,
    prices: {
      usd: 59500,
      brl: 327250,
      usdBrl: 5.5,
    },
    hashrateHistory,
    difficultyHistory: [],
  };
}

/**
 * Computes exact Bitcoin difficulty D from compact 32-bit block header `bits` field.
 * Formula: D = target_max / target, where target_max = 0x00ffff * 2^(8*(0x1d - 3)).
 * @param {number} bits Compact nBits integer from block header
 * @returns {number}
 */
export function difficultyFromBits(bits) {
  const nBits = Number(bits);
  if (!Number.isFinite(nBits) || nBits <= 0) return 0;
  const exponent = (nBits >>> 24) & 0xff;
  const mantissa = nBits & 0x007fffff;
  if (mantissa === 0) return 0;
  return (0x00ffff / mantissa) * Math.pow(256, 0x1d - exponent);
}

/**
 * Sanitizes and normalizes an Esplora / Electrs / Mempool API base URL.
 * @param {string} rawUrl
 * @returns {string} Empty string if unset, or normalized URL without trailing slash
 */
export function normalizeNodeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    const err = new Error('Invalid URL');
    err.i18nKey = 'fmt.invalid_url';
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Endpoint must use http:// or https:// protocol');
    err.i18nKey = 'fmt.err_invalid_protocol';
    throw err;
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function getCustomNodeUrl() {
  return safeStorage.getItem(STORAGE_KEYS.CUSTOM_NODE_URL) || '';
}

export function setCustomNodeUrl(rawUrl) {
  if (!rawUrl || !rawUrl.trim()) {
    safeStorage.removeItem(STORAGE_KEYS.CUSTOM_NODE_URL);
    return '';
  }
  const normalized = normalizeNodeUrl(rawUrl);
  safeStorage.setItem(STORAGE_KEYS.CUSTOM_NODE_URL, normalized);
  return normalized;
}

export function loadSavedSimulationParams() {
  const raw = safeStorage.getItem(STORAGE_KEYS.SIMULATION_PARAMS);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

export function saveSimulationParams(params) {
  safeStorage.setItem(STORAGE_KEYS.SIMULATION_PARAMS, JSON.stringify(params));
}

export function loadCachedTelemetry() {
  const raw = safeStorage.getItem(STORAGE_KEYS.TELEMETRY_CACHE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.data && Number.isFinite(parsed.savedAt)) {
      return parsed;
    }
  } catch (_) {
    // Corrupted cache ignored
  }
  return null;
}

function saveCachedTelemetry(data, endpointLabel) {
  const payload = {
    savedAt: Date.now(),
    endpointLabel,
    data,
  };
  safeStorage.setItem(STORAGE_KEYS.TELEMETRY_CACHE, JSON.stringify(payload));
  return payload;
}

/**
 * Executes a pure CORS-safelisted HTTP GET (no custom headers to avoid preflight blocks)
 * with timeout and explicit status validation.
 * @param {string} url
 * @param {'json' | 'text'} [responseType='json']
 * @param {typeof fetch} [fetchImpl=fetch]
 */
async function fetchWithTimeout(url, responseType = 'json', fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} (${url})`);
    }
    return responseType === 'json' ? await res.json() : await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Multi-provider open-CORS BTC/USD & BTC/BRL resolver:
 *   1. Primary `/v1/prices` (mempool.space / mirror / custom node)
 *   2. `blockchain.info/ticker?cors=true` (returns both USD and BRL natively!)
 *   3. `frankfurter.dev` (USD->BRL FX) & `api.coinbase.com` (BTC-USD / BTC-BRL spot)
 *   4. Cached fallback so a transient FX outage never drops live consensus telemetry.
 */
async function resolvePrices(baseApiUrl, cachedPrices, fetchImpl = fetch) {
  let usd = 0;
  let brl = 0;

  try {
    const pricesJson = await fetchWithTimeout(`${baseApiUrl}/v1/prices`, 'json', fetchImpl);
    usd = Number(pricesJson?.USD) || 0;
    if (Number(pricesJson?.BRL) > 0) {
      brl = Number(pricesJson.BRL);
    }
  } catch (_) {
    // Fall through to secondary ticker providers
  }

  // Secondary provider returning both USD & BRL in one call
  if (usd <= 0 || brl <= 0) {
    try {
      const ticker = await fetchWithTimeout(
        'https://blockchain.info/ticker?cors=true',
        'json',
        fetchImpl
      );
      if (usd <= 0 && Number(ticker?.USD?.last) > 0) {
        usd = Number(ticker.USD.last);
      }
      if (brl <= 0 && Number(ticker?.BRL?.last) > 0) {
        brl = Number(ticker.BRL.last);
      }
    } catch (_) {
      // Fall through to Frankfurter / Coinbase
    }
  }

  if (usd > 0 && brl <= 0) {
    try {
      const fx = await fetchWithTimeout(
        'https://api.frankfurter.dev/v1/latest?base=USD&symbols=BRL',
        'json',
        fetchImpl
      );
      const rate = Number(fx?.rates?.BRL);
      if (rate > 0) brl = usd * rate;
    } catch (_) {
      // Next fallback
    }
  }

  if (usd <= 0 || brl <= 0) {
    const [cbUsd, cbBrl] = await Promise.allSettled([
      usd <= 0
        ? fetchWithTimeout('https://api.coinbase.com/v2/prices/BTC-USD/spot', 'json', fetchImpl)
        : Promise.resolve(null),
      brl <= 0
        ? fetchWithTimeout('https://api.coinbase.com/v2/prices/BTC-BRL/spot', 'json', fetchImpl)
        : Promise.resolve(null),
    ]);
    if (usd <= 0 && cbUsd.status === 'fulfilled' && Number(cbUsd.value?.data?.amount) > 0) {
      usd = Number(cbUsd.value.data.amount);
    }
    if (brl <= 0 && cbBrl.status === 'fulfilled' && Number(cbBrl.value?.data?.amount) > 0) {
      brl = Number(cbBrl.value.data.amount);
    }
  }

  if (usd <= 0 && Number(cachedPrices?.usd) > 0) {
    usd = Number(cachedPrices.usd);
  }
  if (usd <= 0) {
    usd = 59500;
  }

  const fallbackUsdBrl = Number(cachedPrices?.usdBrl) > 0 ? Number(cachedPrices.usdBrl) : 5.5;
  if (brl <= 0) {
    brl = usd * fallbackUsdBrl;
  }

  return {
    usd,
    brl,
    usdBrl: brl / usd,
  };
}

/**
 * Queries block height and difficulty from a custom personal node (Mempool or Esplora/Electrs).
 * Auto-detects if the user omitted `/api` on a standard Esplora/Mempool URL.
 */
async function fetchFromCustomNode(customBaseUrl, cachedData, fetchImpl = fetch) {
  let effectiveBase = customBaseUrl;
  let heightText;

  try {
    heightText = await fetchWithTimeout(`${effectiveBase}/blocks/tip/height`, 'text', fetchImpl);
  } catch (firstErr) {
    if (!effectiveBase.endsWith('/api')) {
      effectiveBase = `${effectiveBase}/api`;
      heightText = await fetchWithTimeout(`${effectiveBase}/blocks/tip/height`, 'text', fetchImpl);
    } else {
      throw firstErr;
    }
  }

  const blockHeight = parseInt(String(heightText).trim(), 10);
  if (!Number.isFinite(blockHeight) || blockHeight < 0) {
    const err = new Error('Invalid block height returned by Custom Node');
    err.i18nKey = 'fmt.err_invalid_height';
    throw err;
  }

  // Try Mempool-compatible /v1 endpoints on custom node first; degrade cleanly to pure Esplora/Electrs
  const [hashrateRes, diffAdjRes] = await Promise.allSettled([
    fetchWithTimeout(`${effectiveBase}/v1/mining/hashrate/1m`, 'json', fetchImpl),
    fetchWithTimeout(`${effectiveBase}/v1/difficulty-adjustment`, 'json', fetchImpl),
  ]);

  let difficulty = 0;
  let hashrateHs = 0;
  let hashrateHistory = [];
  let difficultyHistory = [];
  let difficultyProgress =
    ((blockHeight % SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS) /
      SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS) *
    100;
  let difficultyChange = 0;
  let remainingBlocks =
    SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS -
    (blockHeight % SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS);
  let nextRetargetHeight = blockHeight + remainingBlocks;
  let timeAvgMs = SI_CONSTANTS.TARGET_BLOCK_TIME_S * 1000;
  let nodeFlavor = 'Mempool Node';

  if (hashrateRes.status === 'fulfilled' && Number(hashrateRes.value?.currentHashrate) > 0) {
    hashrateHs = Number(hashrateRes.value.currentHashrate);
    difficulty = Number(hashrateRes.value.currentDifficulty) || 0;
    hashrateHistory = Array.isArray(hashrateRes.value.hashrates)
      ? hashrateRes.value.hashrates
      : [];
    difficultyHistory = Array.isArray(hashrateRes.value.difficulty)
      ? hashrateRes.value.difficulty
      : [];
  }

  if (diffAdjRes.status === 'fulfilled' && diffAdjRes.value) {
    const adj = diffAdjRes.value;
    difficultyProgress = Number(adj.progressPercent) ?? difficultyProgress;
    difficultyChange = Number(adj.difficultyChange) || 0;
    remainingBlocks = Number.isFinite(Number(adj.remainingBlocks))
      ? Number(adj.remainingBlocks)
      : remainingBlocks;
    nextRetargetHeight = Number(adj.nextRetargetHeight) || nextRetargetHeight;
    timeAvgMs = Number(adj.timeAvg) || timeAvgMs;
  }

  // Pure Esplora / Electrs fallback: inspect tip block header directly!
  if (difficulty <= 0 || hashrateHs <= 0) {
    nodeFlavor = 'Esplora / Electrs';
    const tipHash = (
      await fetchWithTimeout(`${effectiveBase}/blocks/tip/hash`, 'text', fetchImpl)
    ).trim();
    const tipBlock = await fetchWithTimeout(
      `${effectiveBase}/block/${tipHash}`,
      'json',
      fetchImpl
    );

    difficulty =
      Number(tipBlock?.difficulty) > 0
        ? Number(tipBlock.difficulty)
        : difficultyFromBits(tipBlock?.bits);
    hashrateHs = deriveImpliedHashrateHs(difficulty, timeAvgMs / 1000);
  }

  // Supplement 30d historical chart & spot prices from public endpoints (or cache) without
  // overriding the trust-minimized block height and difficulty validated by the user's node.
  const [publicHashRes, pricesRes] = await Promise.allSettled([
    hashrateHistory.length === 0
      ? fetchWithTimeout(`${DEFAULT_MEMPOOL_API}/v1/mining/hashrate/1m`, 'json', fetchImpl)
      : Promise.resolve(null),
    resolvePrices(
      effectiveBase,
      cachedData?.prices,
      fetchImpl
    ).catch(() => resolvePrices(DEFAULT_MEMPOOL_API, cachedData?.prices, fetchImpl)),
  ]);

  if (
    hashrateHistory.length === 0 &&
    publicHashRes.status === 'fulfilled' &&
    Array.isArray(publicHashRes.value?.hashrates)
  ) {
    hashrateHistory = publicHashRes.value.hashrates;
  } else if (hashrateHistory.length === 0 && Array.isArray(cachedData?.hashrateHistory)) {
    hashrateHistory = cachedData.hashrateHistory;
  }

  const prices =
    pricesRes.status === 'fulfilled'
      ? pricesRes.value
      : cachedData?.prices || { usd: 59500, brl: 327250, usdBrl: 5.5 };

  return {
    endpointLabel: `${nodeFlavor} (${effectiveBase})`,
    snapshot: {
      hashrateHs,
      difficulty,
      blockHeight,
      difficultyProgress,
      difficultyChange,
      remainingBlocks,
      nextRetargetHeight,
      timeAvgMs,
      prices,
      hashrateHistory,
      difficultyHistory,
    },
  };
}

/**
 * Fault-tolerant 3-tier public cascade:
 *   Tier 1: mempool.space (Promise.allSettled — partial success preserved)
 *   Tier 2: mempool.emzy.de (Independent Mempool mirror on HTTP 429 / ISP issues)
 *   Tier 3: blockstream.info + blockchain.info (Zero `/mining/` in URL path, immune to
 *           Brave Shields / uBlock / AdGuard anti-cryptojacking filter lists)
 */
async function fetchFromPublicCascade(cachedData, fetchImpl = fetch) {
  let blockHeight = NaN;
  let difficulty = 0;
  let hashrateHs = 0;
  let hashrateHistory = [];
  let difficultyHistory = [];
  let diffAdjJson = null;
  let activeSources = [];

  // Tier 1: mempool.space (partial-failure tolerant)
  const [t1Hash, t1Adj, t1Height, pricesRes] = await Promise.allSettled([
    fetchWithTimeout(`${DEFAULT_MEMPOOL_API}/v1/mining/hashrate/1m`, 'json', fetchImpl),
    fetchWithTimeout(`${DEFAULT_MEMPOOL_API}/v1/difficulty-adjustment`, 'json', fetchImpl),
    fetchWithTimeout(`${DEFAULT_MEMPOOL_API}/blocks/tip/height`, 'text', fetchImpl),
    resolvePrices(DEFAULT_MEMPOOL_API, cachedData?.prices, fetchImpl),
  ]);

  if (t1Height.status === 'fulfilled') {
    const parsed = parseInt(String(t1Height.value).trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) blockHeight = parsed;
  }
  if (t1Adj.status === 'fulfilled' && t1Adj.value) {
    diffAdjJson = t1Adj.value;
  }
  if (t1Hash.status === 'fulfilled' && Number(t1Hash.value?.currentHashrate) > 0) {
    hashrateHs = Number(t1Hash.value.currentHashrate);
    difficulty = Number(t1Hash.value.currentDifficulty) || 0;
    hashrateHistory = Array.isArray(t1Hash.value.hashrates) ? t1Hash.value.hashrates : [];
    difficultyHistory = Array.isArray(t1Hash.value.difficulty) ? t1Hash.value.difficulty : [];
    activeSources.push('mempool.space');
  } else if (Number.isFinite(blockHeight) || diffAdjJson) {
    activeSources.push('mempool.space');
  }

  // Tier 2: mempool.emzy.de mirror if primary missed height, difficulty, or hashrate
  if (!Number.isFinite(blockHeight) || difficulty <= 0 || hashrateHs <= 0) {
    const [t2Hash, t2Adj, t2Height] = await Promise.allSettled([
      hashrateHs <= 0
        ? fetchWithTimeout(`${MIRROR_MEMPOOL_API}/v1/mining/hashrate/1m`, 'json', fetchImpl)
        : Promise.resolve(null),
      !diffAdjJson
        ? fetchWithTimeout(`${MIRROR_MEMPOOL_API}/v1/difficulty-adjustment`, 'json', fetchImpl)
        : Promise.resolve(null),
      !Number.isFinite(blockHeight)
        ? fetchWithTimeout(`${MIRROR_MEMPOOL_API}/blocks/tip/height`, 'text', fetchImpl)
        : Promise.resolve(null),
    ]);

    let usedMirror = false;
    if (!Number.isFinite(blockHeight) && t2Height.status === 'fulfilled') {
      const parsed = parseInt(String(t2Height.value).trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        blockHeight = parsed;
        usedMirror = true;
      }
    }
    if (!diffAdjJson && t2Adj.status === 'fulfilled' && t2Adj.value) {
      diffAdjJson = t2Adj.value;
      usedMirror = true;
    }
    if (hashrateHs <= 0 && t2Hash.status === 'fulfilled' && Number(t2Hash.value?.currentHashrate) > 0) {
      hashrateHs = Number(t2Hash.value.currentHashrate);
      difficulty = Number(t2Hash.value.currentDifficulty) || difficulty;
      hashrateHistory = Array.isArray(t2Hash.value.hashrates) ? t2Hash.value.hashrates : [];
      difficultyHistory = Array.isArray(t2Hash.value.difficulty) ? t2Hash.value.difficulty : [];
      usedMirror = true;
    }
    if (usedMirror) activeSources.push('mempool.emzy.de');
  }

  // Tier 3: Anti-AdBlock fallback (Blockstream Esplora + Blockchain.info — zero `/mining/` URLs!)
  if (!Number.isFinite(blockHeight) || difficulty <= 0 || hashrateHs <= 0) {
    try {
      const tipHash = (
        await fetchWithTimeout(`${BLOCKSTREAM_ESPLORA_API}/blocks/tip/hash`, 'text', fetchImpl)
      ).trim();
      const tipBlock = await fetchWithTimeout(
        `${BLOCKSTREAM_ESPLORA_API}/block/${tipHash}`,
        'json',
        fetchImpl
      );
      if (!Number.isFinite(blockHeight) && Number(tipBlock?.height) > 0) {
        blockHeight = Number(tipBlock.height);
      }
      if (difficulty <= 0) {
        difficulty =
          Number(tipBlock?.difficulty) > 0
            ? Number(tipBlock.difficulty)
            : difficultyFromBits(tipBlock?.bits);
      }
      if (hashrateHs <= 0 && difficulty > 0) {
        const avgSec = Number(diffAdjJson?.timeAvg) > 0 ? Number(diffAdjJson.timeAvg) / 1000 : 600;
        hashrateHs = deriveImpliedHashrateHs(difficulty, avgSec);
      }
      activeSources.push('blockstream.info');
    } catch (_) {
      // Both Mempool tiers and Blockstream failed
    }
  }

  // Supplement 30d historical series if `/v1/mining/hashrate/1m` was blocked by client filter
  if (hashrateHistory.length === 0 && hashrateHs > 0) {
    try {
      const chartJson = await fetchWithTimeout(
        'https://api.blockchain.info/charts/hash-rate?timespan=30days&format=json&cors=true',
        'json',
        fetchImpl
      );
      if (Array.isArray(chartJson?.values) && chartJson.values.length > 0) {
        hashrateHistory = chartJson.values
          .filter((pt) => Number(pt?.y) > 0)
          .map((pt) => ({
            timestamp: Number(pt.x),
            avgHashrate: Number(pt.y) * 1e12, // TH/s -> H/s
          }));
      }
    } catch (_) {
      // Fall back to cached history or flat live anchor
    }

    if (hashrateHistory.length === 0) {
      hashrateHistory = Array.isArray(cachedData?.hashrateHistory) && cachedData.hashrateHistory.length > 0
        ? cachedData.hashrateHistory
        : buildCalibrationBaseline().hashrateHistory.map((d) => ({
            ...d,
            avgHashrate: hashrateHs,
          }));
    }
  }

  if (!Number.isFinite(blockHeight) || hashrateHs <= 0 || difficulty <= 0) {
    const err = new Error('All public telemetry sources are currently unreachable');
    err.i18nKey = 'fmt.err_all_sources_down';
    throw err;
  }

  const prices =
    pricesRes.status === 'fulfilled'
      ? pricesRes.value
      : await resolvePrices(MIRROR_MEMPOOL_API, cachedData?.prices, fetchImpl);

  const defaultProgress =
    ((blockHeight % SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS) /
      SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS) *
    100;
  const defaultRemaining =
    SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS -
    (blockHeight % SI_CONSTANTS.DIFFICULTY_EPOCH_BLOCKS);

  return {
    endpointLabel: activeSources.join(' + ') || 'mempool.space',
    snapshot: {
      hashrateHs,
      difficulty,
      blockHeight,
      difficultyProgress: Number(diffAdjJson?.progressPercent) ?? defaultProgress,
      difficultyChange: Number(diffAdjJson?.difficultyChange) || 0,
      remainingBlocks: Number.isFinite(Number(diffAdjJson?.remainingBlocks))
        ? Number(diffAdjJson.remainingBlocks)
        : defaultRemaining,
      nextRetargetHeight:
        Number(diffAdjJson?.nextRetargetHeight) || blockHeight + defaultRemaining,
      timeAvgMs: Number(diffAdjJson?.timeAvg) || 600000,
      prices,
      hashrateHistory,
      difficultyHistory,
    },
  };
}

/**
 * Primary Telemetry Entrypoint.
 * Attempts live fetch (Custom Node if configured, otherwise fault-tolerant public cascade),
 * caches on success, and automatically degrades to localStorage cache on total outage.
 *
 * @param {{customNodeUrl?: string, fetchImpl?: typeof fetch}} [options]
 */
export async function fetchNetworkTelemetry(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const configuredNode =
    options.customNodeUrl !== undefined ? options.customNodeUrl : getCustomNodeUrl();
  const cached = loadCachedTelemetry();

  try {
    const result = configuredNode
      ? await fetchFromCustomNode(configuredNode, cached?.data, fetchImpl)
      : await fetchFromPublicCascade(cached?.data, fetchImpl);

    const saved = saveCachedTelemetry(result.snapshot, result.endpointLabel);
    return {
      data: result.snapshot,
      status: {
        mode: 'LIVE',
        badgeText: 'TELEMETRY: LIVE',
        timestamp: saved.savedAt,
        endpointLabel: result.endpointLabel,
        isCustomNode: Boolean(configuredNode),
        error: null,
      },
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errorI18nKey = err && err.i18nKey ? err.i18nKey : null;

    if (cached && cached.data) {
      return {
        data: cached.data,
        status: {
          mode: 'CACHED',
          badgeText: 'TELEMETRY: CACHED',
          timestamp: cached.savedAt,
          endpointLabel: cached.endpointLabel || 'localStorage Cache',
          isCustomNode: Boolean(configuredNode),
          error: errorMessage,
          errorI18nKey,
        },
      };
    }

    // First-boot offline safety net
    const baseline = buildCalibrationBaseline();
    return {
      data: baseline,
      status: {
        mode: 'CACHED',
        badgeText: 'TELEMETRY: CACHED',
        timestamp: Date.now(),
        endpointLabel: 'Offline Reference Baseline',
        isCustomNode: Boolean(configuredNode),
        error: errorMessage,
        errorI18nKey,
      },
    };
  }
}
