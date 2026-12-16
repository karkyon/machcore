#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
run_e2e_14.py — 192.168.1.14 で、フィードバック課題の E2E(e2e/ の Playwright)を本番と同じ設定・同じデータで流す

  本番DB・本番の画面(pm2 の machcore-*)には一切書き込まない。
    1. GitHub の main を ~/machcore-e2e/src に取り、API / Web を E2E 用にビルド(Web→API 転送先 3911)
    2. 本番DBを同じ DB コンテナ内の machcore_e2e_<env> に複製(pg_dump → pg_restore)
       複製DBにだけ e2e/prepare.sql を適用(E2E 用担当者の追加・段取シートは画面表示(MANUAL)・ファイル格納先は一時フォルダ)
    3. 複製DBにつないだ API(3911)と Web(3910)を起動し、Playwright で e2e/tests を実行
    4. 課題番号(No.xx)ごとの判定を表示・保存し、API / Web を止めて複製DBを削除(--keep-db で残す)

実行例(どちらのリポジトリからでもよい):
  cd ~/projects/machcore-internal && git pull && python3 scripts/run_e2e_14.py --env both

オプション:
  --env internal|group|both   対象(既定 both)
  --keep-db                   複製DBを消さずに残す(調べるとき用)
  --grep 文字列                一部のテストだけ実行(例 --grep "No.106")
  --skip-build                前回ビルドした ~/machcore-e2e/src をそのまま使う

出力:
  画面と ~/machcore-deploy-logs/e2e14_日時.log
  各リポジトリの scripts/verify_reports/e2e_<env>_日時.json / .txt (課題番号ごとの PASS / FAIL)
"""
import os
import re
import sys
import json
import time
import shutil
import secrets
import argparse
import subprocess
import urllib.request
from pathlib import Path
from datetime import datetime, timezone, timedelta

HOME = Path.home()
TS = datetime.now(timezone(timedelta(hours=9))).strftime("%Y%m%d_%H%M%S")   # 日本時間(deploy_14.py と同じ)
WORK = HOME / "machcore-e2e"
SRC = WORK / "src"
LOG_DIR = HOME / "machcore-deploy-logs"
LOG_DIR.mkdir(parents=True, exist_ok=True)
LOG_PATH = LOG_DIR / f"e2e14_{TS}.log"
GIT_URL = "https://github.com/karkyon/machcore.git"
E2E_API_PORT = 3911
E2E_WEB_PORT = 3910

ENVS = {
    "internal": {"label": "自社(internal)", "repo": HOME / "projects" / "machcore-internal", "db_port": 5440},
    "group":    {"label": "グループ会社(group)", "repo": HOME / "projects" / "machcore-group", "db_port": 5441},
}
# 子プロセスへ渡さない(本番のDB・ポートを誤って使わないため)
POLLUTING_ENV = ("DATABASE_URL", "SHADOW_DATABASE_URL", "API_PORT", "PORT", "CORS_ORIGINS", "MACHCORE_PG_DSN")


def log(msg=""):
    print(msg, flush=True)
    with open(LOG_PATH, "a", encoding="utf-8") as f:
        f.write(msg + "\n")


class Abort(Exception):
    pass


def clean_env(extra=None):
    env = {k: v for k, v in os.environ.items() if k not in POLLUTING_ENV}
    if extra:
        env.update({k: str(v) for k, v in extra.items()})
    return env


def run(cmd, cwd=None, env=None, check=True, timeout=None, input_bytes=None, shell=False, tail=25):
    shown = cmd if isinstance(cmd, str) else " ".join(str(c) for c in cmd)
    log(f"$ {shown}" + (f"   (cwd={cwd})" if cwd else ""))
    t0 = time.time()
    p = subprocess.run(cmd, cwd=cwd, env=env or clean_env(), input=input_bytes, shell=shell,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
    out = p.stdout.decode("utf-8", "replace")
    shown_out = "\n".join(out.rstrip().splitlines()[-tail:] if tail else out.rstrip().splitlines())
    if shown_out:
        log("  " + shown_out.replace("\n", "\n  "))
    log(f"  → rc={p.returncode} ({int(time.time() - t0)}秒)")
    if check and p.returncode != 0:
        raise Abort(f"失敗: {shown}")
    return out


def read_env_file(path):
    vals = {}
    if not path.exists():
        return vals
    for line in path.read_text(encoding="utf-8").splitlines():
        m = re.match(r'^\s*([A-Z0-9_]+)\s*=\s*"?([^"\n]*)"?\s*$', line)
        if m:
            vals[m.group(1)] = m.group(2)
    return vals


def parse_dsn(url):
    m = re.match(r"postgres(?:ql)?://([^:]+):([^@]*)@([^:/]+):(\d+)/([^?]+)", url)
    if not m:
        raise Abort(f"DATABASE_URL を読めません: {url}")
    return dict(user=m.group(1), password=m.group(2), host=m.group(3), port=int(m.group(4)), db=m.group(5))


def find_container(port):
    out = subprocess.run(["docker", "ps", "--format", "{{.Names}}\t{{.Ports}}"], stdout=subprocess.PIPE, text=True).stdout
    for line in out.splitlines():
        name, _, ports = line.partition("\t")
        if f":{port}->" in ports:
            return name
    return None


def wait_http(url, timeout=120):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            with urllib.request.urlopen(url, timeout=5) as r:
                if r.status < 500:
                    return True
        except Exception:
            pass
        time.sleep(2)
    return False


def port_in_use(port):
    import socket
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


# ──────────────────────────────────────────────────────────────
# 1. E2E 用のソースとビルド
# ──────────────────────────────────────────────────────────────
def build_source(skip_build):
    WORK.mkdir(parents=True, exist_ok=True)
    if not (SRC / ".git").is_dir():
        run(["git", "clone", GIT_URL, str(SRC)])
    if not skip_build:
        run(["git", "fetch", "origin", "main"], cwd=SRC)
        run(["git", "reset", "--hard", "origin/main"], cwd=SRC)
    log(run(["git", "log", "--oneline", "-1"], cwd=SRC).strip())
    if skip_build and (SRC / "apps" / "web" / ".next").is_dir() and (SRC / "apps" / "api" / "dist").is_dir():
        return
    run(["pnpm", "install", "--frozen-lockfile"], cwd=SRC, timeout=1800)
    run(["git", "checkout", "--", "pnpm-workspace.yaml", "pnpm-lock.yaml"], cwd=SRC, check=False)
    api = SRC / "apps" / "api"
    run(["pnpm", "exec", "prisma", "generate"], cwd=api, env=clean_env({"DATABASE_URL": "postgresql://x:x@localhost:5432/x"}))
    run([str(api / "node_modules" / ".bin" / "nest"), "build"], cwd=api, timeout=900)
    # Web の API 転送先はビルド時に決まるため E2E 用ポートでビルドする(本番の .next には触らない)
    run(["pnpm", "--filter", "web", "build"], cwd=SRC, env=clean_env({"API_PORT": E2E_API_PORT, "NEXT_TELEMETRY_DISABLED": 1}), timeout=1800)
    run(["git", "checkout", "--", "pnpm-workspace.yaml", "pnpm-lock.yaml"], cwd=SRC, check=False)
    e2e = SRC / "e2e"
    run(["npm", "install", "--no-audit", "--no-fund"], cwd=e2e, timeout=900)


def find_chrome():
    for c in (os.environ.get("E2E_CHROME"), "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"):
        if c and Path(c).exists():
            return c
    # NC 段取シートで使っている puppeteer の Chromium
    try:
        out = subprocess.run(["node", "-e", "console.log(require('puppeteer').executablePath())"],
                             cwd=SRC / "apps" / "api", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout.strip()
        if out and Path(out).exists():
            return out
    except Exception:
        pass
    run(["npx", "playwright", "install", "chromium"], cwd=SRC / "e2e", timeout=1800)
    return ""


# ──────────────────────────────────────────────────────────────
# 2〜4. インスタンスごと
# ──────────────────────────────────────────────────────────────
def run_instance(env_name, cfg, args, chrome):
    log("\n" + "=" * 70 + f"\n[E2E] {cfg['label']}\n" + "=" * 70)
    prod_env = read_env_file(cfg["repo"] / "apps" / "api" / ".env")
    if "DATABASE_URL" not in prod_env:
        raise Abort(f"{cfg['repo']}/apps/api/.env に DATABASE_URL がありません")
    d = parse_dsn(prod_env["DATABASE_URL"])
    if d["port"] != cfg["db_port"]:
        raise Abort(f"DB ポートが想定と違います({d['port']} / 想定 {cfg['db_port']})")
    e2e_db = f"machcore_e2e_{env_name}"
    if e2e_db == d["db"]:
        raise Abort("複製先が本番DBと同じ名前です")
    cont = find_container(cfg["db_port"])
    if not cont:
        raise Abort(f"ポート {cfg['db_port']} の DB コンテナが見つかりません")
    for p in (E2E_API_PORT, E2E_WEB_PORT):
        if port_in_use(p):
            raise Abort(f"ポート {p} が使用中です(前回の E2E が残っている可能性: pkill -f machcore-e2e)")

    # 本番DB → 複製DB
    psql = ["docker", "exec", "-i", cont, "psql", "-U", d["user"], "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c"]
    run(psql + [f'DROP DATABASE IF EXISTS "{e2e_db}"'])
    run(psql + [f'CREATE DATABASE "{e2e_db}" OWNER "{d["user"]}"'])
    run(f'docker exec {cont} pg_dump -Fc -U {d["user"]} -d {d["db"]} | docker exec -i {cont} pg_restore -U {d["user"]} -d {e2e_db} --no-owner --no-privileges',
        shell=True, timeout=1800, check=False)
    cnt = run(["docker", "exec", cont, "psql", "-U", d["user"], "-d", e2e_db, "-tAc", "SELECT count(*) FROM mc_programs"], check=False).strip().splitlines()
    if not cnt or not cnt[0].strip().isdigit() or int(cnt[0]) == 0:
        raise Abort(f"複製DB {e2e_db} にデータが入っていません")
    storage = WORK / f"storage_{env_name}"
    shutil.rmtree(storage, ignore_errors=True)
    (storage / "MC" / "files").mkdir(parents=True)
    (storage / "NC" / "files").mkdir(parents=True)
    pw_hash = subprocess.run(["node", "-e", "require('bcrypt').hash('E2e@Test#2026',10).then(h=>console.log(h))"],
                             cwd=SRC / "apps" / "api", stdout=subprocess.PIPE, text=True, check=True).stdout.strip()
    prep = (SRC / "e2e" / "prepare.sql").read_bytes()
    run(["docker", "exec", "-i", cont, "psql", "-U", d["user"], "-d", e2e_db, "-v", "ON_ERROR_STOP=1", "-q",
         "-v", f"pw_hash={pw_hash}", "-v", f"storage={storage}"], input_bytes=prep)

    e2e_url = f'postgresql://{d["user"]}:{d["password"]}@{d["host"]}:{d["port"]}/{e2e_db}'
    api_env = clean_env({**{k: v for k, v in prod_env.items() if k not in POLLUTING_ENV},
                         "DATABASE_URL": e2e_url, "API_PORT": E2E_API_PORT,
                         "JWT_SECRET": secrets.token_hex(24), "NODE_ENV": "production", "TZ": "Asia/Tokyo",
                         "CORS_ORIGINS": f"http://localhost:{E2E_WEB_PORT}",
                         # ファイルの書き込み先は本番ではなく E2E 用の一時フォルダ
                         "UPLOAD_BASE_PATH": str(storage), "UPLOAD_AGENT_DIR": str(storage / "ua")})
    procs = []
    result = {"env": env_name, "ok": False}
    try:
        api_log = open(WORK / f"api_{env_name}.log", "w")
        web_log = open(WORK / f"web_{env_name}.log", "w")
        procs.append(subprocess.Popen(["node", "dist/src/main.js"], cwd=SRC / "apps" / "api", env=api_env,
                                      stdout=api_log, stderr=subprocess.STDOUT))
        procs.append(subprocess.Popen(["pnpm", "exec", "next", "start", "-p", str(E2E_WEB_PORT)], cwd=SRC / "apps" / "web",
                                      env=clean_env({"API_PORT": E2E_API_PORT}), stdout=web_log, stderr=subprocess.STDOUT))
        if not wait_http(f"http://localhost:{E2E_API_PORT}/api/machines"):
            raise Abort(f"E2E 用 API が起動しません({WORK}/api_{env_name}.log)")
        if not wait_http(f"http://localhost:{E2E_WEB_PORT}/mc"):
            raise Abort(f"E2E 用 Web が起動しません({WORK}/web_{env_name}.log)")

        out_dir = cfg["repo"] / "scripts" / "verify_reports"
        out_dir.mkdir(parents=True, exist_ok=True)
        res_json = WORK / f"result_{env_name}_{TS}.json"
        pw = ["npx", "playwright", "test"] + (["--grep", args.grep] if args.grep else [])
        run(pw, cwd=SRC / "e2e", check=False, timeout=3600, env=clean_env({
            "E2E_BASE_URL": f"http://localhost:{E2E_WEB_PORT}", "E2E_DB_URL": e2e_url, "E2E_INSTANCE": env_name,
            "E2E_CHROME": chrome, "E2E_RESULT_JSON": str(res_json), "E2E_ARTIFACTS": str(WORK / f"artifacts_{env_name}")}))
        summary_json = out_dir / f"e2e_{env_name}_{TS}.json"
        summary = run(["node", "summarize.mjs", str(res_json), str(summary_json)], cwd=SRC / "e2e", check=False, tail=None)   # 課題ごとの判定は全部表示
        (out_dir / f"e2e_{env_name}_{TS}.txt").write_text(summary, encoding="utf-8")
        result.update(ok="失敗 0" in summary, summary=summary, file=str(summary_json))
    finally:
        for p in procs:
            p.terminate()
        for p in procs:
            try:
                p.wait(timeout=20)
            except Exception:
                p.kill()
        subprocess.run(["pkill", "-f", f"next start -p {E2E_WEB_PORT}"], stderr=subprocess.DEVNULL)
        if not args.keep_db:
            run(psql + [f'DROP DATABASE IF EXISTS "{e2e_db}"'], check=False)
        else:
            log(f"[INFO] 複製DB {e2e_db} を残しました")
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--env", choices=["internal", "group", "both"], default="both")
    ap.add_argument("--keep-db", action="store_true")
    ap.add_argument("--grep", default=None)
    ap.add_argument("--skip-build", action="store_true")
    args = ap.parse_args()
    log(f"run_e2e_14.py  {TS}  env={args.env}  ログ: {LOG_PATH}")
    results = []
    try:
        build_source(args.skip_build)
        chrome = find_chrome()
        log(f"[INFO] ブラウザ: {chrome or 'Playwright 同梱の Chromium'}")
        for env_name in (["internal", "group"] if args.env == "both" else [args.env]):
            try:
                results.append(run_instance(env_name, ENVS[env_name], args, chrome))
            except Abort as e:
                log(f"[NG] {ENVS[env_name]['label']}: {e}")
                results.append({"env": env_name, "ok": False, "error": str(e)})
    except Abort as e:
        log(f"[NG] {e}")
        sys.exit(1)
    log("\n" + "=" * 70 + "\n結果一覧\n" + "=" * 70)
    for r in results:
        log(f"■ {ENVS[r['env']]['label']}: {'OK' if r.get('ok') else 'NG'}  {r.get('file') or r.get('error', '')}")
    log(f"\nログ: {LOG_PATH}")
    sys.exit(0 if results and all(r.get("ok") for r in results) else 1)


if __name__ == "__main__":
    main()
