// Playwright の JSON 結果を課題番号(No.xx)ごとに集計する
//   node summarize.mjs <result.json> [<out.json>]
import fs from 'fs';
const [, , inFile = 'results/result.json', outFile] = process.argv;
const r = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const cov = JSON.parse(fs.readFileSync(new URL('./coverage.json', import.meta.url), 'utf8'));
const byNo = {};
const walk = (suite, path = []) => {
  for (const s of suite.suites ?? []) walk(s, [...path, s.title]);
  for (const sp of suite.specs ?? []) {
    for (const t of sp.tests ?? []) {
      const res = t.results?.[t.results.length - 1];
      const status = res?.status ?? 'skipped';
      const err = res?.error?.message?.split('\n')[0] ?? '';
      for (const m of sp.title.matchAll(/No\.(\d+)/g)) {
        (byNo[m[1]] ??= []).push({ title: sp.title, status, err });
      }
    }
  }
};
for (const s of r.suites ?? []) walk(s);
const verdict = list => list.some(x => x.status === 'failed' || x.status === 'timedOut') ? 'FAIL'
  : list.every(x => x.status === 'skipped') ? 'SKIP' : 'PASS';
const out = {};
for (const [no, list] of Object.entries(byNo)) out[no] = { verdict: verdict(list), tests: list };
for (const [no, why] of Object.entries(cov)) if (!no.startsWith('_') && !out[no]) out[no] = { verdict: 'E2E対象外', reason: why };
const nos = Object.keys(out).sort((a, b) => a - b);
console.log('No.  判定      内容');
for (const no of nos) {
  const o = out[no];
  console.log(`${no.padStart(3)}  ${o.verdict.padEnd(8)}  ${o.tests ? o.tests.map(t => `[${t.status}] ${t.title}${t.err ? ' — ' + t.err : ''}`).join(' / ') : o.reason}`);
}
const st = r.stats ?? {};
console.log(`\n合計: 成功 ${st.expected ?? '?'} / 失敗 ${st.unexpected ?? '?'} / スキップ ${st.skipped ?? '?'}`);
if (outFile) fs.writeFileSync(outFile, JSON.stringify({ stats: st, byNo: out }, null, 1));
process.exit((st.unexpected ?? 0) > 0 ? 1 : 0);
