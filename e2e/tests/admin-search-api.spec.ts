import { test, expect } from '@playwright/test';
import { workSession, adminToken, bearer } from '../lib/api';
import { one } from '../lib/db';
import { ADMIN_CODE, PASSWORD, INSTANCE } from '../lib/env';

async function adminLogin(page: any) {
  await page.goto('/admin/login');
  await page.getByPlaceholder('例: ADMIN001').fill(ADMIN_CODE);
  await page.getByPlaceholder('パスワードを入力').fill(PASSWORD);
  await page.getByPlaceholder('パスワードを入力').press('Enter');
  await page.waitForURL(url => !String(url).includes('/admin/login'));
}

test.describe('機械マスタ(管理)', () => {
  test('No.68/No.103 新規登録すると一覧に出る・機械(機械コード)列がある・同じ機械コードでも登録できる', async ({ page }) => {
    page.on('dialog', d => d.accept());
    const dup = (await one<any>(`SELECT machine_code FROM machines ORDER BY id LIMIT 1`)).machine_code;
    await adminLogin(page);
    await page.goto('/admin/machines');
    // No.104 で列名を「機械コード」→「機械」に変更
    await expect(page.locator('th').first()).toBeVisible();
    expect((await page.locator('th').allInnerTexts()).map(t => t.replace(/[^\p{L}]/gu, ''))).toContain('機械');
    await page.getByRole('button', { name: '＋ 新規機械追加' }).click();
    const dlg = page.locator('div', { has: page.getByRole('heading', { name: '新規機械追加' }) }).last();
    const name = `E2E機械${Date.now() % 100000}`;
    await dlg.locator('input[type=text]').nth(0).fill(dup);
    await dlg.locator('input[type=text]').nth(1).fill(name);
    await dlg.getByRole('button', { name: '保存' }).click();
    await expect(page.getByText(/登録しました/)).toBeVisible();
    await expect(page.getByRole('cell', { name })).toBeVisible();
    const n = (await one<any>(`SELECT count(*)::int c FROM machines WHERE machine_code=$1`, [dup])).c;
    expect(n).toBeGreaterThanOrEqual(2);
  });

  test('No.105 機械コードを変更できる', async ({ request }) => {
    const t = await adminToken(request);
    const m = await one<any>(`SELECT id, machine_code FROM machines WHERE machine_name LIKE 'E2E機械%' ORDER BY id DESC LIMIT 1`)
      ?? await one<any>(`SELECT id, machine_code FROM machines ORDER BY id DESC LIMIT 1`);
    const res = await request.put(`/api/admin/machines/${m.id}`, { headers: bearer(t), data: { machine_code: 'E2E-CHG' } });
    expect(res.status()).toBeLessThan(300);
    expect((await one<any>(`SELECT machine_code FROM machines WHERE id=$1`, [m.id])).machine_code).toBe('E2E-CHG');
    await request.put(`/api/admin/machines/${m.id}`, { headers: bearer(t), data: { machine_code: m.machine_code } });
  });
});

test.describe('部品検索', () => {
  test('No.90/No.33 MC部品検索: 結果の番号が工程No(MC1・MC2…)', async ({ page }) => {
    const r = await one<any>(`SELECT pt.drawing_no, d.mc_process_no FROM mc_programs p JOIN parts pt ON pt.id=p.part_id JOIN mc_machining_details d ON d.machining_id=p.machining_id WHERE d.mc_process_no IS NOT NULL ORDER BY p.id DESC LIMIT 1`);
    await page.goto('/mc/search');
    await page.getByPlaceholder('F58384A03').fill(r.drawing_no);
    await page.getByPlaceholder('F58384A03').press('Enter');
    await expect(page.getByText(`MC${r.mc_process_no}`, { exact: true }).first()).toBeVisible();
  });

  test('No.89 NC部品検索: 結果の番号が工程No(L1・L2…)', async ({ page }) => {
    const r = await one<any>(`SELECT pt.drawing_no, d.process_l FROM nc_programs p JOIN parts pt ON pt.id=p.part_id JOIN nc_machining_details d ON d.k_id=p.machining_id WHERE p.status='APPROVED' ORDER BY p.id DESC LIMIT 1`);
    await page.goto('/nc/search');
    const box = page.getByPlaceholder('F67487');
    await box.fill(r.drawing_no);
    await box.press('Enter');
    await expect(page.getByText(`L${r.process_l}`, { exact: true }).first()).toBeVisible();
  });
});

test.describe('ツーリングプログラム解析(API)', () => {
  const cmx = [';%', ';O6635(AX403-150HR013/2 No.2)', ';(261020 AN CMX-50U2)', 'G54', 'CAN', 'CBG90',
    'N1(16 C)', 'T1M6', 'G43H1Z100.T2', 'M98P6645', 'M01', 'N2(8.8 D)', 'T2M6', 'G43H2Z100.T1', 'D2', 'M98P6639', 'M01', 'M30'].join('\n');
  const siemens = ['; 1031 FLANGE', 'G54', '; CENTER DRILL', 'T="CD10"', 'M6', 'D1', 'CYCLE81(100,0,2,-3)', 'L6645', 'M1',
    'T="DRILL_8.8" ; DRILL 8.8', 'M6', 'D1', 'CALL "6639"', 'M30'].join('\n');

  async function parse(request: any, text: string) {
    const id = (await one<any>(`SELECT id FROM mc_programs ORDER BY id DESC LIMIT 1`)).id;
    const s = await workSession(request, { mc: id, type: 'edit' });
    const res = await request.post(`/api/mc/${id}/tooling/parse`, { headers: bearer(s.access_token), data: { text } });
    expect(res.status()).toBeLessThan(300);
    const j = await res.json();
    return (j.data ?? j).items as any[];
  }

  test('No.56/No.107 CMX50U(;O6635 の見出し)で N・工具名・T・H・D が取れる', async ({ request }) => {
    const items = await parse(request, cmx);
    expect(items[0].tool_no).toBe('O6635');
    const n1 = items.find(i => i.tool_no === 'N1');
    expect(n1).toMatchObject({ tool_name: '16 C', length_offset_no: 'H1', sub_pg_no: '6645' });
    expect(n1.t_no).toMatch(/^T\d+$/);
    expect(items.find(i => i.tool_no === 'N2')).toMatchObject({ tool_name: '8.8 D', dia_offset_no: 'D2', sub_pg_no: '6639' });
  });

  test('No.56/No.107 シーメンス形式(T="名前"・L・CALL・; コメント)を取り込める', async ({ request }) => {
    const items = await parse(request, siemens);
    expect(items.find(i => i.t_no === 'CD10')).toMatchObject({ tool_name: 'CENTER DRILL', dia_offset_no: 'D1', sub_pg_no: '6645' });
    expect(items.find(i => i.t_no === 'DRILL_8.8')).toMatchObject({ tool_name: 'DRILL 8.8', sub_pg_no: '6639' });
  });

  test('No.79 「:1000」は O1000、M30 の区切りは工具欄', async ({ request }) => {
    const items = await parse(request, ['%', ':1000(TEST)', 'N1(10 D)', 'T1M6', 'G43H1', 'M30'].join('\n'));
    expect(items[0].tool_no).toBe('O1000');
    const m30 = items.find(i => i.tool_no === 'M30');
    expect(m30.tool_name).toMatch(/^\/+$/);
    expect(m30.note ?? null).toBeNull();
  });
});

test.describe('生爪・治具(NAMA-TUME)', () => {
  test('No.101 internal では NAMA-TUME(生爪・治具)が使え、group ではメニューに出ない', async ({ page }) => {
    await page.goto('/mc');
    const btn = page.getByRole('button', { name: 'NAMA-TUME' });
    if (INSTANCE === 'group') {
      await page.waitForLoadState('networkidle');
      await expect(btn).toHaveCount(0);
    } else {
      await expect(btn).toBeVisible();
      await btn.click();
      await page.waitForURL(/\/mc\/jaws/);
      await expect(page.locator('body')).toContainText(/生爪|NAMA-TUME/);
    }
  });
});
