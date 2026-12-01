/**
 * @fileoverview Zero-Dependency Static HTTP Server & Atomic JSON Visit Logger.
 *
 * Serves the Bitcoin Thermodynamic Observatory on 127.0.0.1:8080 behind Diode/Proxy
 * and records every real site visit (IP, date, time in America/Sao_Paulo & UTC) to
 * `./visits.json` while blocking external HTTP access (403)
 * to private server/data files.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const VISITS_FILE = path.join(ROOT_DIR, 'visits.json');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 8080;
const TIMEZONE = 'America/Sao_Paulo';
const DEDUP_WINDOW_MS = 12_000;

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
  lookupGeoIp(entry.ip)
    .then((loc) => {
      if (loc) {
        entry.location = loc;
        return persistVisitStore();
      }
    })
    .catch(() => {});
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
 */
async function recordOrUpgradeVisit({
  serverIp,
  clientIp,
  visitId,
  pathname,
  userAgent,
}) {
  const now = new Date();
  const nowMs = now.getTime();
  const safeUa = String(userAgent || '').slice(0, 220);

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
        enrichVisitLocationAsync(prev);
      }
      return {
        recorded: false,
        needsClientIp: isLoopbackOrPrivateIp(prev.ip),
        visitId: prev.id,
      };
    }
  }

  // Case 3: Append new visit entry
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
  };

  visitStore.visits.push(entry);
  await persistVisitStore();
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

    // 1. Visit Beacon API (`POST /api/visit`)
    if (pathname === '/api/visit' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const serverIp = extractRequestIp(req);
      const result = await recordOrUpgradeVisit({
        serverIp,
        clientIp: typeof body.clientIp === 'string' ? body.clientIp : '',
        visitId: typeof body.visitId === 'string' ? body.visitId : '',
        pathname: typeof body.path === 'string' ? body.path.slice(0, 120) : '/',
        userAgent: req.headers['user-agent'] || '',
      });

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          ok: true,
          needsClientIp: result.needsClientIp,
          visitId: result.visitId,
        })
      );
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
      await recordOrUpgradeVisit({
        serverIp,
        clientIp: '',
        visitId: '',
        pathname,
        userAgent: req.headers['user-agent'] || '',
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
server.listen(PORT, HOST, () => {
  console.log(
    `[btc-thermo-server] Escutando em http://${HOST}:${PORT} (visits -> ${VISITS_FILE})`
  );
});
