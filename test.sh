#!/bin/bash
# test.sh - Script de testes automatizados da API SQLite

set -e

echo "🧪 Executando testes da API SQLite..."

if ! command -v node &> /dev/null; then
    echo "❌ Node.js não encontrado"
    exit 1
fi

echo "🚀 Executando suíte de testes..."
node test-api.mjs "$@"

echo "✅ Todos os testes passaram!"
