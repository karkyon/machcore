import { test, expect } from '@playwright/test';
import { workSession, signIn } from '../lib/api';
import { one, q } from '../lib/db';

// 対応済み(No.1〜63)のうち画面で確かめられるものの回帰確認
async function mcWithWoAndIp() {
  const r = await one<any>(`SELECT p.id FROM mc_programs p WHERE EXISTS(SELECT 1 FROM mc_work_offsets w WHERE w.machining_id=p.machining_id)
    AND EXISTS(SELECT 1 FROM mc_index_programs i WHERE i.machining_id=p.machining_id) ORDER BY p.id DESC LIMIT 1`);
  if (!r) throw new Error('ワークオフセットとインデックスのあるMCがありません');
  return r.id as number;
}

test.describe('回帰(対応済み課題)', () => {
  test('No.48 MC詳細のインデックスプログラムに「第0軸」列が無い(STEP/N・第1軸・第2軸)', async ({ page }) => {
    const id = await mcWithWoAndIp();
    await page.goto(`/mc/${id}`);
    await page.getByRole('button', { name: 'インデックスプログラム' }).click();
    const ths = (await page.locator('table thead th').allInnerTexts()).map(s => s.trim());
    expect(ths).not.toContain('第0軸');
    expect(ths).toEqual(expect.arrayContaining(['STEP/N', '第1軸', '第2軸']));
  });

  test('No.46 MC詳細のワークオフセットは登録順(旧 WOD_ID 順)', async ({ page }) => {
    const id = await mcWithWoAndIp();
    const want = (await q<any>(`SELECT g_code FROM mc_work_offsets w JOIN mc_programs p ON p.machining_id=w.machining_id WHERE p.id=$1 ORDER BY w.sort_order, w.id`, [id])).map(r => r.g_code);
    await page.goto(`/mc/${id}`);
    await page.getByRole('button', { name: 'ワークオフセット' }).click();
    await expect(page.getByText(/ワークオフセット \(\d+レコード\)/)).toBeVisible();
    // ワークオフセット表(見出しが G X Y Z)の1列目(G)だけを上から読む
    const table = page.locator('table', { has: page.locator('th', { hasText: /^G$/ }) }).first();
    const shown = (await table.locator('tbody tr td:first-child').allInnerTexts()).map(t => t.trim());
    expect(shown).toEqual(want.map((g: string | null) => (g ?? '').trim()));
  });

  test('No.5/No.39 MC詳細の時間表記が 0h0m0s(小文字)', async ({ page }) => {
    const id = await mcWithWoAndIp();
    await page.goto(`/mc/${id}`);
    await expect(page.getByText(/\d+h\d+m\d+s/).first()).toBeVisible();
    const body = await page.locator('body').innerText();
    expect(body).not.toMatch(/\d+H ?\d+M/);
  });

  test('No.61 サイクルタイム入力欄を選ぶと値が選択され「042」にならない', async ({ page, request }) => {
    const id = (await one<any>(`SELECT id FROM mc_programs WHERE status IN ('APPROVED','PENDING_APPROVAL') ORDER BY id DESC LIMIT 1`)).id;
    await signIn(page, await workSession(request, { mc: id, type: 'edit' }));
    await page.goto(`/mc/${id}/edit`);
    const sec = page.locator('input[type=number][max="59"]').nth(1);
    await sec.click();
    await page.keyboard.type('42');
    await expect(sec).toHaveValue('42');
  });
});
