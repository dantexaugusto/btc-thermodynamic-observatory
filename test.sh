#!/bin/bash
# test.sh - Executa toda a suíte de testes automatizados da API SQLite.
#   1. test-api.mjs         → Unitários, integração, segurança e carga.
#   2. test-dual-tables.mjs → Roteamento staging/production e filtros por ambiente.

set -e

echo "🧪 Executando testes da API SQLite..."

if ! command -v node &> /dev/null; then
    echo "❌ Node.js não encontrado"
    exit 1
fi

echo "🚀 Suíte principal (test-api.mjs)..."
node test-api.mjs "$@"

echo
echo "🧭 Suíte dual-table staging/production (test-dual-tables.mjs)..."
node test-dual-tables.mjs

echo "✅ Todos os testes passaram!"
