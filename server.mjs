/**
 * @fileoverview Zero-Dependency Static HTTP Server, Atomic JSON Visit Logger
 *               and SQLite-backed Visit Telemetry REST API.
 *
 * Serves the Bitcoin Thermodynamic Observatory on 127.0.0.1:8080 behind Diode/Proxy
 * and records every real site visit (IP, date, time in America/Sao_Paulo & UTC)
 * to BOTH `./visits.json` (legacy, atomic write) and `./visits.db` (SQLite via
 * native `node:sqlite` — zero npm, zero native builds). Private files remain
 * HTTP 403 externally via `FORBIDDEN_BASENAMES`.
 *
 * REST endpoints:
 *   POST /api/visit   — beacon (frontend) OR direct insert (spec schema)
 *   GET  /api/visits  — paginated list (?page=&limit=&country=&date_from=&date_to=)
 *   GET  /api/stats   — aggregated metrics for dashboards
 *   GET  /api/health  — liveness & DB sanity probe
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  openDatabase,
  loadOrCreateSalt,
  migrateFromJson,
  insertVisit as dbInsertVisit,
  updateVisitLocation as dbUpdateVisitLocation,
  upgradeVisitIp as dbUpgradeVisitIp,
  listVisits as dbListVisits,
  getStats as dbGetStats,
  sanitizeVisitForPublic,
  hashIp,
  getVisitsTable,
  VISITS_TABLES,
} from './db.mjs';

/** Converts an internal table name into the semantic 'source' label. */
function tableToSource(tableName) {
  return tableName === 'production_visits' ? 'production' : 'staging';
}

/** Converts an entry.source value back into a physical table name. */
function sourceToTable(source) {
  return source === 'production' ? 'production_visits' : 'visits';
}

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const VISITS_FILE = process.env.VISITS_FILE || path.join(ROOT_DIR, 'visits.json');
const DB_FILE = process.env.DB_FILE || path.join(ROOT_DIR, 'visits.db');
const SALT_FILE = process.env.SALT_FILE || path.join(ROOT_DIR, '.visit_salt');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 8080;
const TIMEZONE = 'America/Sao_Paulo';
const DEDUP_WINDOW_MS = 12_000;
const SERVER_STARTED_AT = Date.now();

// CORS whitelist: same-origin plus the Diode public preview. Add hosts as needed.
const CORS_ALLOWLIST = new Set([
  'http://127.0.0.1:8080',
  'http://localhost:8080',
]);
const CORS_ALLOW_SUFFIXES = ['.diode.link'];

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});

const FORBIDDEN_BASENAMES = new Set([
  'visits.json',
  'visits.json.tmp',
  'visits.db',
  'visits.db-journal',
  'visits.db-wal',
  'visits.db-shm',
  '.visit_salt',
  'db.mjs',
  'server.mjs',
  'agents.md',
  'gemini.md',
]);

const brtDateFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const brtTimeFormatter = new Intl.DateTimeFormat('pt-BR', {
  timeZone: TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let ip = raw.trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // Strip optional port on IPv4 e.g. "203.0.113.10:54321"
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) {
    ip = ip.split(':')[0];
  }
  return net.isIP(ip) ? ip : '';
}

function isLoopbackOrPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip === '0.0.0.0') return true;
  if (ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (ip.toLowerCase().startsWith('fc') || ip.toLowerCase().startsWith('fd') || ip.toLowerCase().startsWith('fe80:')) {
    return true;
  }
  return false;
}

/**
 * Extracts the true visitor IP from reverse-proxy / Diode headers or TCP socket.
 */
function extractRequestIp(req) {
  const candidates = [];

  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string') candidates.push(cfIp);

  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string') candidates.push(realIp);

  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string') {
    for (const part of xff.split(',')) {
      candidates.push(part);
    }
  }

  const trueClient = req.headers['true-client-ip'];
  if (typeof trueClient === 'string') candidates.push(trueClient);

  for (const raw of candidates) {
    const clean = normalizeIp(raw);
    if (clean && !isLoopbackOrPrivateIp(clean)) {
      return clean;
    }
  }

  // Fallback to first valid candidate or socket address
  for (const raw of candidates) {
    const clean = normalizeIp(raw);
    if (clean) return clean;
  }

  return normalizeIp(req.socket?.remoteAddress || '') || '127.0.0.1';
}

// In-memory 24h GeoIP cache (avoids duplicate external calls per IP)
const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const geoCache = new Map();

async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves geographic location (city, state/region, country, lat/lon, ISP) from IP
 * using `ipwho.is` (accurate geofeed in Brazil) with automatic failover to `get.geojs.io`.
 * @param {string} ip
 */
async function lookupGeoIp(ip) {
  if (!ip || isLoopbackOrPrivateIp(ip)) return null;

  const cached = geoCache.get(ip);
  if (cached && Date.now() - cached.savedAt < GEO_CACHE_TTL_MS) {
    return cached.location;
  }

  let location = null;

  // Primary: ipwho.is
  try {
    const d = await fetchJsonWithTimeout(`https://ipwho.is/${encodeURIComponent(ip)}`);
    if (d && d.success !== false && d.country) {
      location = {
        city: d.city || null,
        region: d.region || null,
        regionCode: d.region_code || null,
        country: d.country || null,
        countryCode: d.country_code || null,
        latitude: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
        longitude: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
        isp: d.connection?.isp || d.connection?.org || null,
        asn: d.connection?.asn || null,
        visitorTimezone: d.timezone?.id || null,
      };
    }
  } catch (_) {
    // Fall through to secondary GeoJS provider
  }

  // Fallback: get.geojs.io
  if (!location) {
    try {
      const g = await fetchJsonWithTimeout(
        `https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`
      );
      if (g && g.country) {
        location = {
          city: g.city || null,
          region: g.region || null,
          regionCode: null,
          country: g.country || null,
          countryCode: g.country_code || null,
          latitude: Number.isFinite(Number(g.latitude)) ? Number(g.latitude) : null,
          longitude: Number.isFinite(Number(g.longitude)) ? Number(g.longitude) : null,
          isp: g.organization_name || g.organization || null,
          asn: Number.isFinite(Number(g.asn)) ? Number(g.asn) : null,
          visitorTimezone: g.timezone || null,
        };
      }
    } catch (_) {
      location = null;
    }
  }

  if (location) {
    if (geoCache.size >= 2000) {
      const oldestKey = geoCache.keys().next().value;
      geoCache.delete(oldestKey);
    }
    geoCache.set(ip, { savedAt: Date.now(), location });
  }

  return location;
}

function enrichVisitLocationAsync(entry) {
  if (!entry || !entry.ip || isLoopbackOrPrivateIp(entry.ip) || entry.location) {
    return;
  }
  const tableName = sourceToTable(entry.source);
  lookupGeoIp(entry.ip)
    .then((loc) => {
      if (loc) {
        entry.location = loc;
        if (db && entry.id) dbUpdateVisitLocation(db, entry.id, loc, tableName);
        return persistVisitStore();
      }
    })
    .catch(() => {});
}

/* ------------------------------------------------------------------ */
/*                      SQLITE INITIALIZATION                         */
/* ------------------------------------------------------------------ */

let db = null;
let salt = null;

function initDatabaseLayer() {
  salt = loadOrCreateSalt(SALT_FILE);
  db = openDatabase(DB_FILE);
  // Import the legacy JSON log into SQLite (idempotent on UUID).
  try {
    const legacy = visitStore?.visits || [];
    if (legacy.length > 0) {
      const { inserted, skipped } = migrateFromJson(db, legacy, salt);
      console.log(
        `[visits-db] Migração visits.json → visits.db: inseridas=${inserted} ignoradas=${skipped}`
      );
    } else {
      console.log('[visits-db] Nenhum registro legado para migrar.');
    }
  } catch (err) {
    console.error('[visits-db] Falha ao migrar visits.json:', err);
  }
}

/* ------------------------------------------------------------------ */
/*                    RATE LIMITER (in-memory sliding)                */
/* ------------------------------------------------------------------ */

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMITS = Object.freeze({
  '/api/visit': 30,
  '/api/visits': 60,
  '/api/stats': 60,
  '/api/health': 120,
});
const rateBuckets = new Map();

function checkRateLimit(bucketKey, limit) {
  const now = Date.now();
  const arr = rateBuckets.get(bucketKey) || [];
  // Drop timestamps outside the sliding window
  const fresh = arr.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (fresh.length >= limit) {
    rateBuckets.set(bucketKey, fresh);
    const retryAfter = Math.ceil(
      (RATE_LIMIT_WINDOW_MS - (now - fresh[0])) / 1000
    );
    return { ok: false, retryAfter: Math.max(1, retryAfter) };
  }
  fresh.push(now);
  rateBuckets.set(bucketKey, fresh);
  // Occasional cleanup of stale keys to keep the map bounded
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) {
      if (v.length === 0 || now - v[v.length - 1] > RATE_LIMIT_WINDOW_MS * 5) {
        rateBuckets.delete(k);
      }
    }
  }
  return { ok: true };
}

// Serialized state & atomic file persistence
let visitStore = {
  totalVisits: 0,
  uniqueIps: 0,
  countries: {},
  updatedAt: new Date().toISOString(),
  visits: [],
};

let writeChain = Promise.resolve();

async function initVisitStore() {
  try {
    const content = await fs.readFile(VISITS_FILE, 'utf8');
    const parsed = JSON.parse(content);
    if (parsed && Array.isArray(parsed.visits)) {
      visitStore = parsed;
      recomputeSummary();
      for (const v of visitStore.visits) {
        enrichVisitLocationAsync(v);
      }
      return;
    }
  } catch (_) {
    // Initialize fresh visits.json below
  }
  await persistVisitStore();
}

function recomputeSummary() {
  visitStore.totalVisits = visitStore.visits.length;
  const unique = new Set(
    visitStore.visits.map((v) => v.ip).filter((ip) => ip && ip !== 'unknown')
  );
  visitStore.uniqueIps = unique.size;

  const countries = {};
  for (const v of visitStore.visits) {
    const code = v.location?.countryCode || v.location?.country;
    if (code) countries[code] = (countries[code] || 0) + 1;
  }
  visitStore.countries = countries;
  visitStore.updatedAt = new Date().toISOString();
}

function persistVisitStore() {
  writeChain = writeChain
    .then(async () => {
      recomputeSummary();
      const tmpPath = `${VISITS_FILE}.tmp`;
      const payload = `${JSON.stringify(visitStore, null, 2)}\n`;
      await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpPath, VISITS_FILE);
    })
    .catch((err) => {
      console.error('[visits] Falha ao salvar visits.json:', err);
    });
  return writeChain;
}

/**
 * Records a page visit (deduplicating rapid GET / + POST /api/visit pairs)
 * or upgrades a loopback tunnel IP when the client resolves its public IP.
 *
 * `tableName` routes the DB write to either `visits` (staging) or
 * `production_visits` (live traffic from bitcoin.thermometron.site). It is
 * picked by the caller via `getVisitsTable(req)` so this function stays
 * decoupled from HTTP internals. The decision is also mirrored on the
 * in-memory entry as `entry.source` ('staging' | 'production') so async
 * enrichment and later IP upgrades route to the correct table.
 */
async function recordOrUpgradeVisit({
  serverIp,
  clientIp,
  visitId,
  pathname,
  userAgent,
  tableName = 'visits',
}) {
  const now = new Date();
  const nowMs = now.getTime();
  const safeUa = String(userAgent || '').slice(0, 220);
  const source = tableToSource(tableName);

  // Ignore internal curl/uptime probes from localhost CLI verification if marked
  if (reqIsInternalProbe(safeUa)) {
    return { recorded: false, needsClientIp: false, visitId: null };
  }

  const validClientIp =
    clientIp && !isLoopbackOrPrivateIp(normalizeIp(clientIp))
      ? normalizeIp(clientIp)
      : '';
  const effectiveIp = !isLoopbackOrPrivateIp(serverIp)
    ? serverIp
    : validClientIp || serverIp || '127.0.0.1';

  // Case 1: Upgrade an existing recent visit by visitId with resolved public IP
  if (visitId && validClientIp) {
    for (let i = visitStore.visits.length - 1; i >= 0; i--) {
      const entry = visitStore.visits[i];
      if (entry.id === visitId) {
        entry.ip = validClientIp;
        await persistVisitStore();
        const entryTable = sourceToTable(entry.source);
        if (db) dbUpgradeVisitIp(db, entry.id, validClientIp, hashIp(validClientIp, salt), entryTable);
        enrichVisitLocationAsync(entry);
        return { recorded: true, needsClientIp: false, visitId: entry.id };
      }
    }
  }

  // Case 2: Deduplicate within 12s window (e.g., GET / followed 100ms later by POST /api/visit)
  for (let i = visitStore.visits.length - 1; i >= 0; i--) {
    const prev = visitStore.visits[i];
    const prevMs = Date.parse(prev.timestampUtc);
    if (nowMs - prevMs > DEDUP_WINDOW_MS) break;

    const sameSession =
      prev.userAgent === safeUa &&
      (prev.ip === effectiveIp || isLoopbackOrPrivateIp(prev.ip));

    if (sameSession) {
      if (isLoopbackOrPrivateIp(prev.ip) && !isLoopbackOrPrivateIp(effectiveIp)) {
        prev.ip = effectiveIp;
        await persistVisitStore();
        const prevTable = sourceToTable(prev.source);
        if (db) dbUpgradeVisitIp(db, prev.id, effectiveIp, hashIp(effectiveIp, salt), prevTable);
        enrichVisitLocationAsync(prev);
      }
      return {
        recorded: false,
        needsClientIp: isLoopbackOrPrivateIp(prev.ip),
        visitId: prev.id,
      };
    }
  }

  // Case 3: Append new visit entry (dual-write: visits.json + visits.db)
  const id = crypto.randomUUID();
  const entry = {
    id,
    ip: effectiveIp,
    location: null,
    date: brtDateFormatter.format(now),
    time: brtTimeFormatter.format(now),
    timezone: TIMEZONE,
    timestampUtc: now.toISOString(),
    path: pathname || '/',
    userAgent: safeUa,
    source, // 'production' | 'staging' — drives downstream table routing
  };

  visitStore.visits.push(entry);
  await persistVisitStore();

  if (db) {
    try {
      dbInsertVisit(
        db,
        {
          uuid: entry.id,
          ip_address: entry.ip,
          ip_hash: hashIp(entry.ip, salt),
          user_agent: entry.userAgent,
          referrer: null,
          page_views: 1,
          path: entry.path,
          created_at: entry.timestampUtc,
          last_seen: entry.timestampUtc,
          metadata: { source: 'beacon', env: source, timezone: TIMEZONE },
        },
        tableName
      );
    } catch (err) {
      console.error('[visits-db] Falha ao inserir visita no SQLite:', err);
    }
  }

  enrichVisitLocationAsync(entry);

  return {
    recorded: true,
    needsClientIp: isLoopbackOrPrivateIp(effectiveIp),
    visitId: id,
  };
}

function reqIsInternalProbe(ua) {
  return ua.includes('InternalHealthCheck/1.0');
}

/* ------------------------------------------------------------------ */
/*                         API HELPERS                                */
/* ------------------------------------------------------------------ */

function resolveCorsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== 'string') return null;
  if (CORS_ALLOWLIST.has(origin)) return origin;
  try {
    const { hostname } = new URL(origin);
    if (CORS_ALLOW_SUFFIXES.some((s) => hostname.endsWith(s))) return origin;
  } catch (_) {
    return null;
  }
  return null;
}

function writeJson(req, res, status, payload) {
  const corsOrigin = resolveCorsOrigin(req);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
    headers['Access-Control-Allow-Credentials'] = 'false';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

function writeJsonError(req, res, status, code, message, extra = {}) {
  writeJson(req, res, status, { success: false, error: { code, message, ...extra } });
}

function handleCorsPreflight(req, res) {
  const corsOrigin = resolveCorsOrigin(req);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
  if (corsOrigin) headers['Access-Control-Allow-Origin'] = corsOrigin;
  res.writeHead(204, headers);
  res.end();
}

function applyRateLimit(req, res, bucketPath) {
  const limit = RATE_LIMITS[bucketPath];
  if (!limit) return true;
  const ip = extractRequestIp(req);
  const { ok, retryAfter } = checkRateLimit(`${bucketPath}|${ip}`, limit);
  if (!ok) {
    res.setHeader?.('Retry-After', String(retryAfter));
    writeJsonError(req, res, 429, 'rate_limited', 'Too many requests', {
      retry_after_seconds: retryAfter,
    });
    return false;
  }
  return true;
}

function hasNewSchemaMarkers(body) {
  if (!body || typeof body !== 'object') return false;
  return (
    typeof body.ip_address === 'string' ||
    typeof body.user_agent === 'string' ||
    typeof body.referrer === 'string' ||
    typeof body.country === 'string' ||
    typeof body.city === 'string' ||
    body.metadata !== undefined
  );
}

function parseQuery(parsedUrl) {
  const q = parsedUrl.searchParams;
  return {
    page: q.get('page') || undefined,
    limit: q.get('limit') || undefined,
    country: q.get('country') || undefined,
    countryCode: q.get('country_code') || undefined,
    dateFrom: q.get('date_from') || undefined,
    dateTo: q.get('date_to') || undefined,
  };
}

function readJsonBody(req, maxBytes = 4096) {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        req.destroy();
        resolve({});
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    // CORS preflight for all /api/* endpoints
    if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      handleCorsPreflight(req, res);
      return;
    }

    // 1a. Visit Beacon API (`POST /api/visit`) — accepts BOTH the legacy
    //     frontend beacon payload `{path, visitId, clientIp}` AND the
    //     richer direct-insert schema `{ip_address, user_agent, referrer,
    //     country, region, city, latitude, longitude, metadata}`.
    if (pathname === '/api/visit' && req.method === 'POST') {
      if (!applyRateLimit(req, res, '/api/visit')) return;

      const body = await readJsonBody(req, 16 * 1024);

      // Branch A: NEW schema — direct DB insert from trusted upstream caller.
      // The HTTP-observed IP is still captured as the authoritative source;
      // the body-supplied ip_address is kept as metadata.reported_ip to
      // avoid trusting client-forged addresses.
      if (hasNewSchemaMarkers(body)) {
        if (!db) {
          writeJsonError(req, res, 503, 'db_unavailable', 'Database not initialized');
          return;
        }
        const tableName = getVisitsTable(req);
        const observedIp = extractRequestIp(req);
        const ipAddress =
          typeof body.ip_address === 'string' && body.ip_address.trim()
            ? body.ip_address.trim().slice(0, 64)
            : observedIp;
        const userAgent =
          typeof body.user_agent === 'string'
            ? body.user_agent.slice(0, 500)
            : req.headers['user-agent'] || null;

        try {
          const result = dbInsertVisit(
            db,
            {
              ip_address: ipAddress,
              ip_hash: hashIp(ipAddress, salt),
              user_agent: userAgent,
              referrer: typeof body.referrer === 'string' ? body.referrer.slice(0, 500) : null,
              country: typeof body.country === 'string' ? body.country.slice(0, 80) : null,
              country_code:
                typeof body.country_code === 'string' ? body.country_code.slice(0, 8) : null,
              region: typeof body.region === 'string' ? body.region.slice(0, 120) : null,
              region_code:
                typeof body.region_code === 'string' ? body.region_code.slice(0, 16) : null,
              city: typeof body.city === 'string' ? body.city.slice(0, 120) : null,
              latitude: Number.isFinite(Number(body.latitude)) ? Number(body.latitude) : null,
              longitude: Number.isFinite(Number(body.longitude)) ? Number(body.longitude) : null,
              page_views: Number.isInteger(body.page_views) ? body.page_views : 1,
              visit_duration: Number.isInteger(body.visit_duration) ? body.visit_duration : null,
              path: typeof body.path === 'string' ? body.path.slice(0, 120) : null,
              metadata: {
                ...(body.metadata && typeof body.metadata === 'object' ? body.metadata : {}),
                observed_ip: observedIp,
                reported_ip: typeof body.ip_address === 'string' ? body.ip_address : null,
                env: tableToSource(tableName),
                source: 'api',
              },
            },
            tableName
          );
          writeJson(req, res, 201, {
            success: true,
            visit_id: result.id,
            uuid: result.uuid,
            table: result.table,
            env: tableToSource(result.table),
            message: result.inserted ? 'Visit recorded' : 'Visit already existed',
          });
        } catch (err) {
          console.error('[api] POST /api/visit (new schema) error:', err);
          writeJsonError(req, res, 500, 'internal_error', 'Failed to record visit');
        }
        return;
      }

      // Branch B: LEGACY frontend beacon path. Preserves the response shape
      // `{ok, needsClientIp, visitId}` consumed by js/main.js:recordSiteVisit().
      const serverIp = extractRequestIp(req);
      const tableName = getVisitsTable(req);
      const result = await recordOrUpgradeVisit({
        serverIp,
        clientIp: typeof body.clientIp === 'string' ? body.clientIp : '',
        visitId: typeof body.visitId === 'string' ? body.visitId : '',
        pathname: typeof body.path === 'string' ? body.path.slice(0, 120) : '/',
        userAgent: req.headers['user-agent'] || '',
        tableName,
      });

      writeJson(req, res, 200, {
        ok: true,
        success: true,
        needsClientIp: result.needsClientIp,
        visitId: result.visitId,
        visit_id: result.visitId,
        env: tableToSource(tableName),
      });
      return;
    }

    // 1b. GET /api/visits — paginated listing with public IP masking.
    //     Accepts `?filter=production|staging|all` (default: all).
    if (pathname === '/api/visits' && req.method === 'GET') {
      if (!applyRateLimit(req, res, '/api/visits')) return;
      if (!db) {
        writeJsonError(req, res, 503, 'db_unavailable', 'Database not initialized');
        return;
      }
      try {
        const q = parseQuery(parsedUrl);
        const filter = parsedUrl.searchParams.get('filter') || 'all';
        const listing = dbListVisits(db, { ...q, filter });
        writeJson(req, res, 200, {
          success: true,
          filter: listing.filter,
          page: listing.page,
          limit: listing.limit,
          total: listing.total,
          visits: listing.visits.map(sanitizeVisitForPublic),
        });
      } catch (err) {
        console.error('[api] GET /api/visits error:', err);
        writeJsonError(req, res, 500, 'internal_error', 'Failed to list visits');
      }
      return;
    }

    // 1c. GET /api/stats — aggregated metrics.
    //     Accepts `?filter=production|staging|all` (default: all).
    if (pathname === '/api/stats' && req.method === 'GET') {
      if (!applyRateLimit(req, res, '/api/stats')) return;
      if (!db) {
        writeJsonError(req, res, 503, 'db_unavailable', 'Database not initialized');
        return;
      }
      try {
        const filter = parsedUrl.searchParams.get('filter') || 'all';
        writeJson(req, res, 200, { success: true, ...dbGetStats(db, filter) });
      } catch (err) {
        console.error('[api] GET /api/stats error:', err);
        writeJsonError(req, res, 500, 'internal_error', 'Failed to compute stats');
      }
      return;
    }

    // 1d. GET /api/health — liveness, uptime and DB sanity (per-table counts).
    if (pathname === '/api/health' && req.method === 'GET') {
      if (!applyRateLimit(req, res, '/api/health')) return;
      const uptimeSeconds = Math.floor((Date.now() - SERVER_STARTED_AT) / 1000);
      let dbOk = false;
      let rowCount = null;
      const perTable = {};
      try {
        if (db) {
          let total = 0;
          for (const t of VISITS_TABLES) {
            const n = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n) || 0;
            perTable[t] = n;
            total += n;
          }
          rowCount = total;
          dbOk = true;
        }
      } catch (err) {
        console.error('[api] GET /api/health DB probe failed:', err);
      }
      writeJson(req, res, dbOk ? 200 : 503, {
        success: dbOk,
        status: dbOk ? 'ok' : 'degraded',
        uptime_seconds: uptimeSeconds,
        database: { connected: dbOk, visit_count: rowCount, per_table: perTable },
        json_log: { visits: visitStore.visits.length },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    // 2. Security Guard: Block hidden files & private server/visit files
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const segments = relPath.split('/');
    if (
      segments.some((seg) => seg.startsWith('.')) ||
      FORBIDDEN_BASENAMES.has(path.basename(relPath).toLowerCase())
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }

    const filePath = path.resolve(ROOT_DIR, relPath);
    if (!filePath.startsWith(`${ROOT_DIR}${path.sep}`)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext];
    if (!mime) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    let stat;
    try {
      stat = await fs.stat(filePath);
      if (!stat.isFile()) throw new Error('Not a file');
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    // 3. Log HTML page visits on GET / or /index.html
    if (req.method === 'GET' && ext === '.html') {
      const serverIp = extractRequestIp(req);
      const tableName = getVisitsTable(req);
      await recordOrUpgradeVisit({
        serverIp,
        clientIp: '',
        visitId: '',
        pathname,
        userAgent: req.headers['user-agent'] || '',
        tableName,
      });
    }

    // 4. Conditional Last-Modified / 304 support + Static delivery
    const lastModified = stat.mtime.toUTCString();
    if (req.headers['if-modified-since'] === lastModified) {
      res.writeHead(304, { 'Last-Modified': lastModified });
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Last-Modified': lastModified,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const data = await fs.readFile(filePath);
    res.end(data);
  } catch (err) {
    console.error('[server] Erro inesperado:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('500 Internal Server Error');
  }
});

await initVisitStore();
initDatabaseLayer();
server.listen(PORT, HOST, () => {
  console.log(
    `[btc-thermo-server] Escutando em http://${HOST}:${PORT} (visits -> ${VISITS_FILE} + ${DB_FILE})`
  );
});
