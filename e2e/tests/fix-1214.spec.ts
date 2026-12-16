import { test, expect, Page, APIRequestContext } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { workSession, signIn, bearer } from '../lib/api';
import { one, q, userId } from '../lib/db';
import { OP_CODE, ADMIN_CODE, TRAINEE_CODE, PASSWORD } from '../lib/env';

// 12/14 対応分(No.50 過去記録 / No.74 NC訂正 / No.75・No.86 MC作業記録 / No.93 MC削除 / No.100 研修生)
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(__dirname, '..', 'results', 'shots');
async function shot(page: Page, name: string) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
}

/** 段取シートの印刷記録を1件作る(E2E 用の複製DBにだけ書く) */
async function addSheetLog(sys: 'mc' | 'nc', programId: number): Promise<number> {
  const op = await userId(OP_CODE);
  const v = sys === 'mc'
    ? await one<any>(`SELECT d.version FROM mc_programs p JOIN mc_machining_details d ON d.machining_id=p.machining_id WHERE p.id=$1`, [programId])
    : await one<any>(`SELECT d.version FROM nc_programs p JOIN nc_machining_details d ON d.k_id=p.machining_id WHERE p.id=$1`, [programId]);
  const r = sys === 'mc'
    ? await one<any>(`INSERT INTO mc_setup_sheet_logs(mc_program_id, operator_id, printed_at, version, print_method, purpose, quantity) VALUES ($1,$2,now(),$3,'MANUAL','setup',1) RETURNING id`, [programId, op, v?.version ?? null])
    : await one<any>(`INSERT INTO setup_sheet_logs(nc_program_id, operator_id, printed_at, version, print_method, purpose, quantity) VALUES ($1,$2,now(),$3,'MANUAL','setup',1) RETURNING id`, [programId, op, v?.version ?? null]);
  return r.id;
}

test.describe('No.50 作業記録なしで回収した段取シートを過去記録に表示', () => {
  for (const sys of ['mc', 'nc'] as const) {
    test(`No.50 ${sys.toUpperCase()}: 作業記録なしで回収した段取シートが過去記録に出る(出力・回収の日時と担当者・理由)`, async ({ page, request }) => {
      const t = sys === 'mc' ? 'mc_programs' : 'nc_programs';
      const p = await one<any>(`SELECT id FROM ${t} WHERE status IN ('APPROVED','PENDING_APPROVAL') ORDER BY id DESC LIMIT 1`);
      const logId = await addSheetLog(sys, p.id);
      const reason = `参考として回収`;
      const detail = `E2E No.50 ${Date.now()}`;
      const res = await request.put(`/api/dashboard/${sys}-setup-sheet-logs/${logId}/mark-lost`, { data: { reason, detail, userId: await userId(ADMIN_CODE) } });
      expect(res.status(), await res.text()).toBeLessThan(300);
      await page.goto(`/${sys}/${p.id}/record`);
      const item = page.getByTestId('lost-sheet-past-item').filter({ hasText: detail });
      await expect(item).toBeVisible();
      await expect(item).toContainText('作業記録なしで回収');
      await expect(item).toContainText(reason);
      await expect(item).toContainText('E2E 作業者');   // 出力した人
      await expect(item).toContainText('E2E 管理者');   // 回収した人
      await expect(item).toContainText(/回収: \d{2}\/\d{2}\/\d{2} \d{2}:\d{2}/);
      // 未回収の段取シート一覧には出ない
      const logs = await (await request.get(`/api/${sys}/${p.id}/setup-sheet-logs`)).json();
      const arr = Array.isArray(logs) ? logs : (logs.data ?? logs);
      expect(arr.find((l: any) => l.id === logId)?.lost_by_name).toBe('E2E 管理者');
      await item.scrollIntoViewIfNeeded();
      await shot(page, `No50_${sys.toUpperCase()}作業記録_過去記録に回収済みシート`);
    });
  }
});

test.describe('No.74 NC: 訂正ではバージョンを上げない', () => {
  test('No.74 NC: 終了確認で「訂正」を選ぶとバージョンが変わらない(変更履歴には残る)', async ({ page, request }) => {
    const nc = await one<any>(`SELECT p.id, d.version FROM nc_programs p JOIN nc_machining_details d ON d.k_id=p.machining_id WHERE p.status IN ('APPROVED','PENDING_APPROVAL') ORDER BY p.id DESC LIMIT 1`);
    await signIn(page, await workSession(request, { nc: nc.id, type: 'edit' }));
    await page.goto(`/nc/${nc.id}/edit`);
    // 入力ミスの訂正を想定して クランプ / 備考 を少し直す
    const note = page.getByPlaceholder('クランプ条件・注意事項など');
    await expect(note).toBeVisible();
    await note.fill((await note.inputValue()) + ' ');
    await page.getByRole('button', { name: /作業完了（登録）/ }).first().click();
    await expect(page.getByText('終了確認 — 変更内容を記録')).toBeVisible();
    await page.getByRole('button', { name: '訂正', exact: true }).click();
    await expect(page.getByText('訂正: バージョンは変わりません')).toBeVisible();
    const marker = `E2E NC訂正 ${Date.now()}`;
    await page.getByPlaceholder('変更の詳細内容を入力...').fill(marker);
    await shot(page, 'No74_NC終了確認_訂正');
    await page.getByRole('button', { name: /登録する/ }).click();
    await expect.poll(async () => (await one<any>(`SELECT count(*)::int c FROM change_history WHERE nc_program_id=$1 AND content LIKE $2`, [nc.id, `%${marker}%`]))?.c, { timeout: 15000 }).toBe(1);
    const h = await one<any>(`SELECT version_before, version_after FROM change_history WHERE nc_program_id=$1 AND content LIKE $2`, [nc.id, `%${marker}%`]);
    expect(h.version_after).toBe(h.version_before);
    const v = await one<any>(`SELECT d.version FROM nc_programs p JOIN nc_machining_details d ON d.k_id=p.machining_id WHERE p.id=$1`, [nc.id]);
    expect(v.version).toBe(h.version_before);
  });
});

test.describe('MC作業記録(段取シート一覧から選んで登録)', () => {
  test('No.75/No.86 MC: 登録直後もプログラム担当・PrgTime・±が表示され、選んだ段取シートが回収済みになる', async ({ page, request }) => {
    // 機械が有効な承認済みMC(group では無効の機械が多く、今回使用機械が自動で入らないため)
    const mc = await one<any>(`SELECT p.id FROM mc_programs p JOIN mc_machining_details d ON d.machining_id=p.machining_id
      JOIN machines m ON m.id=d.machine_id WHERE p.status='APPROVED' AND m.is_active ORDER BY p.id DESC LIMIT 1`)
      ?? await one<any>(`SELECT id FROM mc_programs WHERE status='APPROVED' ORDER BY id DESC LIMIT 1`);
    const logId = await addSheetLog('mc', mc.id);
    await signIn(page, await workSession(request, { mc: mc.id, type: 'work_record' }));
    await page.goto(`/mc/${mc.id}/record`);
    const form = page.locator('div').filter({ has: page.getByRole('heading', { name: '💾 プログラム' }) }).last();
    await expect(form).toBeVisible();
    // 初期データ(詳細・作業記録一覧・機械)の読み込みが終わってから入力する
    await page.waitForLoadState('networkidle');
    // 今回使用機械: 自動で入らない(機械が無効など)ときは有効な機械を選ぶ
    const machineSel = page.locator('select').first();
    if (!(await machineSel.inputValue())) {
      const v = await machineSel.locator('option').nth(1).getAttribute('value');
      if (v) await machineSel.selectOption(v);
    }
    await expect(machineSel).not.toHaveValue('');
    // [No.86] 段取シート一覧から、今回の段取シートを選ぶ(段取シートバックではない)
    const sheetBtn = page.locator(`[data-sheet-id="${logId}"]`);
    await sheetBtn.click();
    await expect(sheetBtn).toHaveClass(/bg-teal-50/);
    const prgMan = form.locator('select').first();
    await prgMan.selectOption({ label: 'E2E 作業者' });
    await expect(prgMan).toHaveValue(String(await userId(OP_CODE)));
    const nums = form.locator('input[type=number]');
    await nums.nth(0).fill('1');
    await nums.nth(1).fill('30');
    await form.getByRole('button', { name: '＋', exact: true }).click();
    const qty = page.locator('label', { hasText: '全良品数（ワーク数）' }).locator('xpath=..').locator('input:visible').first();
    await qty.fill('5');
    // 同じ内容の記録が60秒以内にあると二重登録防止で既存を返すため、備考で区別する
    await page.getByPlaceholder('問題点・注意事項・特記事項').fill(`E2E No.75/86 ${Date.now()}`);
    await page.getByRole('button', { name: /作業完了（登録）/ }).click();
    // [No.86] 一覧から選んだ段取シートに紐付いて回収済みになる
    await expect.poll(async () => (await one<any>(`SELECT work_collected FROM mc_setup_sheet_logs WHERE id=$1`, [logId]))?.work_collected, { timeout: 15000 }).toBe(true);
    const wr = await one<any>(`SELECT prg_man, prg_time_min, prg_plas FROM work_records WHERE mc_setup_sheet_log_id=$1`, [logId]);
    expect(wr, '作業記録が段取シートに紐付いている').toBeTruthy();
    expect(wr.prg_time_min).toBe(90);
    // [No.75] 登録直後の画面でも入力した値が表示されている
    await expect(prgMan).toHaveValue(String(await userId(OP_CODE)));
    await expect(nums.nth(0)).toHaveValue('1');
    await expect(nums.nth(1)).toHaveValue('30');
    await expect(form.getByRole('button', { name: '＋', exact: true })).toHaveClass(/bg-teal-600/);
    await form.scrollIntoViewIfNeeded();
    await shot(page, 'No75_86_MC作業記録_登録直後');
  });
});

/** 新規登録(承認前・作業記録なし)のMCを API で1件作る */
async function newMc(request: APIRequestContext): Promise<number> {
  const s = await workSession(request, { type: 'edit' });
  const part = await one<any>(`SELECT id FROM parts ORDER BY id LIMIT 1`);
  const next = await (await request.get('/api/mc/next-machining-id')).json();
  const machiningId = next.next_machining_id ?? next.machining_id ?? next.next ?? next;
  const res = await request.post('/api/mc', { headers: bearer(s.access_token), data: { part_id: part.id, machining_id: Number(machiningId), note: 'E2E No.93 削除テスト' } });
  expect(res.status(), await res.text()).toBeLessThan(300);
  const b = await res.json();
  return b.id ?? b.mc_id ?? b.data?.id;
}

test.describe('No.93 新規登録を間違えたMCの削除(管理者のみ)', () => {
  test('No.93 作業者は削除できない・承認されたことのあるMCは削除できない', async ({ request }) => {
    const id = await newMc(request);
    const op = await workSession(request, { mc: id, type: 'edit' });
    const r1 = await request.delete(`/api/mc/${id}`, { headers: bearer(op.access_token) });
    expect(r1.status()).toBe(403);
    const approved = await one<any>(`SELECT id FROM mc_programs WHERE status='APPROVED' ORDER BY id DESC LIMIT 1`);
    const adm = await workSession(request, { mc: approved.id, type: 'edit', code: ADMIN_CODE });
    const r2 = await request.delete(`/api/mc/${approved.id}`, { headers: bearer(adm.access_token) });
    expect(r2.status()).toBe(409);
    expect(await one<any>(`SELECT id FROM mc_programs WHERE id=$1`, [approved.id])).toBeTruthy();
    // 後片付け
    const adm2 = await workSession(request, { mc: id, type: 'edit', code: ADMIN_CODE });
    expect((await request.delete(`/api/mc/${id}`, { headers: bearer(adm2.access_token) })).status()).toBe(200);
  });

  test('No.93 管理者は変更・登録画面の「削除」から、MC_id を入力して削除できる', async ({ page, request }) => {
    const id = await newMc(request);
    await signIn(page, await workSession(request, { mc: id, type: 'edit', code: ADMIN_CODE }));
    await page.goto(`/mc/${id}/edit`);
    await page.getByTestId('mc-delete-open').click();
    const modal = page.getByTestId('mc-delete-modal');
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('mc-delete-submit')).toBeDisabled();
    await page.getByTestId('mc-delete-confirm-input').fill(String(id));
    await expect(page.getByTestId('mc-delete-submit')).toBeEnabled();
    await shot(page, 'No93_MC削除_確認');
    await page.getByTestId('mc-delete-submit').click();
    await page.waitForURL(u => /\/mc\/?$/.test(new URL(String(u)).pathname));
    expect(await one<any>(`SELECT id FROM mc_programs WHERE id=$1`, [id])).toBeNull();
    const log = await one<any>(`SELECT detail FROM system_logs WHERE category='MC_DELETE' ORDER BY id DESC LIMIT 1`);
    expect(log.detail.mc_id).toBe(id);
  });

  test('No.93 作業者の変更・登録画面には「削除」ボタンが出ない', async ({ page, request }) => {
    const mc = await one<any>(`SELECT id FROM mc_programs WHERE status IN ('APPROVED','PENDING_APPROVAL') ORDER BY id DESC LIMIT 1`);
    await signIn(page, await workSession(request, { mc: mc.id, type: 'edit' }));
    await page.goto(`/mc/${mc.id}/edit`);
    await expect(page.getByRole('button', { name: /作業完了（登録）/ })).toBeVisible();
    await expect(page.getByTestId('mc-delete-open')).toHaveCount(0);
  });
});

test.describe('No.100 研修生の権限', () => {
  test('No.100 研修生は変更・登録(編集)の認証ができず、理由が表示される', async ({ page }) => {
    const mc = await one<any>(`SELECT id FROM mc_programs WHERE status='APPROVED' ORDER BY id DESC LIMIT 1`);
    await page.goto(`/mc/${mc.id}/edit`);
    await page.getByRole('button', { name: /この作業を開始する/ }).click();
    // 担当者を選んでパスワードを入れる(AuthModal)
    const trainee = page.getByText('E2E 研修生', { exact: true }).first();
    await trainee.click();
    await page.locator('input[type=password]').fill(PASSWORD);
    await page.locator('input[type=password]').press('Enter');
    await expect(page.getByText(/研修生は新規登録・変更登録はできません/)).toBeVisible();
    await shot(page, 'No100_研修生_変更登録の認証');
  });

  test('No.100 研修生は作業記録・段取シート発行はでき、編集・承認はできない(API)', async ({ request }) => {
    const mc = await one<any>(`SELECT id FROM mc_programs WHERE status='APPROVED' ORDER BY id DESC LIMIT 1`);
    const tid = await userId(TRAINEE_CODE);
    // 編集セッションは発行されない
    const e = await request.post('/api/auth/work-session', { data: { operator_id: tid, password: PASSWORD, session_type: 'edit', nc_program_id: 0, mc_program_id: mc.id } });
    expect(e.status()).toBe(403);
    // 作業記録・段取シート発行のセッションは発行される
    const wr = await workSession(request, { mc: mc.id, type: 'work_record', code: TRAINEE_CODE });
    const sp = await workSession(request, { mc: mc.id, type: 'setup_print', code: TRAINEE_CODE });
    expect(wr.operator.role).toBe('TRAINEE');
    // 段取シートの回収(作業記録の一部)はできる
    const logId = await addSheetLog('mc', mc.id);
    const c = await request.put(`/api/mc/${mc.id}/setup-sheet-logs/${logId}/collect`, { headers: bearer(wr.access_token) });
    expect(c.status(), await c.text()).toBeLessThan(300);
    // ツーリングの保存(変更・登録の操作)はできない
    const tl = await request.put(`/api/mc/${mc.id}/tooling`, { headers: bearer(sp.access_token), data: { tooling: [] } });
    expect(tl.status()).toBe(403);
    // 承認資格が付いていても承認できない
    const pend = await one<any>(`SELECT id FROM mc_programs WHERE status='PENDING_APPROVAL' ORDER BY id DESC LIMIT 1`);
    if (pend) {
      const a = await request.post(`/api/mc/${pend.id}/approve`, { data: { operator_id: tid, password: PASSWORD } });
      expect(a.status()).toBe(403);
      expect(await a.text()).toContain('研修生は承認できません');
    }
  });

  test('No.100 社員マスタでロール「研修生」を選べる', async ({ page }) => {
    await page.goto('/admin/login');
    await page.getByPlaceholder('例: ADMIN001').fill(ADMIN_CODE);
    await page.getByPlaceholder('パスワードを入力').fill(PASSWORD);
    await page.getByPlaceholder('パスワードを入力').press('Enter');
    await page.waitForURL(url => !String(url).includes('/admin/login'));
    await page.goto('/admin/users');
    await expect(page.getByText('E2E 研修生').first()).toBeVisible();
    const row = page.locator('tr', { hasText: 'E2E 研修生' }).first();
    await expect(row).toContainText('研修生');
    await row.getByRole('button').first().click();
    await expect(page.getByTestId('trainee-note')).toBeVisible();
    await shot(page, 'No100_社員マスタ_研修生');
  });
});
