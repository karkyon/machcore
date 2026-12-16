import { test, expect } from '@playwright/test';
import { workSession, bearer } from '../lib/api';
import { pdfTexts, lines } from '../lib/pdf';
import { mcWithLongTooling, mcWithLongT, activeMachine } from '../lib/data';
import { one } from '../lib/db';

// MC リピート段取シート(PDF)。プレビュー(repeat-print)は履歴を残さない
async function repeatSheet(request: any, mcId: number, body: any = {}) {
  const s = await workSession(request, { mc: mcId, type: 'setup_print' });
  const res = await request.post(`/api/mc/${mcId}/repeat-print`, { headers: bearer(s.access_token), data: { purpose: 'setup', ...body } });
  expect(res.status()).toBe(201);
  return pdfTexts(await res.body());
}

test.describe('MC段取シート', () => {
  test('No.106 本文の最後に Ver.／日付／承認／作成 の欄がある', async ({ request }) => {
    const id = await mcWithLongTooling(10);
    const mc = await one<any>(`SELECT d.version, u.name approver, c.name creator, to_char(p.approved_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tokyo','YYYY/MM/DD') ad
      FROM mc_programs p JOIN mc_machining_details d ON d.machining_id=p.machining_id
      LEFT JOIN users u ON u.id=p.approved_by LEFT JOIN users c ON c.id=d.creator_id WHERE p.id=$1`, [id]);
    const { items } = await repeatSheet(request, id, { machine_id: (await activeMachine('MC')).id, quantity: 5 });
    const sig = lines(items).find(l => /^Ver\./.test(l.text) && l.text.includes('承認') && l.text.includes('作成'));
    expect(sig, '署名欄の行が見つからない').toBeTruthy();
    // 氏名の空白(全角・半角)は PDF では半角になるため、空白を除いて比べる
    const ns = (v: string) => v.replace(/[\s\u3000]+/g, '');
    if (mc?.approver) expect(ns(sig!.text)).toContain(ns(mc.approver));
    if (mc?.creator) expect(ns(sig!.text)).toContain(ns(mc.creator));
  });

  test('No.106 T121 のような T 番号が1行に収まる(折り返さない)', async ({ request }) => {
    const id = await mcWithLongT();
    test.skip(!id, 'T番号が4文字以上のMCが無い');
    const { items } = await repeatSheet(request, id!);
    const t = items.find(i => /^T\d{3,}$/.test(i.str));
    expect(t, '4文字以上のT番号が1つの文字列として印字されていない(折り返している)').toBeTruthy();
  });

  test('No.106 発行日時・ページ番号が下端から1cm付近(印刷できない範囲にかからない)', async ({ request }) => {
    const { items } = await repeatSheet(request, await mcWithLongTooling(10));
    const foot = items.filter(i => /^発行|^\d+ \/ \d+$/.test(i.str));
    expect(foot.length).toBeGreaterThan(0);
    for (const f of foot) expect(f.y, `${f.str} y=${f.y}`).toBeGreaterThanOrEqual(25);
  });

  test('No.72 改ページしてもツーリングの見出し行は1ページに1回だけ', async ({ request }) => {
    const { items, pages } = await repeatSheet(request, await mcWithLongTooling(40));
    expect(pages).toBeGreaterThan(1);
    expect(lines(items).filter(l => /^N 工具 T H D/.test(l.text)).length).toBeGreaterThanOrEqual(1);
    for (let p = 1; p <= pages; p++) {
      const hdr = lines(items, p).filter(l => /^N 工具 T H D/.test(l.text));
      expect(hdr.length, `p${p}`).toBeLessThanOrEqual(1);
    }
  });

  test('No.80 作業記録ページに今回使用機械・今回のワーク数が印字される', async ({ request }) => {
    const m = await activeMachine('MC');
    const { items } = await repeatSheet(request, await mcWithLongTooling(10), { machine_id: m.id, quantity: 37 });
    const all = items.map(i => i.str).join(' ');
    expect(all).toContain(m.code);
    expect(items.some(i => i.str.trim() === '37')).toBeTruthy();
  });

  test('No.73 参考資料: 『参考資料』が部品ID欄と重ならない', async ({ request }) => {
    const { items } = await repeatSheet(request, await mcWithLongTooling(10), { purpose: 'reference' });
    const ref = items.find(i => i.page === 1 && i.str.includes('参考資料'));
    expect(ref).toBeTruthy();
    const pid = items.find(i => i.page === 1 && /^部品/.test(i.str) && Math.abs(i.y - ref!.y) < 15);
    expect(pid, '部品ID の見出しが見つからない').toBeTruthy();
    expect(ref!.x + ref!.w).toBeLessThanOrEqual(pid!.x + 1);
  });

  test('No.47 中身が空のワークオフセットは印字しない', async ({ request }) => {
    const id = await mcWithLongTooling(10);
    const { items } = await repeatSheet(request, id);
    const wo = await one<any>(`SELECT count(*)::int c FROM mc_work_offsets w JOIN mc_programs p ON p.machining_id=w.machining_id WHERE p.id=$1 AND coalesce(g_code,'')<>''`, [id]);
    const gLabels = items.filter(i => i.str.trim() === 'G').length;
    expect(gLabels).toBeLessThanOrEqual(Math.max(4, Math.ceil((wo?.c ?? 0) / 4) * 4));
  });
});
