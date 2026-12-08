/**
 * @fileoverview Zero-Dependency SQLite layer for visitor telemetry.
 *
 * Uses Node.js built-in `node:sqlite` (stable since v22; shipped in v26).
 * NO npm packages, NO native builds — complies with AGENTS.md invariants
 * (§3.1 "Zero Build Step & Zero Dependências Externas").
 *
 * The schema preserves the legacy `visits.json` UUID in `visits.uuid` so
 * that import from the JSON log is idempotent and dual-writes from
 * `server.mjs` can mirror a single logical visit into both stores.
 *
 * GDPR note: raw IPs remain in the private DB (chmod 0600, 403 on HTTP)
 * for operator debugging, but public API responses MUST surface only
 * `ip_hash` (HMAC-SHA256 with persistent salt) via `sanitizeVisitForPublic`.
 */

import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS visits (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid            TEXT    UNIQUE,
  ip_address      TEXT    NOT NULL,
  ip_hash         TEXT,
  user_agent      TEXT,
  referrer        TEXT,
  country         TEXT,
  country_code    TEXT,
  region          TEXT,
  region_code     TEXT,
  city            TEXT,
  latitude        REAL,
  longitude       REAL,
  isp             TEXT,
  asn             INTEGER,
  page_views      INTEGER NOT NULL DEFAULT 1,
  visit_duration  INTEGER,
  path            TEXT,
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  metadata        TEXT
);

CREATE INDEX IF NOT EXISTS idx_visits_created_at   ON visits(created_at);
CREATE INDEX IF NOT EXISTS idx_visits_country_code ON visits(country_code);
CREATE INDEX IF NOT EXISTS idx_visits_ip_hash      ON visits(ip_hash);
CREATE INDEX IF NOT EXISTS idx_visits_uuid         ON visits(uuid);
`;

/**
 * Opens (or creates) the SQLite file with WAL journaling and secure perms.
 * @param {string} dbPath absolute path to .db file
 */
export function openDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch (_) {
    /* best effort; non-POSIX hosts are irrelevant for our VPS deploy */
  }
  return db;
}

/**
 * Deterministic truncated HMAC-SHA256 of an IP using the persistent salt.
 * 16 hex chars ≈ 64 bits — plenty for uniqueness without full reversibility.
 */
export function hashIp(ip, salt) {
  if (!ip || typeof ip !== 'string') return null;
  return crypto
    .createHmac('sha256', salt)
    .update(ip)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Loads an existing salt (chmod 0600) or generates and persists a new one.
 * Stored in a dotfile so it inherits the FORBIDDEN hidden-file security guard.
 */
export function loadOrCreateSalt(saltPath) {
  try {
    const raw = fs.readFileSync(saltPath);
    if (raw && raw.length >= 16) return raw;
  } catch (_) {
    /* fresh salt below */
  }
  const salt = crypto.randomBytes(32);
  fs.writeFileSync(saltPath, salt, { mode: 0o600 });
  return salt;
}

/* ------------------------------------------------------------------ */
/*                           CRUD HELPERS                             */
/* ------------------------------------------------------------------ */

/**
 * Inserts a new visit row. Idempotent on `uuid`: if the UUID already
 * exists, the row is NOT duplicated and the existing id is returned.
 *
 * @param {DatabaseSync} db
 * @param {object} v
 * @returns {{id:number, uuid:string, inserted:boolean}}
 */
export function insertVisit(db, v) {
  const uuid = v.uuid || crypto.randomUUID();
  const existing = db.prepare('SELECT id FROM visits WHERE uuid = ?').get(uuid);
  if (existing) return { id: existing.id, uuid, inserted: false };

  const stmt = db.prepare(`
    INSERT INTO visits (
      uuid, ip_address, ip_hash, user_agent, referrer,
      country, country_code, region, region_code, city,
      latitude, longitude, isp, asn,
      page_views, visit_duration, path,
      created_at, last_seen, metadata
    ) VALUES (
      @uuid, @ip_address, @ip_hash, @user_agent, @referrer,
      @country, @country_code, @region, @region_code, @city,
      @latitude, @longitude, @isp, @asn,
      @page_views, @visit_duration, @path,
      COALESCE(@created_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      COALESCE(@last_seen,  strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      @metadata
    )
  `);

  const info = stmt.run({
    uuid,
    ip_address: v.ip_address || '',
    ip_hash: v.ip_hash ?? null,
    user_agent: v.user_agent ?? null,
    referrer: v.referrer ?? null,
    country: v.country ?? null,
    country_code: v.country_code ?? null,
    region: v.region ?? null,
    region_code: v.region_code ?? null,
    city: v.city ?? null,
    latitude: Number.isFinite(v.latitude) ? v.latitude : null,
    longitude: Number.isFinite(v.longitude) ? v.longitude : null,
    isp: v.isp ?? null,
    asn: Number.isFinite(v.asn) ? v.asn : null,
    page_views: Number.isInteger(v.page_views) ? v.page_views : 1,
    visit_duration: Number.isInteger(v.visit_duration) ? v.visit_duration : null,
    path: v.path ?? null,
    created_at: v.created_at ?? null,
    last_seen: v.last_seen ?? null,
    metadata:
      v.metadata && typeof v.metadata === 'object'
        ? JSON.stringify(v.metadata)
        : typeof v.metadata === 'string'
          ? v.metadata
          : null,
  });

  return { id: Number(info.lastInsertRowid), uuid, inserted: true };
}

/**
 * Attaches enriched GeoIP location to an existing visit (by uuid).
 * Called asynchronously after `ipwho.is`/`geojs.io` resolves.
 */
export function updateVisitLocation(db, uuid, location) {
  if (!uuid || !location) return 0;
  const stmt = db.prepare(`
    UPDATE visits SET
      country       = COALESCE(@country,       country),
      country_code  = COALESCE(@country_code,  country_code),
      region        = COALESCE(@region,        region),
      region_code   = COALESCE(@region_code,   region_code),
      city          = COALESCE(@city,          city),
      latitude      = COALESCE(@latitude,      latitude),
      longitude     = COALESCE(@longitude,     longitude),
      isp           = COALESCE(@isp,           isp),
      asn           = COALESCE(@asn,           asn),
      last_seen     = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE uuid = @uuid
  `);
  const info = stmt.run({
    uuid,
    country: location.country ?? null,
    country_code: location.countryCode ?? null,
    region: location.region ?? null,
    region_code: location.regionCode ?? null,
    city: location.city ?? null,
    latitude: Number.isFinite(location.latitude) ? location.latitude : null,
    longitude: Number.isFinite(location.longitude) ? location.longitude : null,
    isp: location.isp ?? null,
    asn: Number.isFinite(location.asn) ? location.asn : null,
  });
  return Number(info.changes);
}

/**
 * Upgrades a loopback/private IP to the real public one once the browser
 * beacon reports it via cloudflare trace (second POST /api/visit call).
 */
export function upgradeVisitIp(db, uuid, ipAddress, ipHash) {
  if (!uuid || !ipAddress) return 0;
  const info = db
    .prepare(
      `UPDATE visits SET ip_address = ?, ip_hash = ?,
       last_seen = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE uuid = ?`
    )
    .run(ipAddress, ipHash ?? null, uuid);
  return Number(info.changes);
}

/**
 * Lists visits newest-first with optional filters. Returns both the paginated
 * slice and the total row count so callers can render pagination controls.
 */
export function listVisits(db, { page = 1, limit = 50, country, countryCode, dateFrom, dateTo } = {}) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 50));
  const offset = (safePage - 1) * safeLimit;

  const where = [];
  const params = {};
  if (country) {
    where.push('(country = @country OR country_code = @country)');
    params.country = country;
  }
  if (countryCode) {
    where.push('country_code = @countryCode');
    params.countryCode = countryCode;
  }
  if (dateFrom) {
    where.push('created_at >= @dateFrom');
    params.dateFrom = dateFrom;
  }
  if (dateTo) {
    where.push('created_at <= @dateTo');
    params.dateTo = dateTo;
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM visits ${whereSql}`)
    .get(params).n;

  const rows = db
    .prepare(
      `SELECT * FROM visits ${whereSql}
       ORDER BY datetime(created_at) DESC, id DESC
       LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: safeLimit, offset });

  return {
    page: safePage,
    limit: safeLimit,
    total: Number(total) || 0,
    visits: rows.map(deserializeMetadata),
  };
}

export function getById(db, id) {
  const row = db.prepare('SELECT * FROM visits WHERE id = ?').get(id);
  return row ? deserializeMetadata(row) : null;
}

export function getByUuid(db, uuid) {
  const row = db.prepare('SELECT * FROM visits WHERE uuid = ?').get(uuid);
  return row ? deserializeMetadata(row) : null;
}

/**
 * Aggregated statistics — single-query per section for cheap rendering.
 */
export function getStats(db) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM visits').get().n;
  const uniqueByIp = db
    .prepare(`SELECT COUNT(DISTINCT COALESCE(NULLIF(ip_hash,''), ip_address)) AS n FROM visits`)
    .get().n;

  const countries = db
    .prepare(
      `SELECT COALESCE(NULLIF(country_code,''), country, 'Unknown') AS country,
              COUNT(*) AS count
       FROM visits
       GROUP BY country
       ORDER BY count DESC, country ASC
       LIMIT 50`
    )
    .all();

  const dailyVisits = db
    .prepare(
      `SELECT substr(created_at, 1, 10) AS date, COUNT(*) AS count
       FROM visits
       GROUP BY date
       ORDER BY date DESC
       LIMIT 30`
    )
    .all();

  const topReferrers = db
    .prepare(
      `SELECT COALESCE(NULLIF(referrer,''), '(direct)') AS referrer,
              COUNT(*) AS count
       FROM visits
       GROUP BY referrer
       ORDER BY count DESC
       LIMIT 10`
    )
    .all();

  const topCities = db
    .prepare(
      `SELECT city, region, country_code, COUNT(*) AS count
       FROM visits
       WHERE city IS NOT NULL AND city <> ''
       GROUP BY city, region, country_code
       ORDER BY count DESC
       LIMIT 10`
    )
    .all();

  return {
    total_visits: Number(total) || 0,
    unique_visitors: Number(uniqueByIp) || 0,
    countries: countries.map((c) => ({ country: c.country, count: Number(c.count) })),
    daily_visits: dailyVisits.map((d) => ({ date: d.date, count: Number(d.count) })),
    top_referrers: topReferrers.map((r) => ({ referrer: r.referrer, count: Number(r.count) })),
    top_cities: topCities.map((c) => ({
      city: c.city,
      region: c.region,
      country_code: c.country_code,
      count: Number(c.count),
    })),
  };
}

function deserializeMetadata(row) {
  if (!row) return row;
  if (row.metadata && typeof row.metadata === 'string') {
    try {
      row.metadata = JSON.parse(row.metadata);
    } catch (_) {
      /* leave as raw string on malformed JSON */
    }
  }
  return row;
}

/**
 * Masks the raw `ip_address` for public consumers:
 *   - IPv4: keeps /24 prefix (e.g. 203.0.113.x)
 *   - IPv6: keeps /48 prefix (e.g. 2001:db8:1::)
 * Returns a new object — never mutates the DB row in place.
 */
export function sanitizeVisitForPublic(row) {
  if (!row) return row;
  const copy = { ...row };
  copy.ip_address = maskIp(row.ip_address);
  return copy;
}

function maskIp(ip) {
  if (!ip || typeof ip !== 'string') return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    return ip.replace(/\.\d+$/, '.x');
  }
  if (ip.includes(':')) {
    const parts = ip.split(':');
    return `${parts.slice(0, 3).join(':')}::`;
  }
  return 'redacted';
}

/* ------------------------------------------------------------------ */
/*                         JSON  →  SQLite  MIGRATION                 */
/* ------------------------------------------------------------------ */

/**
 * Idempotent import of legacy `visits.json` entries. Returns a summary
 * so the caller can log `{inserted, skipped}`. Safe to call on every
 * server start: duplicate UUIDs are skipped.
 */
export function migrateFromJson(db, legacyVisits, salt) {
  if (!Array.isArray(legacyVisits) || legacyVisits.length === 0) {
    return { inserted: 0, skipped: 0 };
  }
  const tx = db.prepare('BEGIN');
  const commit = db.prepare('COMMIT');
  const rollback = db.prepare('ROLLBACK');

  let inserted = 0;
  let skipped = 0;
  tx.run();
  try {
    for (const v of legacyVisits) {
      const loc = v.location || {};
      const { inserted: wasNew } = insertVisit(db, {
        uuid: v.id,
        ip_address: v.ip || '',
        ip_hash: v.ip ? hashIp(v.ip, salt) : null,
        user_agent: v.userAgent || null,
        referrer: null,
        country: loc.country || null,
        country_code: loc.countryCode || null,
        region: loc.region || null,
        region_code: loc.regionCode || null,
        city: loc.city || null,
        latitude: Number.isFinite(loc.latitude) ? loc.latitude : null,
        longitude: Number.isFinite(loc.longitude) ? loc.longitude : null,
        isp: loc.isp || null,
        asn: Number.isFinite(loc.asn) ? loc.asn : null,
        page_views: 1,
        visit_duration: null,
        path: v.path || '/',
        created_at: v.timestampUtc || null,
        last_seen: v.timestampUtc || null,
        metadata: {
          source: 'visits.json',
          timezone: v.timezone || null,
          localDate: v.date || null,
          localTime: v.time || null,
          visitorTimezone: loc.visitorTimezone || null,
        },
      });
      if (wasNew) inserted++;
      else skipped++;
    }
    commit.run();
  } catch (err) {
    rollback.run();
    throw err;
  }
  return { inserted, skipped };
}
