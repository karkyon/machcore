import { test, expect } from '@playwright/test';
import { workSession, bearer } from '../lib/api';
import { pdfTexts, lines } from '../lib/pdf';
import { anyNc, activeMachine } from '../lib/data';
import { one } from '../lib/db';

const norm = (s: string) => s.replace(/\s+/g, '');
async function ncSheet(request: any, ncId: number, body: any = {}) {
  const s = await workSession(request, { nc: ncId, type: 'setup_print' });
  const res = await request.post(`/api/nc/${ncId}/repeat-print`, { headers: bearer(s.access_token), data: { purpose: 'setup', ...body } });
  expect(res.status(), await res.text().catch(() => '')).toBe(201);
  const t = await pdfTexts(await res.body());
  return { ...t, rows: lines(t.items).map(l => ({ ...l, n: norm(l.text) })) };
}

test.describe('NC段取シート', () => {
  test('No.83 「FD名/USB」→「フォルダ名」、掴代はフォルダ名のすぐ下', async ({ request }) => {
    const nc = await anyNc();
    const { rows } = await ncSheet(request, nc.id);
    expect(rows.some(r => r.n.includes('FD名'))).toBeFalsy();
    const p1 = rows.filter(r => r.page === 1);
    const fi = p1.findIndex(r => r.n.startsWith('フォルダ名'));
    expect(fi, 'フォルダ名の行が無い').toBeGreaterThanOrEqual(0);
    expect(p1[fi + 1]?.n.startsWith('掴代'), `フォルダ名の次の行: ${p1[fi + 1]?.text}`).toBeTruthy();
  });

  test('No.83 ノーズR の見出しが改行されない', async ({ request }) => {
    const nc = await anyNc();
    const { rows } = await ncSheet(request, nc.id);
    expect(rows.some(r => r.n.includes('ノーズR'))).toBeTruthy();
  });

  test('No.84 主機種型式が印字される', async ({ request }) => {
    const nc = await anyNc(`p.status='APPROVED' AND pt.main_model IS NOT NULL AND pt.main_model<>''`);
    const { rows } = await ncSheet(request, nc.id);
    const r = rows.find(r => r.n.startsWith('主機種型式'));
    expect(r?.n).toContain(norm(nc.mainModel!));
  });

  test('No.64 機械は「機械コード <機種名>」で印字(同じなら機械コードのみ)', async ({ request }) => {
    const nc = await anyNc();
    const m = await one<any>(`SELECT m.machine_code c, m.machine_name n FROM nc_programs p JOIN nc_machining_details d ON d.k_id=p.machining_id JOIN machines m ON m.id=d.machine_id WHERE p.id=$1`, [nc.id]);
    test.skip(!m, '機械が設定されていない');
    const { rows } = await ncSheet(request, nc.id);
    const want = norm(m.c) === norm(m.n) ? norm(m.c) : norm(`${m.c} <${m.n}>`);
    expect(rows.find(r => r.n.includes('機械'))?.n ?? '').toContain(want);
  });

  test('No.70 加工リストの左端に No(1,2,3…)', async ({ request }) => {
    const nc = await one<any>(`SELECT p.id FROM nc_programs p JOIN nc_tools t ON t.machining_id=p.machining_id WHERE p.status='APPROVED' GROUP BY p.id HAVING count(*)>=2 ORDER BY p.id DESC LIMIT 1`);
    test.skip(!nc, '加工リストが2行以上のNCが無い');
    const { rows } = await ncSheet(request, nc.id);
    const start = rows.findIndex(r => r.n.startsWith('No加工'));
    expect(start).toBeGreaterThanOrEqual(0);
    const after = rows.slice(start + 1).map(r => r.text.trim());
    expect(after.find(t => /^1\s/.test(t))).toBeTruthy();
    expect(after.find(t => /^2\s/.test(t))).toBeTruthy();
  });
});
