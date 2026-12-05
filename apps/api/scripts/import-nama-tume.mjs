#!/usr/bin/env node
/**
 * NAMA-TUME.mdb(旧ACCESS 生爪・治具管理) → MachCore(mc_jaw_*) コンバート
 *
 *   使い方:  node scripts/import-nama-tume.mjs <NAMA-TUME.mdb のパス> [--replace] [--dry-run]
 *   接続先:  環境変数 DATABASE_URL (未設定なら apps/api/.env を読む)
 *
 *   T-NT_ID  / T-J_ID     → mc_jaw_sets   (kind=NT / J)
 *   T-JAW_ID / T-J_JAW_ID → mc_jaw_steps
 *   T-USE_ID / T-J_USE_ID → mc_jaw_usages (K_ID 空欄の行と、同じ組合せの重複行は取り込まない)
 *
 *   状態(追加機能)の初期値は REMARKS の記載から決める:
 *     「廃棄」「廃盤」 → D(廃棄)、「存在しません」「空です」「使用不可」「所在不明」 → M(所在不明)、それ以外 → A(使用中)
 *
 *   既にデータがある場合は止まる。--replace を付けると mc_jaw_* を全件消してから入れ直す
 *   (MachCore 上で行った編集も消えるので、並行運用中の再取込み以外では使わないこと)。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MDBReader from 'mdb-reader';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const mdbPath = args.find(a => !a.startsWith('--'));
const REPLACE = args.includes('--replace');
const DRY = args.includes('--dry-run');
if (!mdbPath) { console.error('使い方: node scripts/import-nama-tume.mjs <NAMA-TUME.mdb> [--replace] [--dry-run]'); process.exit(2); }

if (!process.env.DATABASE_URL) {
  const envFile = path.resolve(here, '../.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*DATABASE_URL\s*=\s*"?([^"]*)"?\s*$/);
      if (m) process.env.DATABASE_URL = m[1];
    }
  }
}
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL がありません'); process.exit(2); }

const reader = new MDBReader(fs.readFileSync(mdbPath));
const tbl = n => reader.getTable(n).getData();

const statusOf = remarks => {
  const all = remarks.filter(Boolean).join(' ');
  if (/廃棄|廃盤/.test(all)) return 'D';
  if (/存在しません|空です|使用不可|所在不明/.test(all)) return 'M';
  return 'A';
};

const SRC = {
  NT: { set: 'T-NT_ID', setKey: 'NT_ID', step: 'T-JAW_ID', stepKey: 'JAW_ID', use: 'T-USE_ID', useKey: 'USE_ID', useStep: 'JAW_ID' },
  J:  { set: 'T-J_ID',  setKey: 'J_ID',  step: 'T-J_JAW_ID', stepKey: 'J_JAW_ID', use: 'T-J_USE_ID', useKey: 'J_USE_ID', useStep: null },
};

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const report = {};
try {
  const cnt = +(await client.query('SELECT count(*) FROM mc_jaw_sets')).rows[0].count;
  if (cnt > 0 && !REPLACE) {
    console.error(`mc_jaw_sets に既に ${cnt} 件あります。入れ直す場合は --replace を付けてください。`);
    process.exit(3);
  }
  await client.query('BEGIN');
  if (REPLACE) await client.query('TRUNCATE mc_jaw_histories, mc_jaw_usages, mc_jaw_steps, mc_jaw_sets RESTART IDENTITY');

  for (const [kind, s] of Object.entries(SRC)) {
    const sets = tbl(s.set), steps = tbl(s.step), uses = tbl(s.use);
    const r = { sets: 0, steps: 0, stepsNoParent: 0, uses: 0, usesNoK: 0, usesDup: 0, usesNoParent: 0, usesStepCleared: 0, status: { A: 0, D: 0, M: 0 } };
    const remarksBySet = new Map();
    for (const t of steps) {
      const k = t[s.setKey];
      if (!remarksBySet.has(k)) remarksBySet.set(k, []);
      remarksBySet.get(k).push(t.REMARKS);
    }
    const setIdOf = new Map();
    for (const x of sets.sort((a, b) => a[s.setKey] - b[s.setKey])) {
      const st = statusOf(remarksBySet.get(x[s.setKey]) ?? []);
      r.status[st]++;
      const q = await client.query(
        `INSERT INTO mc_jaw_sets (kind, no, chuck, address, status, status_note, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,now()) RETURNING id`,
        [kind, x[s.setKey], x.CHUCK == null ? null : String(x.CHUCK), kind === 'NT' ? (x.ADDRESS ?? null) : null,
         st, st === 'A' ? null : 'コンバート時に REMARKS の記載から判定'],
      );
      setIdOf.set(x[s.setKey], q.rows[0].id);
      r.sets++;
    }
    const stepOf = new Map(); // jawId -> {id, setNo}
    for (const t of steps.sort((a, b) => a[s.stepKey] - b[s.stepKey])) {
      const setId = setIdOf.get(t[s.setKey]) ?? null;
      if (setId == null) r.stepsNoParent++;
      const q = await client.query(
        `INSERT INTO mc_jaw_steps (kind, jaw_id, set_id, dia, depth, io, remarks, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,now()) RETURNING id`,
        [kind, t[s.stepKey], setId, t.DIA ?? null, t.DEPTH ?? null, !!t.IO, t.REMARKS ?? null],
      );
      stepOf.set(t[s.stepKey], { id: q.rows[0].id, setNo: t[s.setKey] });
      r.steps++;
    }
    const seen = new Set();
    for (const u of uses.sort((a, b) => a[s.useKey] - b[s.useKey])) {
      if (u.K_ID == null) { r.usesNoK++; continue; }
      const setId = setIdOf.get(u[s.setKey]);
      if (setId == null) { r.usesNoParent++; continue; }
      let stepId = null;
      if (s.useStep && u[s.useStep] != null) {
        const st = stepOf.get(u[s.useStep]);
        if (st && st.setNo === u[s.setKey]) stepId = st.id; else r.usesStepCleared++;
      }
      const key = `${setId}-${stepId}-${u.K_ID}`;
      if (seen.has(key)) { r.usesDup++; continue; }
      seen.add(key);
      await client.query(
        `INSERT INTO mc_jaw_usages (kind, set_id, step_id, k_id, legacy_use_id) VALUES ($1,$2,$3,$4,$5)`,
        [kind, setId, stepId, u.K_ID, u[s.useKey]],
      );
      r.uses++;
    }
    report[kind] = r;
  }
  if (DRY) { await client.query('ROLLBACK'); console.log('[dry-run] ロールバックしました'); }
  else await client.query('COMMIT');
  console.log(JSON.stringify(report, null, 2));
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('コンバート失敗:', e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
