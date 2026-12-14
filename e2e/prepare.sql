-- E2E 用に複製したDBにだけ適用する(本番DBには適用しない)。
--   ・E2E 用の担当者(E2E001=MC/NC 両方の作業者・承認資格あり、E2E900=管理者)を追加
--   ・段取シートは画面表示(MANUAL)にして、テストでプリンタへ出力しない
--   ・ファイルの格納先を E2E 用の一時フォルダ(:storage)にする
--   パスワード: E2e@Test#2026  (bcrypt は :pw_hash で渡す)
DELETE FROM users WHERE employee_code IN ('E2E001','E2E900');
INSERT INTO users(employee_code,name,password_hash,role,is_active,can_approve,system_type,updated_at)
VALUES ('E2E001','E2E 作業者',:'pw_hash','OPERATOR',true,true,'BOTH',now()),
       ('E2E900','E2E 管理者',:'pw_hash','ADMIN',true,true,'BOTH',now());
UPDATE company_settings SET print_mode='MANUAL', mc_printer=NULL, nc_printer=NULL, printer_name=NULL;
-- ファイルの書き込み(段取シートPDFの保存・アップロード)は本番の格納先ではなく E2E 用の一時フォルダへ
UPDATE company_settings SET upload_base_path=:'storage', mc_storage_path=:'storage' || '/MC/files', nc_storage_path=:'storage' || '/NC/files';
-- [No.100] 研修生(E2E100)。承認資格を付けても承認できないことを確かめるため can_approve=true
DELETE FROM users WHERE employee_code='E2E100';
INSERT INTO users(employee_code,name,password_hash,role,is_active,can_approve,system_type,updated_at)
VALUES ('E2E100','E2E 研修生',:'pw_hash','TRAINEE',true,true,'BOTH',now());
