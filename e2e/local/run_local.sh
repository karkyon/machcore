#!/usr/bin/env bash
# 空のDBに検証用データを入れて E2E を流す(開発用。本番の確認は scripts/run_e2e_14.py)
#   前提: PostgreSQL に machcore ユーザー、API(3011)と Web(3010)を E2E_DB_URL のDBで起動済み
#   使い方: E2E_DB_URL=postgresql://machcore:machcore@localhost:5440/machcore_e2e bash e2e/local/run_local.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${E2E_DB_URL:-postgresql://machcore:machcore@localhost:5440/machcore_e2e}"
ADMIN="${DB%/*}/postgres"; NAME="${DB##*/}"
psql "$ADMIN" -qc "DROP DATABASE IF EXISTS \"$NAME\" WITH (FORCE)" -c "CREATE DATABASE \"$NAME\""
python3 local/prisma2sql.py ../apps/api/prisma/schema.prisma | psql "$DB" -q -v ON_ERROR_STOP=1
H=$(cd ../apps/api && node -e "require('bcrypt').hash('Test@1234',10).then(h=>console.log(h))")
python3 local/seed.py "$H" | psql "$DB" -q -v ON_ERROR_STOP=1 >/dev/null
P=$(cd ../apps/api && node -e "require('bcrypt').hash('E2e@Test#2026',10).then(h=>console.log(h))")
mkdir -p /tmp/machcore-e2e-storage/MC/files /tmp/machcore-e2e-storage/NC/files
printf 'O6901(E2E K_ID 8177)\nN1(OD)\nT0101\nM30\n%%\n' > /tmp/machcore-e2e-storage/NC/files/27981
psql "$DB" -q -v ON_ERROR_STOP=1 -v pw_hash="$P" -v storage=/tmp/machcore-e2e-storage -f prepare.sql
E2E_DB_URL="$DB" E2E_RESULT_JSON=results/result.json npx playwright test "$@" || true
node summarize.mjs results/result.json results/summary.json
