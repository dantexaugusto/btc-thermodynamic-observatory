/**
 * Integration tests for the staging-vs-production dual-table split.
 * Spins up an isolated test server (temp DB, salt, json log) and asserts:
 *   1. `getVisitsTable(req)` correctly classifies Origin & Host header values.
 *   2. Both `visits` and `production_visits` tables exist at boot.
 *   3. POST /api/visit with Origin=bitcoin.thermometron.site lands in
 *      `production_visits` and NOT in `visits`.
 *   4. POST /api/visit with no/local Origin lands in `visits` and NOT in
 *      `production_visits`.
 *   5. GET /api/stats?filter=production|staging|all returns per-env counts
 *      consistent with the dual-write.
 *   6. GET /api/health reports per_table counts for both tables.
 *   7. Backward compat: the legacy frontend beacon shape still works and
 *      routes to the correct table based on request origin.
 */

import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  getVisitsTable,
  resolveFilterTables,
  openDatabase,
  insertVisit,
  getByUuid,
  getStats,
  listVisits,
  VISITS_TABLES,
} from './db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 18090;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join(__dirname, 'test-dual.db');
const SALT_FILE = path.join(__dirname, '.test-dual-salt');
const JSON_FILE = path.join(__dirname, 'test-dual.json');
const UNIT_DB = path.join(__dirname, 'test-dual-unit.db');

async function cleanup() {
  const files = [
    DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`, `${DB_FILE}-journal`,
    SALT_FILE, JSON_FILE, `${JSON_FILE}.tmp`,
    UNIT_DB, `${UNIT_DB}-wal`, `${UNIT_DB}-shm`, `${UNIT_DB}-journal`,
  ];
  for (const f of files) {
    try { await fs.unlink(f); } catch (_) {}
  }
}

async function startServer() {
  const srv = spawn('node', ['server.mjs'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_FILE,
      SALT_FILE,
      VISITS_FILE: JSON_FILE,
    },
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  srv.stderr.on('data', (c) => { err += c.toString(); });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return srv;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  srv.kill();
  throw new Error(`Server did not start. stderr: ${err}`);
}

async function postVisit(payload, headers = {}) {
  const res = await fetch(`${BASE}/api/visit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { data = text; }
  return { status: res.status, data };
}

async function getJson(endpoint, headers = {}) {
  const res = await fetch(`${BASE}${endpoint}`, { headers });
  const text = await res.text();
  return { status: res.status, data: JSON.parse(text) };
}

function countRow(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n) || 0;
}

/* -------------------- UNIT TESTS -------------------- */

function unitTestRouting() {
  // Origin-based
  assert.equal(getVisitsTable({ headers: { origin: 'https://bitcoin.thermometron.site' } }), 'production_visits');
  assert.equal(getVisitsTable({ headers: { origin: 'https://www.bitcoin.thermometron.site/path' } }), 'production_visits');
  assert.equal(getVisitsTable({ headers: { origin: 'https://BITCOIN.THERMOMETRON.SITE' } }), 'production_visits', 'case insensitive');

  // Host-based (same-origin direct access)
  assert.equal(getVisitsTable({ headers: { host: 'bitcoin.thermometron.site' } }), 'production_visits');
  assert.equal(getVisitsTable({ headers: { host: 'bitcoin.thermometron.site:443' } }), 'production_visits');

  // Staging cases
  assert.equal(getVisitsTable({ headers: { origin: 'http://localhost:8080' } }), 'visits');
  assert.equal(getVisitsTable({ headers: { origin: 'https://0xabc123.diode.link' } }), 'visits');
  assert.equal(getVisitsTable({ headers: { host: '127.0.0.1:8080' } }), 'visits');
  assert.equal(getVisitsTable({ headers: {} }), 'visits');
  assert.equal(getVisitsTable(null), 'visits');
  assert.equal(getVisitsTable(undefined), 'visits');

  // Malformed origin falls through to host
  assert.equal(getVisitsTable({ headers: { origin: 'not-a-url', host: 'bitcoin.thermometron.site' } }), 'production_visits');

  // Must NOT match impostor hostnames that merely contain the substring
  assert.equal(getVisitsTable({ headers: { origin: 'https://evil-bitcoin.thermometron.site.attacker.com' } }), 'visits',
    'impostor suffix MUST route to staging, not production');
}

function unitTestFilterTables() {
  assert.deepEqual(resolveFilterTables('production'), ['production_visits']);
  assert.deepEqual(resolveFilterTables('staging'), ['visits']);
  assert.deepEqual(resolveFilterTables('all'), ['visits', 'production_visits']);
  assert.deepEqual(resolveFilterTables(undefined), ['visits', 'production_visits']);
  assert.deepEqual(resolveFilterTables('garbage'), ['visits', 'production_visits']);
}

function unitTestDbIsolation() {
  const db = openDatabase(UNIT_DB);
  try {
    // Both tables exist at boot.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
    for (const t of VISITS_TABLES) {
      assert.ok(tables.includes(t), `Table ${t} should exist at boot`);
    }

    const r1 = insertVisit(db, { uuid: 'staging-uuid-1', ip_address: '1.2.3.4', path: '/' }, 'visits');
    const r2 = insertVisit(db, { uuid: 'prod-uuid-1', ip_address: '5.6.7.8', path: '/' }, 'production_visits');
    assert.equal(r1.table, 'visits');
    assert.equal(r2.table, 'production_visits');

    // Same UUID in both tables: allowed because UNIQUE is per-table.
    insertVisit(db, { uuid: 'shared-uuid', ip_address: '9.9.9.9', path: '/' }, 'visits');
    const same = insertVisit(db, { uuid: 'shared-uuid', ip_address: '9.9.9.9', path: '/' }, 'production_visits');
    assert.equal(same.inserted, true, 'Same UUID in a different table should be a new insert');

    // Lookup by uuid is table-scoped.
    assert.ok(getByUuid(db, 'staging-uuid-1', 'visits'));
    assert.equal(getByUuid(db, 'staging-uuid-1', 'production_visits'), null,
      'staging uuid must NOT leak into production_visits');
    assert.ok(getByUuid(db, 'prod-uuid-1', 'production_visits'));
    assert.equal(getByUuid(db, 'prod-uuid-1', 'visits'), null,
      'production uuid must NOT leak into visits');

    // getStats with filter respects isolation.
    const sAll = getStats(db, 'all');
    const sProd = getStats(db, 'production');
    const sStag = getStats(db, 'staging');
    assert.equal(sAll.total_visits, 4, 'all = 2 staging + 2 production');
    assert.equal(sProd.total_visits, 2, 'production = 2');
    assert.equal(sStag.total_visits, 2, 'staging = 2');
    assert.deepEqual(sAll.by_environment, { staging: 2, production: 2 });

    // listVisits respects filter.
    const lProd = listVisits(db, { filter: 'production' });
    assert.equal(lProd.total, 2);
    assert.equal(lProd.filter, 'production');
    for (const v of lProd.visits) {
      assert.equal(v.source, 'production');
    }

    const lStag = listVisits(db, { filter: 'staging' });
    assert.equal(lStag.total, 2);
    for (const v of lStag.visits) {
      assert.equal(v.source, 'staging');
    }

    const lAll = listVisits(db, { filter: 'all' });
    assert.equal(lAll.total, 4);
    assert.equal(lAll.filter, 'all');
    const sources = new Set(lAll.visits.map((v) => v.source));
    assert.ok(sources.has('staging') && sources.has('production'));
  } finally {
    db.close();
  }
}

/* -------------------- INTEGRATION TESTS -------------------- */

async function integrationTests() {
  // 1. Boot schema: both tables empty.
  {
    const db = new DatabaseSync(DB_FILE);
    try {
      for (const t of VISITS_TABLES) {
        assert.equal(countRow(db, t), 0, `${t} should be empty at boot`);
      }
    } finally {
      db.close();
    }
  }

  // 2. Production POST (Origin header): row lands in production_visits only.
  const prodRes = await postVisit(
    { ip_address: '203.0.113.50', user_agent: 'ProdAgent/1.0', country: 'Brazil', country_code: 'BR', path: '/' },
    { Origin: 'https://bitcoin.thermometron.site' }
  );
  assert.equal(prodRes.status, 201);
  assert.equal(prodRes.data.env, 'production');
  assert.equal(prodRes.data.table, 'production_visits');

  // 3. Staging POST (no Origin): row lands in visits only.
  const stagRes = await postVisit(
    { ip_address: '198.51.100.20', user_agent: 'StagAgent/1.0', country: 'Germany', country_code: 'DE', path: '/' }
  );
  assert.equal(stagRes.status, 201);
  assert.equal(stagRes.data.env, 'staging');
  assert.equal(stagRes.data.table, 'visits');

  // 4. Verify DB isolation directly.
  {
    const db = new DatabaseSync(DB_FILE);
    try {
      assert.equal(countRow(db, 'production_visits'), 1, 'exactly one production row');
      assert.equal(countRow(db, 'visits'), 1, 'exactly one staging row');
      const prod = db.prepare(`SELECT * FROM production_visits`).get();
      const stag = db.prepare(`SELECT * FROM visits`).get();
      assert.equal(prod.user_agent, 'ProdAgent/1.0');
      assert.equal(stag.user_agent, 'StagAgent/1.0');
    } finally {
      db.close();
    }
  }

  // 5. /api/stats?filter=* respects env boundary.
  const sAll = await getJson('/api/stats?filter=all');
  assert.equal(sAll.data.filter, 'all');
  assert.equal(sAll.data.total_visits, 2);
  assert.deepEqual(sAll.data.by_environment, { staging: 1, production: 1 });

  const sProd = await getJson('/api/stats?filter=production');
  assert.equal(sProd.data.filter, 'production');
  assert.equal(sProd.data.total_visits, 1);

  const sStag = await getJson('/api/stats?filter=staging');
  assert.equal(sStag.data.filter, 'staging');
  assert.equal(sStag.data.total_visits, 1);

  // Backward compat: no filter param = 'all'
  const sDefault = await getJson('/api/stats');
  assert.equal(sDefault.data.filter, 'all');
  assert.equal(sDefault.data.total_visits, 2);

  // 6. /api/visits filter + source label.
  const vProd = await getJson('/api/visits?filter=production');
  assert.equal(vProd.data.filter, 'production');
  assert.equal(vProd.data.visits.length, 1);
  assert.equal(vProd.data.visits[0].source, 'production');

  const vStag = await getJson('/api/visits?filter=staging');
  assert.equal(vStag.data.filter, 'staging');
  assert.equal(vStag.data.visits.length, 1);
  assert.equal(vStag.data.visits[0].source, 'staging');

  // 7. /api/health exposes per-table counts.
  const health = await getJson('/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.data.database.per_table, { visits: 1, production_visits: 1 });
  assert.equal(health.data.database.visit_count, 2);

  // 8. Legacy beacon branch also routes by origin.
  const beaconProd = await postVisit(
    { path: '/' },
    {
      Origin: 'https://bitcoin.thermometron.site',
      'User-Agent': 'LegacyBeaconProd/1.0',
    }
  );
  assert.equal(beaconProd.status, 200);
  assert.equal(beaconProd.data.ok, true);
  assert.equal(beaconProd.data.env, 'production');

  // 9. Impostor origin (contains the string but is not the real domain) stays in staging.
  const impostor = await postVisit(
    { ip_address: '192.0.2.99', user_agent: 'Impostor/1.0', path: '/' },
    { Origin: 'https://evil-bitcoin.thermometron.site.attacker.com' }
  );
  assert.equal(impostor.status, 201);
  assert.equal(impostor.data.env, 'staging',
    'Impostor origin that merely contains the production string must route to STAGING');

  // Final tally reflects every write.
  const final = await getJson('/api/stats?filter=all');
  assert.equal(final.data.by_environment.production, 2, '2 production writes (1 schema + 1 legacy beacon)');
  assert.ok(final.data.by_environment.staging >= 2, 'at least 2 staging writes (schema + impostor)');
}

/* -------------------- RUNNER -------------------- */

async function main() {
  let passed = 0;
  let failed = 0;
  async function run(name, fn) {
    try {
      await fn();
      console.log(`✅ ${name}`);
      passed++;
    } catch (err) {
      console.error(`❌ ${name} -> ${err.message}`);
      console.error(err.stack);
      failed++;
    }
  }

  await cleanup();

  await run('unit: getVisitsTable routing', unitTestRouting);
  await run('unit: resolveFilterTables', unitTestFilterTables);
  await run('unit: dual-table DB isolation', unitTestDbIsolation);

  let srv;
  try {
    srv = await startServer();
    await run('integration: end-to-end dual-table routing', integrationTests);
  } catch (err) {
    console.error('server startup failed:', err);
    failed++;
  } finally {
    if (srv) srv.kill();
    await new Promise((r) => setTimeout(r, 150));
    await cleanup();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
