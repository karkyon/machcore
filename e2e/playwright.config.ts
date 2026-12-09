import { defineConfig } from '@playwright/test';

// 実行先は環境変数で指定する(scripts/run_e2e_14.py / local/run_local.sh が設定)
//   E2E_BASE_URL   Web の URL(例 http://localhost:3910)
//   E2E_DB_URL     E2E 用に複製したDB(テストデータの検索・後片付けに使う。本番DBは指定しない)
//   E2E_INSTANCE   internal | group
//   E2E_CHROME     Chromium/Chrome の実行ファイル(未指定なら Playwright 同梱のもの)
export default defineConfig({
  testDir: './tests',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [
    ['list'],
    ['json', { outputFile: process.env.E2E_RESULT_JSON || 'results/result.json' }],
  ],
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://localhost:3010',
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    viewport: { width: 1600, height: 1000 },
    ignoreHTTPSErrors: true,
    screenshot: 'only-on-failure',
    trace: 'off',
    launchOptions: process.env.E2E_CHROME ? { executablePath: process.env.E2E_CHROME, args: ['--no-sandbox'] } : { args: ['--no-sandbox'] },
  },
  outputDir: process.env.E2E_ARTIFACTS || 'results/artifacts',
});
