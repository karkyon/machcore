import { test, expect } from '@playwright/test';
import { workSession, signIn } from '../lib/api';
import { one } from '../lib/db';

async function approvedNc() {
  const r = await one<any>(`SELECT id FROM nc_programs WHERE status='APPROVED' ORDER BY id DESC LIMIT 1`);
  if (!r) throw new Error('承認済みのNCがありません');
  return r.id as number;
}

test.describe('NC画面', () => {
  test('No.64 NC変更・登録: 加工時間は h と m の2欄で入力', async ({ page, request }) => {
    const id = await approvedNc();
    await signIn(page, await workSession(request, { nc: id, type: 'edit' }));
    await page.goto(`/nc/${id}/edit`);
    const box = page.locator('div', { has: page.locator('label', { hasText: '加工時間' }) }).last();
    await expect(box.locator('input[type=number]')).toHaveCount(2);
    await expect(box).toContainText('h');
    await expect(box).toContainText('m');
  });

  test('No.70 NC変更・登録: 加工リストの左端に No 列があり、T NO 列は無い', async ({ page, request }) => {
    const id = (await one<any>(`SELECT p.id FROM nc_programs p JOIN nc_tools t ON t.machining_id=p.machining_id WHERE p.status='APPROVED' ORDER BY p.id DESC LIMIT 1`))?.id;
    test.skip(!id, '加工リストのあるNCが無い');
    await signIn(page, await workSession(request, { nc: id, type: 'edit' }));
    await page.goto(`/nc/${id}/edit`);
    await page.getByRole('button', { name: /加工リスト/ }).first().click().catch(() => {});
    const ths = await page.locator('table thead th').allInnerTexts();
    expect(ths.map(t => t.trim())).toContain('No');
    expect(ths.map(t => t.trim().toUpperCase())).not.toContain('T NO');
  });

  test('No.81 NC段取シート: ワーク数と使用機械を両方入れるまで「確認完了」を押せない', async ({ page, request }) => {
    const id = await approvedNc();
    await signIn(page, await workSession(request, { nc: id, type: 'setup_print' }));
    await page.goto(`/nc/${id}/print`);
    const btn = page.getByRole('button', { name: '確認完了', exact: true });
    await expect(btn).toBeVisible();
    await expect(btn).toBeDisabled();
    await page.locator('input[type=number][min="1"]').first().fill('3');
    await expect(btn).toBeDisabled();
    const sel = page.locator('select', { has: page.locator('option', { hasText: '選択してください' }) }).last();
    const v = await sel.locator('option').nth(1).getAttribute('value');
    await sel.selectOption(v!);
    await expect(btn).toBeEnabled();
  });

  test('No.92 PGビューア: プログラムが登録されていないとき空白ではなく理由を表示', async ({ page }) => {
    const r = await one<any>(`SELECT p.id FROM nc_programs p WHERE p.status='APPROVED' AND NOT EXISTS (SELECT 1 FROM nc_files f WHERE f.nc_program_id=p.id AND f.file_type='PROGRAM' AND NOT f.is_deleted) ORDER BY p.id DESC LIMIT 1`);
    test.skip(!r, 'プログラム未登録のNCが無い');
    await page.goto(`/nc/${r.id}`);
    await page.getByRole('button', { name: /プログラムファイルを参照/ }).click();
    await expect(page.getByTestId('pg-viewer-notice').or(page.locator('textarea').filter({ hasText: /\S/ }))).toBeVisible();
    const notice = page.getByTestId('pg-viewer-notice');
    if (await notice.count()) await expect(notice).toContainText(/登録されていません|読み込めませんでした/);
  });

  test('No.92 PGビューア: 自分のNCに登録が無くても、同じ加工ID(共通加工)のNCに登録されたプログラムを表示', async ({ page }) => {
    // 自分(p)には PROGRAM が無く、同じ machining_id の別NC(o)には実在する PROGRAM があるもの
    const r = await one<any>(`
      SELECT p.id, f.original_name FROM nc_programs p
      JOIN nc_programs o ON o.machining_id = p.machining_id AND o.id <> p.id
      JOIN nc_files f ON f.nc_program_id = o.id AND f.file_type='PROGRAM' AND NOT f.is_deleted
      WHERE NOT EXISTS (SELECT 1 FROM nc_files g WHERE g.nc_program_id=p.id AND g.file_type='PROGRAM' AND NOT g.is_deleted)
      ORDER BY p.id DESC LIMIT 1`);
    test.skip(!r, '共通加工で自分だけPGファイルが無いNCが無い');
    await page.goto(`/nc/${r.id}`);
    await page.getByRole('button', { name: /プログラムファイルを参照/ }).click();
    await expect(page.getByTestId('pg-viewer-notice')).toHaveCount(0);
    await expect(page.locator('textarea').first()).toHaveValue(/\S/);
  });
});

test.describe('作業記録', () => {
  for (const sys of ['mc', 'nc'] as const) {
    test(`No.82 ${sys.toUpperCase()}: 段取シートを選んでいないと作業記録を始められない`, async ({ page }) => {
      const t = sys === 'mc' ? 'mc_programs' : 'nc_programs';
      const r = await one<any>(`SELECT id FROM ${t} WHERE status IN ('APPROVED','PENDING_APPROVAL') ORDER BY id DESC LIMIT 1`);
      await page.goto(`/${sys}/${r.id}/record`);
      const btn = page.getByRole('button', { name: /作業を開始する/ }).first();
      await expect(btn).toBeVisible();
      await expect(btn).toBeDisabled();
    });
  }
});
