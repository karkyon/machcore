# MachCore E2E(Playwright)

フィードバック課題表の No.xx ごとに、画面・API・段取シートPDF を自動で確かめるテスト。
テスト名の先頭の `No.xx` で課題と結び付け、`summarize.mjs` が課題番号ごとに PASS / FAIL を集計する。
E2E で確かめない課題(保留・未対応・Windows アプリ等)とその理由は `coverage.json`。

## .14(本番と同じ設定・データ)で流す
本番DB・本番の画面には書き込まない。本番DBを複製した `machcore_e2e_<env>` に対して、E2E 用に起動した API(3911)/Web(3910)で実行する。

```
cd ~/projects/machcore-internal && git pull && python3 scripts/run_e2e_14.py --env both
```
結果: 各リポジトリの `scripts/verify_reports/e2e_<env>_日時.txt / .json`

## 空のDBで流す(開発用)
`local/run_local.sh`(`local/prisma2sql.py` でスキーマ、`local/seed.py` で検証用データを作る)。

## テストデータ
- 担当者 `E2E001`(作業者)/ `E2E900`(管理者)/ `E2E100`(研修生)、パスワード `E2e@Test#2026` は複製DBにだけ `prepare.sql` で追加する
- 段取シートは画面表示(MANUAL)にしてプリンタへ出さない。ファイルの格納先は一時フォルダ
