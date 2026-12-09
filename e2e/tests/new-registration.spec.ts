import { test, expect } from '@playwright/test';
import { workSession, signIn } from '../lib/api';
import { one, q } from '../lib/db';
import { activeMachines } from '../lib/data';
import { INSTANCE } from '../lib/env';

const norm = (s: string) => s.replace(/[\s　]+/g, '');
const label = (m: { code: string; name: string }) => norm(m.code) === norm(m.name) ? m.code : `${m.code} <${m.name}>`;

async function pickPart(page: any) {
  const p = await one<any>(`SELECT drawing_no FROM parts WHERE is_active ORDER BY id DESC LIMIT 1`);
  // 画面の準備(hydration)前に入力すると消えるため、見出しが出てから入力する
  await expect(page.getByRole('heading', { name: '① 部品を選択' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await page.getByPlaceholder('検索ワード').fill(p.drawing_no);
  await page.getByPlaceholder('検索ワード').press('Enter');
  await page.getByRole('button', { name: new RegExp(p.drawing_no.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
}

test.describe('新規登録(仮登録)', () => {
  test('No.71 MC: ①で部品を選ぶまで②は入力できない', async ({ page, request }) => {
    await signIn(page, await workSession(request, { type: 'edit' }));
    await page.goto('/mc/new');
    await expect(page.getByRole('heading', { name: '① 部品を選択' })).toBeVisible();
    await expect(page.locator('fieldset', { has: page.getByText('② 加工情報を入力') }).locator('input, select, textarea').first()).toBeDisabled();
    await pickPart(page);
    await expect(page.locator('fieldset', { has: page.getByText('② 加工情報を入力') }).locator('input, select, textarea').first()).toBeEnabled();
  });

  test('No.64/No.88 MC: 機械の選択肢が「機械コード <機種名>」で、有効なMC機械が1台以上ある', async ({ page, request }) => {
    const ms = await activeMachines('MC');
    expect(ms.length, `${INSTANCE} に有効なMC機械がない(No.88)`).toBeGreaterThan(0);
    await signIn(page, await workSession(request, { type: 'edit' }));
    await page.goto('/mc/new');
    await pickPart(page);
    const opts = (await page.locator('fieldset select').first().locator('option').allInnerTexts()).map(norm);
    expect(opts).toContain(norm(label(ms[0])));
  });

  test('No.71 NC: ①で部品を選ぶまで②は入力できない・加工時間/掴代の欄が無い', async ({ page, request }) => {
    await signIn(page, await workSession(request, { type: 'edit' }));
    await page.goto('/nc/new');
    await expect(page.locator('fieldset', { has: page.getByText('② 加工情報を入力') }).locator('input, select, textarea').first()).toBeDisabled();
    await expect(page.getByText('加工時間')).toHaveCount(0);
    await expect(page.getByText('掴代')).toHaveCount(0);
  });

  test('No.85 NC: 「仮登録する」を1回押すだけで登録され、変更・登録画面へ進む(二重登録しない)', async ({ page, request }) => {
    const ms = await activeMachines('NC');
    test.skip(ms.length === 0, '有効なNC機械が無い');
    await signIn(page, await workSession(request, { type: 'edit' }));
    await page.goto('/nc/new');
    await pickPart(page);
    await page.getByPlaceholder('例: 1').fill('9');
    await page.locator('fieldset select').first().selectOption(String(ms[0].id));
    const before = (await one<any>(`SELECT coalesce(max(id),0) m FROM nc_programs`)).m;
    await page.getByRole('button', { name: '✓ 仮登録する' }).click();
    await page.waitForURL(/\/nc\/\d+\/edit/, { timeout: 20000 });
    const created = await q(`SELECT id FROM nc_programs WHERE id > $1`, [before]);
    expect(created.length).toBe(1);
  });
});
