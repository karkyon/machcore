import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { one, q, userId } from '../lib/db';
import { OP_CODE } from '../lib/env';

// 12/16 対応分(No.113 フォルダ単位のプログラムファイル表示名)
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(__dirname, '..', 'results', 'shots');
async function shot(page: Page, name: string) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
}

/** 承認済みMCを1件、フォルダ単位(E2E.WPD)・主Oナンバ E2E1586.MPF にし、プログラムファイルを登録する(E2E 用の複製DBにだけ書く)。
 *  サブプログラムを後からアップロードしたことにして、従来の表示(先頭=新しい順)ではサブが出る状態を作る */
async function folderMc(files: { name: string; role?: string | null; minutesAgo: number }[]) {
  const mc = await one<any>(`SELECT p.id, p.machining_id FROM mc_programs p WHERE p.status='APPROVED' ORDER BY p.id DESC LIMIT 1`);
  await q(`UPDATE mc_machining_details SET pg_is_folder=true, pg_folder_name='E2E.WPD', o_number='E2E1586.MPF' WHERE machining_id=$1`, [mc.machining_id]);
  await q(`UPDATE mc_files SET is_deleted=true WHERE mc_program_id=$1 AND file_type='PROGRAM'`, [mc.id]);
  const op = await userId(OP_CODE);
  for (const f of files) {
    await q(`INSERT INTO mc_files(mc_program_id, file_type, original_name, stored_name, mime_type, file_path, file_size, pg_role, folder_name, uploaded_by, uploaded_at)
             VALUES ($1,'PROGRAM',$2,$2,'text/plain',$3,10,$4,'E2E.WPD',$5, now() - ($6 || ' minutes')::interval)`,
      [mc.id, f.name, `/tmp/e2e/MC/files/Programs/${mc.machining_id}/E2E.WPD/${f.name}`, f.role ?? null, op, String(f.minutesAgo)]);
  }
  return mc.id as number;
}

test.describe('No.113 フォルダ単位のプログラムファイル表示', () => {
  test('No.113 フォルダ単位では、後から入ったサブ(.SPF)ではなく主Oナンバのファイルを表示する', async ({ page }) => {
    const id = await folderMc([
      { name: 'E2E1586.MPF', minutesAgo: 30 },
      { name: 'E2E1602.SPF', minutesAgo: 1 },   // 新しい順の先頭(修正前はこれが出ていた)
    ]);
    await page.goto(`/mc/${id}`);
    const name = page.getByTestId('mc-program-file-name');
    await expect(name).toHaveText('E2E1586.MPF');
    await expect(page.getByText('フォルダ単位: E2E.WPD')).toBeVisible();
    await shot(page, 'No113_フォルダ単位_主Oナンバのファイルを表示');
  });

  test('No.113 主Oナンバのファイルが無ければメイン判定のファイル、それも無ければフォルダ名だけを表示する', async ({ page }) => {
    let id = await folderMc([
      { name: 'E2E0001.MPF', role: 'MAIN', minutesAgo: 30 },
      { name: 'E2E1602.SPF', minutesAgo: 1 },
    ]);
    await page.goto(`/mc/${id}`);
    await expect(page.getByTestId('mc-program-file-name')).toHaveText('E2E0001.MPF');

    id = await folderMc([
      { name: 'E2E1601.SPF', minutesAgo: 30 },
      { name: 'E2E1602.SPF', minutesAgo: 1 },
    ]);
    await page.goto(`/mc/${id}`);
    await expect(page.getByTestId('mc-program-file-name')).toHaveText('E2E.WPD');
    await expect(page.getByText(/フォルダ単位（2ファイル）/)).toBeVisible();
    await expect(page.getByText('E2E1602.SPF')).toHaveCount(0);
  });
});
