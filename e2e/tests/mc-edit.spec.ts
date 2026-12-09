import { test, expect } from '@playwright/test';
import { workSession, signIn } from '../lib/api';
import { one } from '../lib/db';

test.describe('MC変更・登録', () => {
  test('No.78 備考に追加した行が終了確認の「内容」に入り、No.74「訂正」ではバージョンが変わらない', async ({ page, request }) => {
    const mc = await one<any>(`SELECT p.id, d.version FROM mc_programs p JOIN mc_machining_details d ON d.machining_id=p.machining_id WHERE p.status IN ('APPROVED','PENDING_APPROVAL') ORDER BY p.id DESC LIMIT 1`);
    await signIn(page, await workSession(request, { mc: mc.id, type: 'edit' }));
    await page.goto(`/mc/${mc.id}/edit`);
    const note = page.locator('textarea').nth(1);   // クランプ / 備考 の順
    await expect(note).toBeVisible();
    const added = `E2E訂正テスト ${Date.now()}`;
    await note.fill((await note.inputValue()) + '\n' + added);
    await page.getByRole('button', { name: '作業完了（登録）' }).click();
    const modal = page.getByText('終了確認 — 変更内容を記録');
    await expect(modal).toBeVisible();
    // [No.78] 追加した行だけが「内容」に自動で入る
    const detail = page.locator('textarea').filter({ hasText: added }).last();
    await expect(detail).toHaveValue(added);
    // [No.74] 訂正 → バージョンは変わらない
    await page.getByRole('button', { name: '訂正', exact: true }).click();
    await expect(page.getByText('訂正: バージョンは変わりません')).toBeVisible();
    await page.getByRole('button', { name: /登録する/ }).click();
    // 終了確認の登録が変更履歴に入るのを待ってから、バージョンが変わっていないことを確かめる
    await expect.poll(async () => (await one<any>(`SELECT count(*)::int c FROM mc_change_history WHERE mc_program_id=$1 AND content LIKE $2`, [mc.id, `%${added}%`]))?.c, { timeout: 15000 }).toBe(1);
    const h = await one<any>(`SELECT version_before, version_after FROM mc_change_history WHERE mc_program_id=$1 AND content LIKE $2`, [mc.id, `%${added}%`]);
    const v = await one<any>(`SELECT d.version FROM mc_programs p JOIN mc_machining_details d ON d.machining_id=p.machining_id WHERE p.id=$1`, [mc.id]);
    expect(v.version).toBe(mc.version);
    if (h.version_after) expect(h.version_after).toBe(mc.version);
  });

  test('No.76 基本情報に工程No、プログラム情報に単体/フォルダ切替がある', async ({ page, request }) => {
    const id = (await one<any>(`SELECT id FROM mc_programs WHERE status IN ('APPROVED','PENDING_APPROVAL') ORDER BY id DESC LIMIT 1`)).id;
    await signIn(page, await workSession(request, { mc: id, type: 'edit' }));
    await page.goto(`/mc/${id}/edit`);
    await expect(page.getByText('工程No', { exact: false }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /(単体ファイル|フォルダ単位)に切替/ })).toBeVisible();
  });

  test('No.40 変更・登録画面のIDの横に「{id}」が出ない', async ({ page, request }) => {
    const id = (await one<any>(`SELECT id FROM mc_programs ORDER BY id DESC LIMIT 1`)).id;
    await signIn(page, await workSession(request, { mc: id, type: 'edit' }));
    await page.goto(`/mc/${id}/edit`);
    await expect(page.getByText(/MCID/).first()).toBeVisible();
    expect(await page.locator('body').innerText()).not.toMatch(/[{｛]id[}｝]/);
  });
});
