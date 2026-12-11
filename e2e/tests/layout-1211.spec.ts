import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { workSession, bearer } from '../lib/api';
import { pdfTexts, lines } from '../lib/pdf';
import { anyNc } from '../lib/data';
import { one } from '../lib/db';
import { PASSWORD, ADMIN_CODE } from '../lib/env';

// 12/11 対応分(No.36 図面の常時表示 / No.109 工程切り替えの枠 / No.104 機械一覧の列名 / No.87・No.99 NC段取シート)
// 画面のスクショは E2E_SHOT_DIR(未指定なら results/shots)に保存する
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(__dirname, '..', 'results', 'shots');
async function shot(page: Page, name: string) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
}
const norm = (s: string) => s.replace(/\s+/g, '');

/** 同じ部品に工程が2つ以上ある MC / NC */
async function mcWithProcesses() {
  return one<{ id: number }>(`
    SELECT p.id FROM mc_programs p JOIN parts pt ON pt.id=p.part_id
    WHERE pt.part_id IN (SELECT pt2.part_id FROM mc_programs p2 JOIN parts pt2 ON pt2.id=p2.part_id GROUP BY pt2.part_id HAVING count(*)>=2)
    ORDER BY p.id LIMIT 1`);
}
async function ncWithProcesses() {
  return one<{ id: number }>(`
    SELECT p.id FROM nc_programs p WHERE p.part_id IN (SELECT part_id FROM nc_programs GROUP BY part_id HAVING count(*)>=2)
    ORDER BY p.id LIMIT 1`);
}

test.describe('詳細画面のレイアウト', () => {
  test('No.36 MC詳細: Ridoc図面が右半分に常に表示され、「写真・図」タブには出ない', async ({ page }) => {
    const mc = await one<{ id: number }>(`SELECT p.id FROM mc_programs p JOIN parts pt ON pt.id=p.part_id WHERE pt.drawing_no IS NOT NULL AND p.status='APPROVED' ORDER BY p.id LIMIT 1`);
    await page.goto(`/mc/${mc!.id}`);
    const panel = page.getByTestId('drawing-side-panel');
    await expect(panel).toBeVisible();
    const img = panel.locator('img');
    await expect(img).toBeVisible();
    // 右半分(画面幅の半分付近から右端まで)
    const vw = page.viewportSize()!.width;
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThan(vw * 0.4);
    expect(box.x + box.width).toBeGreaterThan(vw - 5);
    await expect(page.getByText('基本情報').first()).toBeVisible();
    await shot(page, 'No36_MC詳細_図面を右半分に表示');
    // タブを切り替えても図面は出たまま
    await page.getByRole('button', { name: 'ツーリング', exact: true }).click();
    await expect(img).toBeVisible();
    // 「写真・図」タブに図面カードは無い
    await page.getByRole('button', { name: '写真・図', exact: true }).click();
    await expect(page.locator('main, div').getByText('クリックで拡大表示', { exact: true })).toHaveCount(0);
    await expect(img).toBeVisible();
    // クリックで従来の拡大表示
    await img.click();
    await expect(page.getByText(/📋 図面 — /)).toBeVisible();
    await shot(page, 'No36_MC詳細_図面の拡大表示');
  });

  test('No.36 NC詳細: Ridoc図面が右半分に常に表示され、「写真・図」タブには出ない', async ({ page }) => {
    const nc = await anyNc();
    await page.goto(`/nc/${nc.id}`);
    const panel = page.getByTestId('drawing-side-panel');
    await expect(panel).toBeVisible();
    const img = panel.locator('img');
    await expect(img).toBeVisible();
    const vw = page.viewportSize()!.width;
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThan(vw * 0.4);
    await shot(page, 'No36_NC詳細_図面を右半分に表示');
    await page.getByRole('button', { name: '写真・図', exact: true }).click();
    await expect(page.getByText('クリックで拡大表示', { exact: true })).toHaveCount(0);
    await img.click();
    await expect(page.getByText(/📋 図面 — /)).toBeVisible();
  });

  test('No.36 図面が複数登録されているときは ◀ ▶ で切り替えられる', async ({ page }) => {
    const nc = await anyNc();
    await page.goto(`/nc/${nc.id}`);
    const panel = page.getByTestId('drawing-side-panel');
    await expect(panel.locator('img')).toBeVisible();
    test.skip(await panel.getByRole('button', { name: '▶' }).count() === 0, 'この図面番号の登録は1件のみ');
    await expect(panel.getByText('1 / 2')).toBeVisible();
    await panel.getByRole('button', { name: '▶' }).click();
    await expect(panel.getByText('2 / 2')).toBeVisible();
    await expect(panel.locator('img')).toHaveAttribute('src', /index=1/);
  });

  for (const sys of ['MC', 'NC'] as const) {
    test(`No.109 ${sys}詳細: 工程切り替えで機種名が1行で表示される`, async ({ page }) => {
      const r = sys === 'MC' ? await mcWithProcesses() : await ncWithProcesses();
      test.skip(!r, `同じ部品に工程が2つ以上ある ${sys} が無い`);
      await page.goto(`/${sys.toLowerCase()}/${r!.id}`);
      const sw = page.getByTestId('process-switch');
      await expect(sw).toBeVisible();
      const open = sw.getByRole('button', { name: 'OPEN' });
      if (await open.count()) await open.click();   // NC は最初から開いている
      const label = sw.getByText(/NL-2500MC\/700/).first();
      await expect(label).toBeVisible();
      // 1行で収まっている(高さが1行分)
      const h = (await label.boundingBox())!.height;
      expect(h, `機種名の高さ ${h}px(2行に折り返していないこと)`).toBeLessThan(24);
      await shot(page, `No109_${sys}詳細_工程切り替え`);
    });
  }
});

test.describe('機械マスタ', () => {
  test('No.104 機械一覧の列名が『機械』『機種』', async ({ page }) => {
    await page.goto('/admin/login');
    await page.getByPlaceholder('例: ADMIN001').fill(ADMIN_CODE);
    await page.getByPlaceholder('パスワードを入力').fill(PASSWORD);
    await page.getByPlaceholder('パスワードを入力').press('Enter');
    await page.waitForURL(url => !String(url).includes('/admin/login'));
    await page.goto('/admin/machines');
    await expect(page.locator('th').first()).toBeVisible();
    // 並べ替えの記号(⇅ 等)を除いた列名
    const heads = (await page.locator('th').allInnerTexts()).map(t => t.replace(/[^\p{L}]/gu, ''));
    expect(heads).toContain('機械');
    expect(heads).toContain('機種');
    expect(heads).not.toContain('機械コード');
    expect(heads).not.toContain('機械名');
    await shot(page, 'No104_機械一覧_列名');
    await page.getByRole('button', { name: '＋ 新規機械追加' }).click();
    await expect(page.locator('label', { hasText: /^機械\s*\*$/ })).toBeVisible();
    await expect(page.locator('label', { hasText: /^機種\s*\*$/ })).toBeVisible();
    await shot(page, 'No104_機械追加_項目名');
  });
});

test.describe('NC段取シート(MC段取シートにそろえる)', () => {
  test('No.87/No.99 「L」は「工程 No」、承認ステは印字しない、出力日時は左下に「発行:」', async ({ request }) => {
    const nc = await anyNc();
    const s = await workSession(request, { nc: nc.id, type: 'setup_print' });
    const res = await request.post(`/api/nc/${nc.id}/repeat-print`, { headers: bearer(s.access_token), data: { purpose: 'setup' } });
    expect(res.status(), await res.text().catch(() => '')).toBe(201);
    const buf = await res.body();
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    fs.writeFileSync(path.join(SHOT_DIR, 'No87_99_NC段取シート.pdf'), buf);
    const t = await pdfTexts(buf);
    const rows = lines(t.items).map(l => ({ ...l, n: norm(l.text) }));
    expect(rows.some(r => r.n.includes('工程No')), '「工程 No」がある').toBeTruthy();
    expect(rows.some(r => /^Ｌ/.test(r.n)), '「Ｌ」の行が無い').toBeFalsy();
    expect(rows.some(r => r.n.includes('承認ステ')), '承認ステが無い').toBeFalsy();
    expect(rows.some(r => r.n.includes('出力日時')), '出力日時が無い').toBeFalsy();
    const issued = rows.filter(r => /^発行:\d{4}\/\d{2}\/\d{2}\d{2}:\d{2}:\d{2}/.test(r.n));
    expect(issued.length, '各ページに「発行: 日時」').toBe(t.pages);
    // 左下(下端から 2cm 以内・左半分)
    const it = t.items.find(i => i.str.includes('発行'))!;
    expect(it.y).toBeLessThan(57);
    expect(it.x).toBeLessThan(200);
  });
});
