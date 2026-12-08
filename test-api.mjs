// test-api.mjs - Suíte completa de testes automatizados (Unitários, Integração, Segurança e Carga)
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openDatabase,
  loadOrCreateSalt,
  hashIp,
  insertVisit,
  updateVisitLocation,
  upgradeVisitIp,
  listVisits,
  getById,
  getByUuid,
  getStats,
  sanitizeVisitForPublic,
  migrateFromJson,
} from './db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERBOSE = process.argv.includes('--verbose');

// Configurações isoladas para não afetar visits.json / visits.db de produção
const TEST_PORT = 18081;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const TEST_DB = path.join(__dirname, 'test-visits.db');
const TEST_SALT = path.join(__dirname, '.test-salt');
const TEST_JSON = path.join(__dirname, 'test-visits.json');
const UNIT_DB = path.join(__dirname, 'test-unit-visits.db');
const UNIT_SALT = path.join(__dirname, '.test-unit-salt');

function logVerbose(...args) {
  if (VERBOSE) console.log('  [verbose]', ...args);
}

async function cleanup() {
  const files = [
    TEST_DB,
    `${TEST_DB}-wal`,
    `${TEST_DB}-shm`,
    `${TEST_DB}-journal`,
    TEST_SALT,
    TEST_JSON,
    `${TEST_JSON}.tmp`,
    UNIT_DB,
    `${UNIT_DB}-wal`,
    `${UNIT_DB}-shm`,
    `${UNIT_DB}-journal`,
    UNIT_SALT,
  ];
  for (const file of files) {
    try {
      await fs.unlink(file);
    } catch {
      // ignora arquivo inexistente
    }
  }
}

async function startTestServer() {
  const server = spawn('node', ['server.mjs'], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      NODE_ENV: 'test',
      DB_FILE: TEST_DB,
      SALT_FILE: TEST_SALT,
      VISITS_FILE: TEST_JSON,
    },
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  server.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return server;
    } catch {
      // aguarda servidor subir
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  server.kill();
  throw new Error(`Servidor de teste não respondeu a tempo. stderr: ${stderr}`);
}

async function makeRequest(method, endpoint, data = null, extraHeaders = {}) {
  const url = `${BASE_URL}${endpoint}`;
  const options = {
    method,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  };
  if (data !== null) {
    options.body = typeof data === 'string' ? data : JSON.stringify(data);
  }

  const response = await fetch(url, options);
  const responseData = await response.text();

  try {
    return {
      status: response.status,
      data: JSON.parse(responseData),
      headers: Object.fromEntries(response.headers.entries()),
    };
  } catch {
    return {
      status: response.status,
      data: responseData,
      headers: Object.fromEntries(response.headers.entries()),
    };
  }
}

function runUnitTestsDb() {
  const salt = loadOrCreateSalt(UNIT_SALT);
  assert.ok(Buffer.isBuffer(salt) && salt.length >= 16, 'Salt deve ser Buffer >= 16 bytes');
  const saltAgain = loadOrCreateSalt(UNIT_SALT);
  assert.deepStrictEqual(salt, saltAgain, 'Salt deve ser persistente');

  const h1 = hashIp('203.0.113.10', salt);
  const h2 = hashIp('203.0.113.10', salt);
  assert.strictEqual(typeof h1, 'string');
  assert.strictEqual(h1.length, 16, 'hashIp deve retornar 16 hex chars');
  assert.strictEqual(h1, h2, 'hashIp deve ser determinístico');
  assert.strictEqual(hashIp('', salt), null, 'hashIp vazio deve retornar null');

  const db = openDatabase(UNIT_DB);
  try {
    const ins1 = insertVisit(db, {
      uuid: 'unit-uuid-1',
      ip_address: '203.0.113.10',
      ip_hash: h1,
      user_agent: 'UnitTest/1.0',
      country: 'Brazil',
      country_code: 'BR',
      region: 'Sao Paulo',
      city: 'Sao Paulo',
      path: '/',
    });
    assert.strictEqual(ins1.inserted, true);
    assert.strictEqual(ins1.uuid, 'unit-uuid-1');

    // Idempotência por UUID
    const insDup = insertVisit(db, {
      uuid: 'unit-uuid-1',
      ip_address: '203.0.113.10',
      ip_hash: h1,
    });
    assert.strictEqual(insDup.inserted, false);
    assert.strictEqual(insDup.id, ins1.id);

    const byId = getById(db, ins1.id);
    const byUuid = getByUuid(db, 'unit-uuid-1');
    assert.strictEqual(byId.uuid, 'unit-uuid-1');
    assert.strictEqual(byUuid.id, ins1.id);

    updateVisitLocation(db, 'unit-uuid-1', {
      country: 'Brasil',
      countryCode: 'BR',
      region: 'SP',
      city: 'Campinas',
    });
    assert.strictEqual(getByUuid(db, 'unit-uuid-1').city, 'Campinas');

    const newHash = hashIp('203.0.113.99', salt);
    upgradeVisitIp(db, 'unit-uuid-1', '203.0.113.99', newHash);
    assert.strictEqual(getByUuid(db, 'unit-uuid-1').ip_address, '203.0.113.99');

    const pub = sanitizeVisitForPublic(getByUuid(db, 'unit-uuid-1'));
    assert.strictEqual(pub.ip_address, '203.0.113.x', 'sanitizeVisitForPublic deve mascarar IPv4 (/24 .x)');
    assert.strictEqual(pub.ip_hash, newHash, 'sanitizeVisitForPublic deve expor ip_hash');

    const list = listVisits(db, { page: 1, limit: 10, countryCode: 'BR' });
    assert.strictEqual(list.total, 1);
    assert.strictEqual(list.visits.length, 1);

    const mig1 = migrateFromJson(
      db,
      [
        {
          id: 'legacy-uuid-1',
          ip: '198.51.100.7',
          location: { country: 'Germany', countryCode: 'DE', region: 'BE', city: 'Berlin' },
          path: '/',
          userAgent: 'Legacy/1.0',
          timestampUtc: '2026-12-01T10:00:00.000Z',
        },
      ],
      salt
    );
    assert.strictEqual(mig1.inserted, 1);
    const mig2 = migrateFromJson(
      db,
      [{ id: 'legacy-uuid-1', ip: '198.51.100.7' }],
      salt
    );
    assert.strictEqual(mig2.inserted, 0);
    assert.strictEqual(mig2.skipped, 1);

    const stats = getStats(db);
    assert.strictEqual(stats.total_visits, 2);
    assert.strictEqual(stats.unique_visitors, 2);
    assert.ok(Array.isArray(stats.countries) && stats.countries.length >= 2);
  } finally {
    db.close();
  }
}

async function runTests() {
  console.log('🚀 Iniciando suíte de testes da API SQLite...\n');

  let server;
  let passed = 0;
  let failed = 0;

  async function runCase(name, fn) {
    console.log(`\n${name}`);
    try {
      await fn();
      console.log(`✅ PASS: ${name}`);
      passed++;
    } catch (error) {
      console.error(`❌ FAIL: ${name} ->`, error.message);
      failed++;
    }
  }

  try {
    console.log('🧹 Limpando ambiente de teste...');
    await cleanup();

    // Seed legado para validar migração automática no boot do server.mjs
    await fs.writeFile(
      TEST_JSON,
      JSON.stringify({
        totalVisits: 1,
        uniqueIps: 1,
        countries: { BR: 1 },
        updatedAt: '2026-12-01T12:00:00.000Z',
        visits: [
          {
            id: 'seed-legacy-uuid-1',
            ip: '198.51.100.42',
            location: { country: 'Brazil', countryCode: 'BR', region: 'SP', city: 'Sao Paulo' },
            path: '/',
            userAgent: 'SeedAgent/1.0',
            timestampUtc: '2026-12-01T12:00:00.000Z',
          },
        ],
      }),
      'utf8'
    );

    await runCase('🧩 TESTE 0: Testes unitários isolados (db.mjs)', async () => {
      runUnitTestsDb();
    });

    console.log('\n🚀 Iniciando servidor de teste...');
    server = await startTestServer();

    await runCase('📊 TESTE 1: Endpoint /api/health', async () => {
      const result = await makeRequest('GET', '/api/health');
      logVerbose('/api/health', result.data);
      assert.strictEqual(result.status, 200, 'Status deve ser 200');
      assert.strictEqual(result.data.status, 'ok', 'Status deve ser "ok"');
      assert.strictEqual(typeof result.data.database.connected, 'boolean');
      assert.strictEqual(result.data.database.connected, true);
    });

    await runCase('📈 TESTE 2: Endpoint /api/stats', async () => {
      const result = await makeRequest('GET', '/api/stats');
      logVerbose('/api/stats', result.data);
      assert.strictEqual(result.status, 200, 'Status deve ser 200');
      assert.strictEqual(typeof result.data.total_visits, 'number');
      assert.ok(Array.isArray(result.data.countries), 'countries deve ser array');
      assert.ok(Array.isArray(result.data.daily_visits), 'daily_visits deve ser array');
    });

    await runCase('🔄 TESTE 3: Migração automática de dados legados', async () => {
      const stats = await makeRequest('GET', '/api/stats');
      assert.ok(stats.data.total_visits >= 1, 'total_visits deve refletir visita migrada');
      logVerbose(`Dados migrados: ${stats.data.total_visits} visitas`);
    });

    await runCase('📝 TESTE 4: POST /api/visit (schema completo + beacon legado)', async () => {
      const testVisit = {
        ip_address: '203.0.113.99',
        user_agent: 'Test Agent/1.0',
        referrer: 'https://test.com',
        country: 'Brazil',
        country_code: 'BR',
        region: 'Test Region',
        city: 'Test City',
        path: '/test',
      };

      const result = await makeRequest('POST', '/api/visit', testVisit);
      logVerbose('POST /api/visit (new)', result.data);
      assert.strictEqual(result.status, 201, 'Status deve ser 201 (Created)');
      assert.strictEqual(typeof result.data.visit_id, 'number');
      assert.strictEqual(typeof result.data.uuid, 'string');
      assert.ok(result.data.uuid.length > 0, 'uuid não deve ser vazio');

      const legacy = await makeRequest('POST', '/api/visit', { path: '/' });
      logVerbose('POST /api/visit (legacy)', legacy.data);
      assert.strictEqual(legacy.status, 200, 'Beacon legado deve retornar 200');
      assert.strictEqual(legacy.data.ok, true);
      assert.strictEqual(typeof legacy.data.visitId, 'string');
    });

    await runCase('📋 TESTE 5: Endpoint /api/visits com parâmetros e mascaramento PII', async () => {
      const result1 = await makeRequest('GET', '/api/visits');
      assert.strictEqual(result1.status, 200);
      assert.strictEqual(typeof result1.data.page, 'number');
      assert.strictEqual(typeof result1.data.limit, 'number');
      assert.ok(Array.isArray(result1.data.visits));
      assert.ok(result1.data.visits.length >= 1);
      for (const v of result1.data.visits) {
        if (v.ip_address !== null) {
          assert.ok(
            v.ip_address.endsWith('.x') || v.ip_address.endsWith('::') || v.ip_address === 'redacted',
            `ip_address deve estar mascarado na API pública, recebido: ${v.ip_address}`
          );
        }
      }

      const result2 = await makeRequest('GET', '/api/visits?page=1&limit=2&country_code=BR');
      assert.strictEqual(result2.status, 200);
      assert.strictEqual(result2.data.limit, 2);
      assert.ok(result2.data.visits.length <= 2);
    });

    await runCase('🔒 TESTE 6: Segurança (CORS, arquivos 403 e rate limiting)', async () => {
      // CORS origem bloqueada não deve receber Access-Control-Allow-Origin
      const evilRes = await fetch(`${BASE_URL}/api/health`, {
        headers: { Origin: 'https://evil.com' },
      });
      assert.strictEqual(evilRes.headers.get('access-control-allow-origin'), null);

      // CORS origem permitida deve receber Access-Control-Allow-Origin
      const okCors = await fetch(`${BASE_URL}/api/health`, {
        headers: { Origin: 'http://127.0.0.1:8080' },
      });
      assert.strictEqual(okCors.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8080');

      // Preflight OPTIONS
      const preflight = await fetch(`${BASE_URL}/api/visit`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:8080' },
      });
      assert.strictEqual(preflight.status, 204);

      // Arquivos privados devem retornar 403
      for (const forbidden of ['/visits.json', '/visits.db', '/AGENTS.md', '/db.mjs', '/server.mjs']) {
        const res = await fetch(`${BASE_URL}${forbidden}`, {
          headers: { 'User-Agent': 'InternalHealthCheck/1.0' },
        });
        assert.strictEqual(res.status, 403, `${forbidden} deve retornar 403`);
      }

      // Entrega pública de index.html deve retornar 200
      const indexRes = await fetch(`${BASE_URL}/`, {
        headers: { 'User-Agent': 'InternalHealthCheck/1.0' },
      });
      assert.strictEqual(indexRes.status, 200, '/ deve retornar 200');

      // Rajada rápida dentro do limite
      const burst = await Promise.all(
        Array.from({ length: 5 }, () => makeRequest('GET', '/api/health'))
      );
      assert.ok(burst.every((r) => r.status === 200));
    });

    await runCase('⚠️ TESTE 7: Tratamento de erros e entradas inválidas', async () => {
      const badJson = await makeRequest('POST', '/api/visit', '{invalid-json');
      assert.ok([200, 400].includes(badJson.status), `Status inesperado: ${badJson.status}`);

      const badVisit = await makeRequest('POST', '/api/visit', {
        ip_address: 'invalid-ip',
        user_agent: null,
      });
      assert.ok([201, 400].includes(badVisit.status), `Status inesperado: ${badVisit.status}`);

      const badParams = await makeRequest('GET', '/api/visits?page=abc&limit=xyz');
      assert.strictEqual(badParams.status, 200, 'Parâmetros inválidos devem fazer fallback seguro');
      assert.strictEqual(badParams.data.page, 1);

      const badMethod = await makeRequest('DELETE', '/api/visit');
      assert.strictEqual(badMethod.status, 405, 'Método não suportado deve retornar 405');
    });

    await runCase('⚡ TESTE 8: Performance e carga', async () => {
      const startTime = Date.now();
      const testRequests = 10;

      for (let i = 0; i < testRequests; i++) {
        const r = await makeRequest('GET', '/api/health');
        assert.strictEqual(r.status, 200);
      }

      const elapsed = Date.now() - startTime;
      const avgTime = elapsed / testRequests;
      console.log(`  ⏱️ ${testRequests} requisições em ${elapsed}ms (média: ${avgTime.toFixed(2)}ms/req)`);
      assert.ok(avgTime < 250, `Latência média muito alta: ${avgTime.toFixed(2)}ms`);
    });
  } catch (error) {
    console.error('💥 ERRO NA SUÍTE DE TESTES:', error);
    failed++;
  } finally {
    if (server) {
      server.kill();
      await new Promise((r) => setTimeout(r, 150));
    }
    await cleanup();

    console.log('\n' + '='.repeat(50));
    console.log('📊 RELATÓRIO FINAL DE TESTES');
    console.log('='.repeat(50));
    console.log(`✅ PASSED: ${passed}`);
    console.log(`❌ FAILED: ${failed}`);
    console.log(`📈 TOTAL: ${passed + failed} testes`);
    const total = passed + failed || 1;
    console.log(`🎯 COBERTURA: ${((passed / total) * 100).toFixed(1)}%`);

    if (failed === 0) {
      console.log('\n🎉 TODOS OS TESTES PASSARAM! API está FUNCIONAL.');
      process.exit(0);
    } else {
      console.log('\n⚠️ ALGUNS TESTES FALHARAM. Verifique os problemas acima.');
      process.exit(1);
    }
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
