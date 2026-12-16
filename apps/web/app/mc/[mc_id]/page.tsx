"use client";
import { machineLabel, MachineLabel } from "@/lib/machineLabel";
import { CompanyBrandTag } from "@/components/CompanyBrandTag";
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useParams, useRouter } from "next/navigation";
import { toJstDateString, toJstMonthDayTimeString, toJstDateTimeString } from "@/lib/dateUtils";
import { mcApi, mcFilesApi, McDetail, McTooling, McWorkOffset, McIndexProgram,
         McFile, McChangeHistory, McSetupSheetLog, McWorkRecord, McCommonSearchResult } from "@/lib/api";
import ProgramFileViewer from "@/components/shared/ProgramFileViewer";
import { StatusBadge } from "@/components/nc/StatusBadge";
import { useAuth } from "@/contexts/AuthContext";
import AuthModal from "@/components/auth/AuthModal";
import ApprovalModal from "@/components/shared/ApprovalModal";
import { isAgentOnline, agentPgToUsb, translateAgentError } from "@/lib/upload-agent";
import { useLanguage } from "@/lib/i18n/LanguageContext";
import LinkifiedText from "@/components/shared/LinkifiedText";
import McJawCard from "@/components/jaws/McJawCard";
import DrawingSidePanel from "@/components/shared/DrawingSidePanel";

const STATUS_LABEL: Record<string, string> = {
  NEW: "新規", PENDING_APPROVAL: "未承認", APPROVED: "承認済", CHANGING: "変更中",
};
const STATUS_LABEL_KEYS: Record<string, string> = {
  NEW: "mcDetailPage.statusNew2", PENDING_APPROVAL: "mcDetailPage.statusPendingApproval2", APPROVED: "mcDetailPage.statusApproved2", CHANGING: "mcDetailPage.statusChanging2",
};
const STATUS_COLOR: Record<string, string> = {
  NEW: "bg-blue-100 text-blue-700", PENDING_APPROVAL: "bg-amber-100 text-amber-700",
  APPROVED: "bg-emerald-100 text-emerald-700", CHANGING: "bg-red-100 text-red-700",
};

const MAIN_TAB_KEYS = [
  { key: "mc",      labelKey: "mcDetailPage.tabMcData",  labelFallback: "マシニングデータ" },
  { key: "tooling", labelKey: "mcDetailPage.tabTooling", labelFallback: "ツーリング" },
  { key: "offset",  labelKey: "mcDetailPage.tabOffset",  labelFallback: "ワークオフセット" },
  { key: "index",   labelKey: "mcDetailPage.tabIndex",   labelFallback: "インデックスプログラム" },
  { key: "history", labelKey: "mcDetailPage.tabHistory", labelFallback: "履歴" },
  { key: "files",   labelKey: "mcDetailPage.tabFiles",   labelFallback: "写真・図" },
];

// ★旧システム(Access/SQL Server)のD値はSQL Server側でfloat型のため、
//   到達時点で末尾ゼロ(19.950→19.95等)の桁数情報が失われている。
//   サーバー側での復元が不可能なため、表示側で小数点以下3桁固定に整形し
//   旧システムの見た目に近づける（数値以外の値はそのまま表示）。
function fmtDValue(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === "") return "—";
  const n = Number(raw);
  if (Number.isNaN(n)) return raw;
  return n.toFixed(3);
}

export default function McDetailPage() {
  const { t: tr } = useLanguage();
  const MAIN_TABS = MAIN_TAB_KEYS.map(x => ({ key: x.key, label: tr(x.labelKey, x.labelFallback) }));
  const { mc_id } = useParams<{ mc_id: string }>();
  const mcId  = parseInt(mc_id);
  const router = useRouter();

  const [detail,    setDetail]    = useState<McDetail | null>(null);
  const [approvalModalOpen, setApprovalModalOpen] = useState(false); // [v094]
  const [floatOpen,  setFloatOpen]  = useState(false);
  // [v070] 複数ファイル切替用(既存pgViewerOpenモーダルで使用)
  const [pgFileList, setPgFileList] = useState<any[]>([]);
  const [pgFileListLoading, setPgFileListLoading] = useState(false);
  const [pgUsbBusy, setPgUsbBusy] = useState(false); // [v075]

  // ヘッダー中央より右寄り・文字/ボタンと重ならない位置を初期値にする
  const [floatPos,   setFloatPos]   = useState({ x: 1180, y: 8 });
  // No.109: 工程切り替えの枠を広げたので、画面幅が狭いときは右端からはみ出さない位置へ寄せる
  //   (ヘッダー右側のボタン「ダッシュボードへ」「部品検索へ戻る」「PG→USB」約460px に重ならない位置)
  useEffect(() => {
    setFloatPos(p => ({ x: Math.max(0, Math.min(p.x, window.innerWidth - 340 - 460)), y: p.y }));
  }, []);
  const [dragging,   setDragging]   = useState(false);
  const dragStart    = useRef<{ mx: number; my: number; px: number; py: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mainTab,   setMainTab]   = useState("mc");
  const [histTab,   setHistTab]   = useState("change");

  // 遅延ロードデータ
  const [changes, setChanges] = useState<McChangeHistory[] | null>(null);
  const [works,   setWorks]   = useState<McWorkRecord[]   | null>(null);
  const [prints,  setPrints]  = useState<McSetupSheetLog[]| null>(null);
  const [histLoading, setHistLoading] = useState(false);
  const [previewFile, setPreviewFile] = useState<typeof d.files[0] | null>(null);
  const [drawingModal,   setDrawingModal]   = useState(false);
  const [drawingBlobUrl, setDrawingBlobUrl] = useState<string | null>(null);
  const [drawingLoading, setDrawingLoading] = useState(false);
  const [drawingZoom,    setDrawingZoom]    = useState<number | "fit">("fit");
  const [drawingPan,     setDrawingPan]     = useState({ x: 0, y: 0 });
  const drawingDrag = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(null);
  const [drawingAuthOpen, setDrawingAuthOpen] = useState(false);
  const [previewZoom, setPreviewZoom] = useState<"fit" | "real" | number>("fit");

  // 認証
  const { operator, isAuthenticated, logout, token, isSessionForMc } = useAuth();

  // 📋 Ridoc図面: 同一図面番号で複数登録されている図面（文書名一致）を切替表示
  const [drawingDocs,  setDrawingDocs]  = useState<{ index: number; name: string }[]>([]);
  const [drawingIndex, setDrawingIndex] = useState(0);
  const loadDrawingAt = async (idx: number, tk?: string) => {
    const authTk = tk ?? token ?? (typeof window !== "undefined" ? (localStorage.getItem("work_token") ?? "") : "");
    setDrawingIndex(idx);
    setDrawingLoading(true);
    setDrawingZoom("fit"); setDrawingPan({ x: 0, y: 0 });
    try {
      const res = await fetch(`/api/mc/${mcId}/drawing-image?imgType=ORG&index=${idx}`, {
        headers: authTk ? { Authorization: `Bearer ${authTk}` } : {},
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      setDrawingBlobUrl(prev => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(blob); });
    } catch { setDrawingBlobUrl(null); }
    finally { setDrawingLoading(false); }
  };
  const [authOpen, setAuthOpen]       = useState(false);
  const [authType, setAuthType]       = useState("edit");
  const [pendingUsb, setPendingUsb]   = useState(false);
  const [pgToUsbBusy, setPgToUsbBusy] = useState(false);

  // タイマー
  const [elapsed, setElapsed] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  const [spBadge, setSpBadge] = useState<{ matched: boolean; sheets: any[] } | null>(null);
  // PGビューア
  const [pgContent,    setPgContent]    = useState<string | null>(null);
  const [pgOrigName,   setPgOrigName]   = useState<string>("");
  const [pgFileCount,  setPgFileCount]  = useState(0);
  const [pgFilePath,   setPgFilePath]   = useState<string>("");
  const [pgViewerOpen, setPgViewerOpen] = useState(false);
  const [pgLoading,    setPgLoading]    = useState(false);
  // PGアップロード
  // 共通グループ 供用登録モーダル
  const [cpRegOpen,       setCpRegOpen]       = useState(false);
  const [cpSearchQ,       setCpSearchQ]       = useState("");
  const [cpSearchKey,     setCpSearchKey]     = useState("drawing_no");
  const [cpSearchResults, setCpSearchResults] = useState<any[]>([]);
  const [cpSearchLoading, setCpSearchLoading] = useState(false);
  const [cpSelected,      setCpSelected]      = useState<any | null>(null);
  const [cpNote,          setCpNote]          = useState("");
  const [cpSaving,        setCpSaving]        = useState(false);
  const [cpError,         setCpError]         = useState<string | null>(null);
  const [cpUnregSaving,   setCpUnregSaving]   = useState(false);
  const [cpSearchOpen,    setCpSearchOpen]    = useState(false);
  const showToast = useCallback((msg: string) => {
    setToast(msg); setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => {
    if (!mcId) return;
    mcApi.findOne(mcId).then(r => {
      const data = (r as any).data ?? r;
      console.log('[MC Float] commonGroup:', data.commonGroup?.length, data.commonGroup);
      setDetail(data);
    }).catch(e => { console.error('[MC Float] findOne error:', e); setLoadError(e.message); });
    // dummy to skip original r)).catch(e => setLoadError(e.message));
  }, [mcId]);

  useEffect(() => {
    if (!mcId) return;
    fetch(`/api/mc/${mcId}/special-sheet-check`)
      .then(r => r.ok ? r.json() : null)
      .then(data => { if (data) setSpBadge(data); })
      .catch(() => {});
  }, [mcId]);

  useEffect(() => {
    if (isAuthenticated) {
      timerRef.current = setInterval(() => setElapsed(s => s + 1), 1000);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
      setElapsed(0);
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [isAuthenticated]);

  // ── 別mc_id向けセッションが残っていれば強制ログアウト（edit/record/printと統一）──
  useLayoutEffect(() => {
    if (!mcId) return;
    if (isAuthenticated && !isSessionForMc(mcId)) {
      console.warn("[MC-DETAIL] 認証セッションが別のmc_id向けのため強制ログアウト", { mcId });
      logout();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcId, isAuthenticated]);

  // ── [FIX v060] stale closure対策: アンマウント時クリーンアップ内で常に
  //    最新のisAuthenticatedを参照できるようrefで追従させる。
  const isAuthenticatedRef = useRef(isAuthenticated);
  useEffect(() => { isAuthenticatedRef.current = isAuthenticated; }, [isAuthenticated]);

  // ── このページ自体がアンマウントされる(=他画面へ遷移する)際に、
  //    認証セッション（PG→USB等の参照モード認証）が残っていれば必ず終了させる。
  useLayoutEffect(() => {
    return () => {
      if (isAuthenticatedRef.current) {
        console.warn("[MC-DETAIL] ページ離脱を検知 — 認証セッションを終了します");
        logout();
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (mainTab !== "history") return;
    if (histTab === "change" && changes === null) {
      setHistLoading(true);
      mcApi.changeHistory(mcId).then(r => setChanges((r as any).data ?? [])).finally(() => setHistLoading(false));
    }
    if (histTab === "work" && works === null) {
      setHistLoading(true);
      mcApi.workRecords(mcId).then(r => setWorks((r as any).data ?? [])).finally(() => setHistLoading(false));
    }
    if (histTab === "print" && prints === null) {
      setHistLoading(true);
      mcApi.setupSheetLogs(mcId).then(r => setPrints((r as any).data ?? [])).finally(() => setHistLoading(false));
    }
  }, [mainTab, histTab, mcId]);

  // USB pending -> UA経由でPG→USB実行（ダイアログ表示なし、設定済みUSBドライブへ直接コピー）
  useEffect(() => {
    if (isAuthenticated && pendingUsb && token) {
      setPendingUsb(false);
      handleUsbCopy();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, pendingUsb, token]);

  const handleUsbCopy = async () => {
    if (!token) { showToast(tr("mcDetailPage.authRequired", "❌ 認証が必要です")); return; }
    setPgToUsbBusy(true);
    try {
      const online = await isAgentOnline();
      if (!online) {
        showToast(tr("mcDetailPage.agentNotRunning", "❌ UploadAgentが起動していません。タスクトレイを確認してください"));
        return;
      }

      const ticketRes = await fetch(`/api/mc/${mcId}/pg-to-usb-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!ticketRes.ok) {
        const errJson = await ticketRes.json().catch(() => ({}));
        showToast(tr("mcDetailPage.ticketIssueFailed","❌ {msg}").replace("{msg}", errJson.message ?? tr("mcDetailPage.ticketIssueFailedDefault","チケット発行に失敗しました")));
        return;
      }
      const { ticket } = await ticketRes.json();

      if (!window.confirm(tr("mcDetailPage.usbTransferConfirm", "プログラムファイル（MCID:{id}）をUSBへ転送します。\n続行しますか？").replace("{id}", String(d?.machiningId ?? mcId)))) {
        fetch(`/api/mc/files/pg-to-usb-complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket }),
        }).catch(() => {});
        return;
      }

      const apiBaseUrl = window.location.origin + '/api';
      const result = await agentPgToUsb(ticket, apiBaseUrl, "mc");

      fetch(`/api/mc/files/pg-to-usb-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      }).catch(() => {});

      if (result.success) {
        showToast(tr("mcDetailPage.usbTransferSuccess","✅ USBへ転送しました（{n}件）").replace("{n}", String(result.copiedFiles.length)));
      } else {
        const fallback1 = result.error ?? tr("mcDetailPage.unknownError","不明なエラー");
        const msg1 = translateAgentError(tr, result.errorCode, result.errorParams, fallback1) ?? fallback1;
        showToast(tr("mcDetailPage.usbTransferFailed","❌ 転送に失敗しました: {msg}").replace("{msg}", msg1));
      }
    } finally {
      setPgToUsbBusy(false);
      // ── 重要: PG→USB完了後はユーザセッション情報を必ず破棄する ──
      logout();
    }
  };

  const openAuth = (type: string) => { setAuthType(type); setAuthOpen(true); };

  // PGビューアを開く（MAINプログラムをテキスト表示）
  const openPgViewer = async () => {
    if (pgContent !== null) { setPgViewerOpen(true); return; }
    setPgLoading(true);
    try {
      const r = await mcApi.getPgFile(mcId);
      const data = (r as any).data ?? r;
      setPgContent(data.content ?? "");
      setPgOrigName(data.originalName ?? "");
      setPgFileCount(data.fileCount ?? 1);
      setPgFilePath(data.filePath ?? "");
      setPgViewerOpen(true);
    } catch {
      showToast(tr("mcDetailPage.pgFileNotFound", "PGファイルが見つかりません"));
    } finally {
      setPgLoading(false);
    }
  };

  // [v081] 新共通コンポーネント用state
  const [newPgViewerOpen, setNewPgViewerOpen] = useState(false);

  // [v070] pgViewerOpenが開いており複数ファイルある場合、一覧を取得する
  useEffect(() => {
    if (!pgViewerOpen || pgFileCount <= 1) { setPgFileList([]); return; }
    setPgFileListLoading(true);
    fetch(`/api/mc/${mcId}/pg-files-list`)
      .then(r => r.json())
      .then(d => { const list = (d as any).data ?? d ?? []; setPgFileList(Array.isArray(list) ? list : []); })
      .catch(() => setPgFileList([]))
      .finally(() => setPgFileListLoading(false));
  }, [pgViewerOpen, pgFileCount, mcId]);

  // [v070] ビューア内でファイルを切り替える(読取専用)
  const switchPgViewerFile = async (f: any) => {
    setPgLoading(true);
    try {
      const r = await fetch(`/api/mc/${mcId}/pg-files/${f.id}/content`);
      const d = await r.json();
      setPgContent((d as any).content ?? "");
      setPgOrigName((d as any).original_name ?? f.original_name ?? "");
    } catch { showToast(tr("mcDetailPage.loadFailed", "読み込みに失敗しました")); }
    finally { setPgLoading(false); }
  };

  // ★旧式ブラウザ直接アップロード(handlePgUpload)は削除済み。
  //   呼び出し元(UI)が存在しない死んだコードであり、UA(UploadAgent)を経由しない
  //   /api/mc/{mcId}/files/upload への直接fetchという旧仕様が誤って残存していたため撤去。
  //   PGファイルのアップロードは編集画面(edit/page.tsx)のhandlePgUploadFromUSB(UA経由)に統一済み。

  const fmtDate = (s: string | null | undefined) => {
    if (!s) return "—";
    const d = toJstDateString(s);
    return d ? d.replaceAll("-", "/") : s;
  };

  const fmtCycle = (sec: number | null) => {
    if (!sec) return "—";
    const h = Math.floor(sec/3600), m = Math.floor((sec%3600)/60), s = sec%60;
    return `${h}h${m}m${s}s`;
  };

  const fmtElapsed = (s: number) =>
    `${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`;

  const onMouseMove = (e: React.MouseEvent) => {
    if (!dragging || !dragStart.current) return;
    setFloatPos({
      x: Math.max(0, dragStart.current.px + e.clientX - dragStart.current.mx),
      y: Math.max(0, dragStart.current.py + e.clientY - dragStart.current.my),
    });
  };
  const onMouseUp = () => { setDragging(false); dragStart.current = null; };

  // 図面カード表示用: 文書名一致の登録図面一覧
  useEffect(() => {
    const no = detail?.part?.drawingNo;
    if (!no) { setDrawingDocs([]); return; }
    let alive = true;
    fetch(`/api/mc/${mcId}/drawing-images`)
      .then(r => r.ok ? r.json() : null)
      .then(j => { if (alive) setDrawingDocs(Array.isArray(j?.candidates) ? j.candidates.map((c: any) => ({ index: Number(c.index), name: String(c.name ?? "") })) : []); })
      .catch(() => { if (alive) setDrawingDocs([]); });
    return () => { alive = false; };
  }, [mcId, detail?.part?.drawingNo]);

  if (loadError) return (
    <div className="h-screen flex items-center justify-center text-red-500">
      <div className="text-center"><p className="text-2xl mb-2">⚠️</p><p>{loadError}</p>
        <button onClick={() => router.push("/mc")} className="px-3 py-1.5 rounded-lg bg-slate-600 hover:bg-slate-500 text-white text-xs font-bold transition-colors">{tr("mcDetailPage.backToDashboardArrow", "← ダッシュボード")}</button>
          <button onClick={() => router.push("/mc/search")} className="mt-4 text-teal-600 text-sm hover:underline">{tr("mcDetailPage.backToSearch", "← 検索に戻る")}</button>
      </div>
    </div>
  );

  if (!detail) return (
    <div className="h-screen flex items-center justify-center text-slate-400">
      <div className="text-center"><div className="animate-spin text-3xl mb-2">⚙️</div><p>{tr("mcDetailPage.loading", "読み込み中…")}</p></div>
    </div>
  );

  const d = detail;

  return (
    <div className="h-screen flex flex-col bg-slate-50" onMouseMove={onMouseMove} onMouseUp={onMouseUp}>
      {/* ヘッダー */}
      <header className="bg-slate-800 text-white px-5 py-2 flex items-center gap-3 shrink-0">
        <span className="font-mono text-teal-400 font-bold text-base">MachCore</span>
        <CompanyBrandTag />
        <span className="text-sm font-medium text-white">{tr("mcDetailPage.mcDetailTitle", "MC 詳細")}</span>
        <span className="ml-auto flex items-center gap-3">
          <button onClick={() => router.push("/mc")} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-600 hover:bg-slate-500 rounded-lg text-xs font-bold text-white transition-colors">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
            {tr("mcDetailPage.backToDashboard", "ダッシュボードへ")}
          </button>
          <button onClick={() => router.push("/mc/search")} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-600 hover:bg-teal-500 rounded-lg text-xs font-bold text-white transition-colors">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>
            {tr("mcDetailPage.backToPartSearch", "部品検索へ戻る")}
          </button>
          {!!d?.files?.some(f => f.file_type === "PROGRAM") && (
            <button
              onClick={() => {
                if (pgToUsbBusy) return;
                if (!isAuthenticated) { setPendingUsb(true); openAuth("usb_download"); }
                else { handleUsbCopy(); }
              }}
              disabled={pgToUsbBusy}
              className="text-[11px] bg-amber-500 hover:bg-amber-600 disabled:bg-slate-300 disabled:cursor-not-allowed text-white px-3 py-1 rounded font-bold">
              {pgToUsbBusy ? tr("mcDetailPage.transferring","⏳ 転送中...") : "PG→USB"}
            </button>
          )}
        </span>
      </header>
      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 flex flex-col">
        {/* ── フローティング工程切り替えパネル ── */}
        {d && (() => { console.log('[MC Float] render check - processes:', d.processes?.length); return null; })()}
        {d && d.processes && d.processes.length > 1 && (
          <div
            style={{ position: "fixed", left: floatPos.x, top: floatPos.y, zIndex: 100, userSelect: "none" }}
            data-testid="process-switch"
            className="shadow-2xl rounded-xl overflow-hidden border border-slate-700 w-80"
          >
            <div
              className="bg-slate-800 text-white px-3 py-1.5 flex items-center gap-2 cursor-move"
              onMouseDown={e => {
                setDragging(true);
                dragStart.current = { mx: e.clientX, my: e.clientY, px: floatPos.x, py: floatPos.y };
              }}
            >
              <span className="text-[10px] font-bold text-slate-300 flex-1">{tr("mcDetailPage.processSwitchLabel", "⚙ 工程切り替え")}</span>
              <button
                onMouseDown={e => e.stopPropagation()}
                onClick={() => setFloatOpen(v => !v)}
                className="text-[10px] bg-slate-700 hover:bg-slate-600 px-2 py-0.5 rounded font-bold text-slate-200"
              >
                {floatOpen ? tr("mcDetailPage.close","CLOSE") : tr("mcDetailPage.open","OPEN")}
              </button>
            </div>
            {floatOpen && (
              <div className="bg-white">
                {d.processes.map(g => (
                  <button
                    key={g.id}
                    onClick={() => router.push(`/mc/${g.id}`)}
                    className={`w-full text-left px-3 py-2 text-xs border-b border-slate-100 flex items-center gap-2 transition-colors ${
                      g.id === d.id
                        ? "bg-teal-50 border-l-2 border-l-teal-400"
                        : "hover:bg-slate-50"
                    }`}
                  >
                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${g.id === d.id ? "bg-teal-500 text-white" : "bg-slate-100 text-slate-600"}`}>
                      {g.legacyMcid ?? "—"}
                    </span>
                    <span className="font-mono text-slate-600 whitespace-nowrap flex-1">{machineLabel(g.machine)}</span>
                    <span className={`ml-auto text-[9px] font-bold px-1.5 py-0.5 rounded ${
                      g.status === "APPROVED" ? "bg-green-100 text-green-700" :
                      g.status === "CHANGING" ? "bg-orange-100 text-orange-700" :
                      "bg-slate-100 text-slate-500"
                    }`}>
                      {g.status === "APPROVED" ? tr("mcDetailPage.statusApproved","承認済") : g.status === "CHANGING" ? tr("mcDetailPage.statusChanging","変更中") : g.status === "PENDING_APPROVAL" ? tr("mcDetailPage.statusPendingShort","承認待") : tr("mcDetailPage.statusNew","新規")}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

      {/* 部品ヘッダー */}
      <div className="bg-white border-b border-slate-200 px-5 py-3 shrink-0">
        {/* 1行目: 図面番号 / 名称 / 納入先 + バッジ群 */}
        <div className="flex items-center gap-3 flex-wrap mb-1.5">
          <span className="font-mono text-teal-600 font-bold text-2xl leading-none">{d.part.drawingNo}</span>
          <span className="text-slate-300 text-xl font-light">/</span>
          <span className="font-bold text-slate-800 text-xl leading-none">{d.part.name}</span>
          {d.part.mainModel && <>
            <span className="text-slate-300 text-xl font-light">/</span>
            <span className="text-slate-500 text-lg font-medium leading-none">{d.part.mainModel}</span>
          </>}
          <div className="flex items-center gap-2 ml-2">
            {d.machine && (
              <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-teal-100 text-teal-700">
                {machineLabel(d.machine)}
              </span>
            )}
            <StatusBadge status={d.status} />
            <span className="text-[11px] bg-slate-100 text-slate-500 px-2 py-0.5 rounded font-mono">Ver. {d.version}</span>
            {spBadge?.matched && (
              <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-red-600 text-white animate-pulse cursor-pointer"
                title={spBadge.sheets.map(s => s.sheet_name).join(', ')}
                onClick={() => setSpBadge(prev => prev ? { ...prev, _open: true } as any : prev)}>
                ⚠️ SP
              </span>
            )}
            {/* [v097] 承認ボタンは「未承認(PENDING_APPROVAL)」の時のみ表示する。
                新規(入力中)・変更中・承認済の時は表示しない。 */}
            {d.status === "PENDING_APPROVAL" && (
              <button
                onClick={() => setApprovalModalOpen(true)}
                className="text-xs font-bold px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white transition-colors"
              >
                {tr("mcDetailPage.approve", "✓ 承認")}
              </button>
            )}
          </div>
        </div>
        {/* 2行目: ID情報 */}
        <div className="flex items-center gap-3 text-[13px] text-slate-500 font-mono font-medium">
          {d.mcProcessNo != null && <span className="font-bold text-teal-700 text-sm">{tr("mcDetailPage.processNoLabel","工程No: {n}").replace("{n}", String(d.mcProcessNo))}</span>}
          <span className="text-slate-400">|</span>
          <span>{tr("mcDetailPage.mcIdLabel", "MCID:")} <span className="text-slate-700">{d.legacyMcid ?? "—"}</span></span>
          <span className="text-slate-400">|</span>
          <span>{tr("mcDetailPage.machiningIdLabel2", "加工ID:")} <span className="text-slate-700">{d.machiningId}</span></span>
          {d.part.partId && <><span className="text-slate-400">|</span><span>{tr("mcDetailPage.partIdLabel", "部品ID:")} <span className="text-slate-700">{d.part.partId}</span></span></>}
        </div>
      </div>

      {/* タブナビ */}
      <nav className="bg-white border-b border-[#d0d8e4] px-4 flex gap-1.5 items-end shrink-0 pt-1.5">
        <button onClick={() => router.push(`/mc/${mcId}`)}
          className="px-4 py-1.5 text-[12px] font-bold flex items-center gap-1.5 rounded-t border border-b-0 border-[#1b2a41] bg-[#1b2a41] text-white">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>{tr("mcDetailPage.mcDetailTab", "MC詳細")}
        </button>
        <button onClick={() => router.push(`/mc/${mcId}/edit`)}
          className="px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t border border-b-0 border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8] hover:text-[#1b2a41]">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>{tr("mcDetailPage.editRegisterTab", "変更・登録")}
        </button>
        <button onClick={() => router.push(`/mc/${mcId}/print`)}
          className="px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t border border-b-0 border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8] hover:text-[#1b2a41]">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>{tr("mcDetailPage.setupSheetTab", "段取シート")}
        </button>
        <button onClick={() => router.push(`/mc/${mcId}/record`)}
          className="px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t border border-b-0 border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8] hover:text-[#1b2a41]">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>{tr("mcDetailPage.workRecordTab", "作業記録")}
        </button>
      </nav>

      {/* コンテンツタブ */}
      <div className="bg-[#f4f7fb] border-b border-[#d0d8e4] px-4 flex gap-1 items-end shrink-0 pt-1.5 overflow-x-auto">
        {MAIN_TABS.map(tab => (
          <button key={tab.key} onClick={() => setMainTab(tab.key)}
            className={`px-3 py-1.5 text-[11px] font-semibold whitespace-nowrap rounded-t border border-b-0 transition-colors ${
              mainTab === tab.key
                ? "border-[#1b2a41] bg-[#1b2a41] text-white"
                : "border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8] hover:text-[#1b2a41]"
            }`}>
            {tab.label}
          </button>
        ))}
      </div>

      {/* タブコンテンツ */}
      <div className="flex-1 overflow-y-auto p-5">

        {/* ─── マシニングデータ ─── */}
        {mainTab === "mc" && (
          <div className="max-w-3xl space-y-5">
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="bg-slate-50 px-4 py-2 border-b border-slate-200">
                <span className="text-xs font-bold text-slate-600">{tr("mcDetailPage.contentBasicInfoTitle", "基本情報")}</span>
              </div>
              <div className="divide-y divide-slate-100">
                {/* ── 行1: 工程No・バージョン・機械 ── */}
                <div className="grid grid-cols-3 divide-x divide-slate-100">
                  <div className="px-4 py-3 bg-slate-50">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.mcProcessNoLabel2", "MC工程No")}</div>
                    <div className="font-mono font-bold text-teal-700 text-xl leading-none">{d.mcProcessNo ?? "—"}</div>
                  </div>
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.versionLabel2", "バージョン")}</div>
                    <div className="font-mono font-bold text-slate-800 text-base">{d.version}</div>
                  </div>
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.machineLabel2", "機械")}</div>
                    <div className="font-medium text-slate-800">{machineLabel(d.machine)}</div>
                  </div>
                </div>
                {/* ── 行2: Oナンバ・サイクルタイム・加工個数 ── */}
                <div className="grid grid-cols-3 divide-x divide-slate-100">
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.mainONumberLabel", "主Oナンバ")}</div>
                    <div className="font-mono font-semibold text-slate-800">{d.oNumber ?? "—"}</div>
                  </div>
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.cycleTimePerPieceLabel", "サイクルタイム/1P")}</div>
                    <div className="font-mono font-semibold text-slate-800">{fmtCycle(d.cycleTimeSec)}</div>
                  </div>
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.machiningQtyPerCycleLabel", "加工個数/1サイクル")}</div>
                    <div className="font-semibold text-slate-800">{d.machiningQty ?? 1} {tr("mcDetailPage.unitPieceSuffix", "個")}</div>
                  </div>
                </div>
                {/* ── 行2.5: プログラムファイル / PG作成者 / SAVE DATE（3列統合。旧Accessﾏｼﾆﾝｸﾞ画面相当）── */}
                {(() => {
                  // [No.113] フォルダ単位では、フォルダ内のどのファイルが先頭に来るか決まっておらず、
                  //   サブプログラム(例 1602.SPF)が「プログラムファイル」として表示されていた。
                  //   フォルダ単位は ①主Oナンバと同じ名前のファイル ②メイン判定(pgRole=MAIN)のファイル の順で表示し、
                  //   どちらも無ければファイル名は出さずフォルダ名だけを表示する。単体ファイルは従来どおり。
                  const pgFiles = (d.files ?? []).filter(f => f.file_type === "PROGRAM");
                  const baseOf = (v?: string | null) => (v ?? "").split(/[\\/]/).pop()!.trim().toUpperCase();
                  const stemOf = (v?: string | null) => baseOf(v).replace(/\.[^.]+$/, "").replace(/^[O:]/, "");
                  const oNo = (d.oNumber ?? "").trim();
                  const pgFile = !d.pgIsFolder
                    ? pgFiles[0]
                    : (oNo
                        ? (pgFiles.find(f => baseOf(f.original_name) === baseOf(oNo))
                          ?? pgFiles.find(f => stemOf(f.original_name) === stemOf(oNo) && /\.MPF$/i.test(f.original_name)))
                        : undefined)
                      ?? pgFiles.find(f => (f as any).pgRole === "MAIN");
                  const folderOnly = !!d.pgIsFolder && !pgFile && pgFiles.length > 0;
                  return (
                    <div className="grid grid-cols-3 divide-x divide-slate-100 bg-amber-50/40">
                      <div className="px-4 py-3">
                        <div className="text-[10px] font-bold text-amber-600 uppercase tracking-wide mb-1">{tr("mcDetailPage.programFileLabel2", "プログラムファイル")}</div>
                        {folderOnly ? (
                          <>
                            <div className="font-mono font-semibold text-slate-800 text-sm flex items-center gap-1.5 flex-wrap">
                              <span data-testid="mc-program-file-name">{d.pgFolderName ?? ""}</span>
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-violet-100 text-violet-700 border border-violet-200">
                                {tr("mcDetailPage.folderUnitBadge", "📁 フォルダ単位")}{tr("mcDetailPage.folderFileCount", "（{n}ファイル）").replace("{n}", String(pgFiles.length))}
                              </span>
                            </div>
                            <button type="button" onClick={() => setNewPgViewerOpen(true)}
                              className="text-[10px] text-teal-600 hover:text-teal-800 font-mono mt-0.5 underline decoration-dotted text-left">
                              📁 {`MC/files/Programs/${d.machiningId}/${d.pgFolderName ?? ""}`}
                            </button>
                          </>
                        ) : pgFile ? (
                          <>
                            <div className="font-mono font-semibold text-slate-800 text-sm flex items-center gap-1.5 flex-wrap">
                              <span data-testid="mc-program-file-name">{pgFile.original_name}</span>
                              {d.pgIsFolder ? (
                                <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-violet-100 text-violet-700 border border-violet-200">
                                  {tr("mcDetailPage.folderUnitBadge", "📁 フォルダ単位")}{d.pgFolderName ? `: ${d.pgFolderName}` : ""}
                                </span>
                              ) : (
                                <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-sky-100 text-sky-700 border border-sky-200">
                                  {tr("mcDetailPage.singleFileBadge", "📄 単体ファイル")}
                                </span>
                              )}
                            </div>
                            <button type="button" onClick={() => setNewPgViewerOpen(true)}
                              className="text-[10px] text-teal-600 hover:text-teal-800 font-mono mt-0.5 underline decoration-dotted text-left">
                              📁 {pgFile.file_path?.replace(/^.*?MC\/files\//, "MC/files/") ?? `MC/files/Programs/${d.machiningId}/${pgFile.original_name}`}
                            </button>
                          </>
                        ) : (
                          <div className="text-slate-400 text-sm">{tr("mcDetailPage.notRegisteredShort", "未登録")}</div>
                        )}
                      </div>
                      <div className="px-4 py-3">
                        <div className="text-[10px] font-bold text-amber-600 uppercase tracking-wide mb-1">{tr("mcDetailPage.pgCreatorLabel2", "PG作成者")}</div>
                        <div className="text-slate-800 text-sm">{d.pgCreator?.name ?? "—"}</div>
                      </div>
                      <div className="px-4 py-3">
                        <div className="text-[10px] font-bold text-amber-600 uppercase tracking-wide mb-1">{tr("mcDetailPage.saveDateLabel", "SAVE DATE")}</div>
                        <div className="font-mono text-slate-800 text-sm">
                          {d.pgUpdatedAt ? toJstDateTimeString(d.pgUpdatedAt) : "—"}
                        </div>
                      </div>
                    </div>
                  );
                })()}
                {/* ── 行3: 共通部品コード + バッジ群 ── */}
                <div className="px-4 py-3 flex flex-wrap items-center gap-x-6 gap-y-2">
                  <div>
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.commonPartCodeLabel", "共通部品コード")}</div>
                    <div className="font-mono text-slate-700">{d.commonPartCode ?? "—"}</div>
                  </div>
                  <div className="flex flex-wrap gap-2 ml-auto">
                    <span className={`inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-full border ${(d.rc ?? 0) > 0 ? "bg-teal-50 text-teal-700 border-teal-200" : "bg-slate-50 text-slate-400 border-slate-200"}`}>
                      RC <span className="text-sm">{d.rc ?? 0}</span>
                    </span>
                    <span className={`inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-full border ${d.hasIndexProgram ? "bg-blue-50 text-blue-700 border-blue-200" : "bg-slate-50 text-slate-400 border-slate-200"}`}>
                      IP {d.hasIndexProgram ? tr("mcDetailPage.hasShort", "有") : tr("mcDetailPage.noneShort", "無")}
                    </span>
                    <span className={`inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-full border ${d.hasWorkOffset ? "bg-blue-50 text-blue-700 border-blue-200" : "bg-slate-50 text-slate-400 border-slate-200"}`}>
                      WD {d.hasWorkOffset ? tr("mcDetailPage.hasShort", "有") : tr("mcDetailPage.noneShort", "無")}
                    </span>
                    <span className={`inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-full border ${d.files.filter(f => f.file_type === "PHOTO").length > 0 ? "bg-amber-50 text-amber-700 border-amber-200" : "bg-slate-50 text-slate-400 border-slate-200"}`}>
                      {tr("mcDetailPage.photoCountBadge", "写真 {n}").replace("{n}", String(d.files.filter(f => f.file_type === "PHOTO").length))}
                    </span>
                    <span className={`inline-flex items-center gap-1 text-xs font-bold px-2.5 py-1 rounded-full border ${d.files.filter(f => f.file_type === "DRAWING").length > 0 ? "bg-purple-50 text-purple-700 border-purple-200" : "bg-slate-50 text-slate-400 border-slate-200"}`}>
                      {tr("mcDetailPage.drawingCountBadge", "図 {n}").replace("{n}", String(d.files.filter(f => f.file_type === "DRAWING").length))}
                    </span>
                  </div>
                </div>
                {/* ── 行4: 作成・承認情報 ── */}
                <div className="grid grid-cols-2 divide-x divide-slate-100">
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.creatorSheetLabel", "作成者（シート）")}</div>
                    <div className="text-slate-800">{d.creator?.name ?? "—"}</div>
                  </div>
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.createdDateSheetLabel", "作成日（シート）")}</div>
                    <div className="font-mono text-slate-800">{d.sheetCreatedAt ? fmtDate(d.sheetCreatedAt) : "—"}</div>
                  </div>
                </div>
                <div className="grid grid-cols-2 divide-x divide-slate-100">
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.operatorLabel2", "オペレーター")}</div>
                    <div className="text-slate-800">{d.registrar?.name ?? "—"}</div>
                  </div>
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.inputDateLabel2", "入力日")}</div>
                    <div className="font-mono text-slate-800">{fmtDate(d.registeredAt)}</div>
                  </div>
                </div>
                <div className="grid grid-cols-2 divide-x divide-slate-100">
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.approverLabel2", "承認者")}</div>
                    <div className={d.approver ? "text-emerald-700 font-bold" : "text-slate-400"}>{d.approver?.name ?? tr("mcDetailPage.notApprovedShort", "未承認")}</div>
                  </div>
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.approvedDateLabel2", "承認日")}</div>
                    <div className="font-mono text-slate-800">{d.approvedAt ? fmtDate(d.approvedAt) : "—"}</div>
                  </div>
                </div>
                {/* ── クランプ・備考 ── */}
                {/* PG作成者/Save Dateは基本情報先頭の「プログラムファイル」3列ブロックに統合済みのため、ここには表示しない */}
                {d.clampNote && (
                  <div className="px-4 py-3">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{tr("mcDetailPage.clampLabel2", "クランプ")}</div>
                    <div className="whitespace-pre-wrap text-slate-700 text-sm">{d.clampNote}</div>
                  </div>
                )}
                {d.note && (
                  <div className="px-4 py-3 bg-amber-50">
                    <div className="text-[10px] font-bold text-amber-600 uppercase tracking-wide mb-1">{tr("mcDetailPage.noteLabel2", "備考")}</div>
                    <div className="whitespace-pre-wrap text-slate-700 text-sm"><LinkifiedText text={d.note} /></div>
                  </div>
                )}
              </div>
            </div>

            {/* NT-ID / J-ID (NAMA-TUME 連携・追加機能) */}
            <McJawCard machiningId={d.machiningId} />

            {/* 共通加工グループ */}
            <div className="bg-white rounded-xl border border-pink-200 overflow-hidden">
              <div className="bg-pink-50 px-4 py-2 border-b border-pink-200 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-pink-700">{tr("mcDetailPage.commonGroupTitle", "共通加工グループ（加工ID: {id}）").replace("{id}", String(d.machiningId))}</span>
                  {d.commonPartCode && <span className="text-[10px] font-mono bg-pink-200 text-pink-800 px-1.5 py-0.5 rounded">{d.commonPartCode}</span>}
                  <span className="text-[10px] text-pink-500">{tr("mcDetailPage.itemsCountSuffix", "{n}件").replace("{n}", String(d.commonGroup.length))}</span>
                </div>

              </div>
              {d.commonGroup.length === 0 ? (
                <div className="px-4 py-3 text-xs text-slate-400">{tr("mcDetailPage.noCommonRegistration", "共通登録はありません")}</div>
              ) : (
                <div className="p-2">
                  {d.commonGroup.map(g => (
                    <div key={g.id}
                      className={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm ${
                        g.id === d.id ? "bg-teal-50 border border-teal-200" : "bg-white"}`}>
                      <span className="font-mono text-teal-600 font-bold text-xs">MCID:{g.legacyMcid ?? "—"}</span>
                      {g.part.partId && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-mono shrink-0">{tr("mcDetailPage.partIdPrefix8","部品ID:")}{g.part.partId}</span>}
                      <span className="font-mono text-slate-700 font-bold text-xs">{g.part.drawingNo}</span>
                      <span className="text-slate-600 text-xs">{g.part.name}</span>
                      <span className="text-[10px] text-slate-400 font-mono">{tr("mcDetailPage.machiningIdPrefix4","加工ID:")}{g.machiningId}</span>
                      <span className={`ml-auto text-[10px] px-1.5 py-0.5 rounded font-bold ${STATUS_COLOR[g.status] ?? ""}`}>
                        {tr(STATUS_LABEL_KEYS[g.status] ?? "", g.status)}
                      </span>
                      {g.id === d.id && <span className="text-[10px] text-teal-600 font-bold">{tr("mcDetailPage.currentArrow", "← 現在")}</span>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ─── ツーリング ─── */}
        {mainTab === "tooling" && (
          <div className="max-w-5xl mx-auto">
            <div className="bg-white rounded-xl border border-slate-200">
              <div className="bg-slate-50 px-4 py-2 border-b border-slate-200 flex items-center justify-between rounded-t-xl">
                <span className="text-xs font-bold text-slate-600">{tr("mcDetailPage.toolingListTitle2", "ツーリングリスト ({n}レコード)").replace("{n}", String(d.tooling.length))}</span>
                <button onClick={() => router.push(`/mc/${mcId}/edit`)}
                  className="text-xs text-teal-600 hover:text-teal-700 font-bold">{tr("mcDetailPage.editButtonShort", "✏️ 編集")}</button>
              </div>
              {d.tooling.length === 0 ? (
                <div className="p-8 text-center text-slate-400 text-sm">{tr("mcDetailPage.noToolingData", "ツーリングデータがありません")}</div>
              ) : (
                <div className="overflow-y-auto max-h-[60vh] rounded-b-xl">
                  <table className="text-xs w-full border-collapse">
                    <thead className="bg-teal-50 text-teal-700 sticky top-0 z-10">
                      <tr>
                        <th className="px-3 py-2 text-left font-bold border-b border-teal-100 w-20 whitespace-nowrap">N</th>
                        <th className="px-3 py-2 text-left font-bold border-b border-teal-100 w-36 whitespace-nowrap">{tr("mcDetailPage.colToolShort", "工具")}</th>
                        <th className="px-3 py-2 text-center font-bold border-b border-teal-100 w-12 whitespace-nowrap">T</th>
                        <th className="px-3 py-2 text-center font-bold border-b border-teal-100 w-12 whitespace-nowrap">H</th>
                        <th className="px-3 py-2 text-center font-bold border-b border-teal-100 w-12 whitespace-nowrap">D</th>
                        <th className="px-3 py-2 text-center font-bold border-b border-teal-100 w-14 whitespace-nowrap">{tr("mcDetailPage.colDValueShort", "D値")}</th>
                        <th className="px-3 py-2 text-center font-bold border-b border-teal-100 w-14 whitespace-nowrap">SUB</th>
                        <th className="px-3 py-2 text-left font-bold border-b border-teal-100 whitespace-nowrap">{tr("mcDetailPage.colCommentShort", "コメント")}</th>
                        <th className="px-3 py-2 text-right font-bold border-b border-teal-100 w-12 whitespace-nowrap">{tr("mcDetailPage.colOrderShort", "順番")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.tooling.map((t, i) => (
                        <tr key={t.id} className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}>
                          <td className="px-3 py-2 font-mono font-bold text-teal-700 whitespace-nowrap">{t.toolNo ?? "—"}</td>
                          <td className="px-3 py-2">{t.toolName ?? "—"}</td>
                          <td className="px-3 py-2 font-mono text-center whitespace-nowrap">{t.tNo ?? "—"}</td>
                          <td className="px-3 py-2 font-mono text-center whitespace-nowrap">{t.lengthOffsetNo ?? "—"}</td>
                          <td className="px-3 py-2 font-mono text-center whitespace-nowrap">{t.diaOffsetNo ?? "—"}</td>
                          <td className="px-3 py-2 font-mono text-center whitespace-nowrap">{fmtDValue(t.dValueContent)}</td>
                          <td className="px-3 py-2 font-mono text-center whitespace-nowrap">{t.subPgNo ?? "—"}</td>
                          <td className="px-3 py-2 text-slate-500 text-[11px]">{t.note ?? "—"}</td>
                          <td className="px-3 py-2 font-mono text-right text-slate-400 whitespace-nowrap">{t.sortOrder}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ─── ワークオフセット ─── */}
        {mainTab === "offset" && (
          <div className="max-w-3xl mx-auto">
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="bg-slate-50 px-4 py-2 border-b border-slate-200 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">{tr("mcDetailPage.offsetListTitle2", "ワークオフセット ({n}レコード)").replace("{n}", String(d.workOffsets.length))}</span>
                <button onClick={() => router.push(`/mc/${mcId}/edit`)} className="text-xs text-teal-600 font-bold">{tr("mcDetailPage.editButtonShort", "✏️ 編集")}</button>
              </div>
              {d.workOffsets.length === 0 ? (
                <div className="p-8 text-center text-slate-400 text-sm">{tr("mcDetailPage.noOffsetData", "ワークオフセットデータがありません")}</div>
              ) : (
                <div className="overflow-y-auto max-h-[55vh]">
                <table className="w-full text-xs">
                  <thead className="bg-teal-50 text-teal-700 sticky top-0 z-10">
                    <tr>
                      <th className="px-3 py-2 text-center font-bold border-b border-teal-100 whitespace-nowrap">G</th>
                      <th className="px-3 py-2 text-center font-bold border-b border-teal-100 whitespace-nowrap">X</th>
                      <th className="px-3 py-2 text-center font-bold border-b border-teal-100 whitespace-nowrap">Y</th>
                      <th className="px-3 py-2 text-center font-bold border-b border-teal-100 whitespace-nowrap">Z</th>
                      <th className="px-3 py-2 text-center font-bold border-b border-teal-100 whitespace-nowrap">A / C</th>
                      <th className="px-3 py-2 text-center font-bold border-b border-teal-100 whitespace-nowrap">R / B</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.workOffsets.map((o, i) => (
                      <tr key={o.id} className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}>
                        <td className="px-3 py-2 text-center font-mono font-bold text-teal-600">{o.gCode}</td>
                        {[o.xOffset, o.yOffset, o.zOffset, o.aOffset, o.rOffset].map((v, j) => (
                          <td key={j} className="px-3 py-2 text-center font-mono">{v ? Number(v).toFixed(4) : "—"}</td>
                        ))}
                        </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ─── インデックスプログラム ─── */}
        {mainTab === "index" && (
          <div className="max-w-3xl mx-auto">
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="bg-slate-50 px-4 py-2 border-b border-slate-200 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">{tr("mcDetailPage.indexListTitle2", "インデックスプログラム ({n}レコード)").replace("{n}", String(d.indexPrograms.length))}</span>
                <button onClick={() => router.push(`/mc/${mcId}/edit`)} className="text-xs text-teal-600 font-bold">{tr("mcDetailPage.editButtonShort", "✏️ 編集")}</button>
              </div>
              {d.indexPrograms.length === 0 ? (
                <div className="p-8 text-center text-slate-400 text-sm">{tr("mcDetailPage.noIndexData", "インデックスプログラムがありません")}</div>
              ) : (
                <div className="overflow-y-auto max-h-[55vh]">
                <table className="w-full text-xs">
                  <thead className="bg-teal-50 text-teal-700 sticky top-0 z-10">
                    <tr>
                      <th className="px-3 py-2 text-left font-bold border-b border-teal-100 whitespace-nowrap">STEP/N</th>
                      <th className="px-3 py-2 text-left font-bold border-b border-teal-100 whitespace-nowrap">{tr("mcDetailPage.colAxis1Short", "第1軸")}</th>
                      <th className="px-3 py-2 text-left font-bold border-b border-teal-100 whitespace-nowrap">{tr("mcDetailPage.colAxis2Short", "第2軸")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.indexPrograms.map((p, i) => (
                      <tr key={p.id} className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}>
                        {/* [No.48] 旧システムと同じ STEP/N・第1軸・第2軸 の3列(第0軸はSTEP/Nの重複のため削除) */}
                        <td className="px-3 py-2 font-mono font-bold text-teal-700">{p.axis0 ?? "—"}</td>
                        <td className="px-3 py-2 font-mono">{p.axis1 ?? "—"}</td>
                        <td className="px-3 py-2 font-mono">{p.axis2 ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ─── 共通グループタブは廃止 マシニングデータタブ内に統合済み ─── */}
        {false && (
          <div className="max-w-4xl space-y-4">
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              <div className="bg-teal-700 px-4 py-3 flex items-center justify-between rounded-t-xl">
                <div className="flex items-center gap-3">
                  <span className="text-white font-bold text-sm">共通グループ</span>
                  <span className="text-teal-200 text-xs font-mono">加工ID:{d.machiningId}</span>
                  {d.commonPartCode && (
                    <span className="text-teal-100 text-[11px] font-mono bg-teal-800 px-2 py-0.5 rounded">
                      {d.commonPartCode}
                    </span>
                  )}
                  <span className="text-teal-300 text-xs">{d.commonGroup.length}件</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      if (!isAuthenticated) { openAuth("edit"); return; }
                      setCpSearchQ(""); setCpSearchResults([]); setCpSelected(null);
                      setCpNote(""); setCpError(null); setCpRegOpen(true);
                    }}
                    className="px-3 py-1.5 bg-white text-teal-700 text-xs font-bold rounded-lg hover:bg-teal-50">
                    ＋ 新規に共通登録
                  </button>
                  <button onClick={() => router.push("/mc/common-parts")}
                    className="px-3 py-1.5 bg-teal-600 text-white text-xs font-bold rounded-lg hover:bg-teal-500 border border-teal-500">
                    🔍 共通部品検索
                  </button>
                </div>
              </div>
              {d.commonGroup.length === 0 ? (
                <div className="p-8 text-center text-slate-400 text-sm">共通登録はありません</div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {d.commonGroup.map((g: any) => (
                    <div key={g.id}
                      className={`flex items-center gap-3 px-4 py-3 text-xs hover:bg-teal-50 transition-colors
                        ${g.id === d.id ? "bg-teal-50 border-l-4 border-teal-500" : ""}`}>
                      <span className="font-mono text-teal-600 font-bold whitespace-nowrap">MCID:{g.legacyMcid ?? "—"}</span>
                      {g.part?.partId && (
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-mono shrink-0">
                          部品ID:{g.part.partId}
                        </span>
                      )}
                      <span className="font-mono text-slate-700 font-bold whitespace-nowrap">{g.part?.drawingNo}</span>
                      <span className="text-slate-600 truncate max-w-[180px]">{g.part?.name}</span>
                      {g.part?.clientName && (
                        <span className="text-slate-400 text-[10px] shrink-0">[{g.part.clientName}]</span>
                      )}
                      <span className="text-[10px] text-slate-400 font-mono whitespace-nowrap shrink-0">加工ID:{g.machiningId}</span>
                      <span className="font-mono text-slate-500 shrink-0">{g.version ?? (g.machining?.version)}</span>
                      <span className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded font-bold ${STATUS_COLOR[g.status] ?? ""}`}>
                        {STATUS_LABEL[g.status] ?? g.status}
                      </span>
                      {g.id === d.id && <span className="text-[10px] text-teal-600 font-bold shrink-0">← 現在</span>}
                      <div className="ml-auto flex items-center gap-2 shrink-0">
                        {g.id !== d.id && (
                          <button onClick={() => router.push(`/mc/${g.id}`)}
                            className="px-2 py-1 bg-teal-600 text-white text-[10px] font-bold rounded hover:bg-teal-700">
                            詳細
                          </button>
                        )}
                        {g.id !== d.id && d.commonGroup.length > 1 && isAuthenticated && (
                          <button
                            disabled={cpUnregSaving}
                            onClick={async () => {
                              if (!token) return;
                              if (!confirm(`MCID:${g.legacyMcid ?? "—"} (${g.part?.drawingNo}) の共通登録を解除しますか？`)) return;
                              setCpUnregSaving(true);
                              try {
                                await mcApi.unregisterCommonPart(g.id, token);
                                showToast("✅ 共通登録を解除しました");
                                const nr = await mcApi.findOne(mcId);
                                setDetail((nr as any).data ?? nr);
                              } catch (e: any) {
                                alert(e?.response?.data?.message ?? e?.message ?? "解除失敗");
                              } finally { setCpUnregSaving(false); }
                            }}
                            className="px-2 py-1 bg-red-100 text-red-600 text-[10px] font-bold rounded hover:bg-red-200 border border-red-200 disabled:opacity-50">
                            解除
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* 供用登録モーダル — 旧システム準拠: 現在の部品に対して「使いたい加工」を検索・選択 */}
        {cpRegOpen && (
          <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl flex flex-col max-h-[90vh]">
              {/* ヘッダー */}
              <div className="bg-teal-700 px-5 py-3 rounded-t-2xl shrink-0">
                <h2 className="text-white font-bold text-sm">📋 共通登録（供用）</h2>
                <p className="text-teal-200 text-xs mt-0.5">
                  この部品（{d.part?.drawingNo} / {d.part?.name}）に対して、
                  使いたい既存の加工データを検索して選択してください
                </p>
              </div>
              {/* 供用先確認 */}
              <div className="bg-teal-50 border-b border-teal-100 px-5 py-2 shrink-0">
                <div className="flex items-center gap-4 text-xs">
                  <span className="text-slate-500">登録先部品:</span>
                  <span className="font-mono font-bold text-violet-700">部品ID:{d.part?.partId}</span>
                  <span className="font-mono font-bold text-teal-700">{d.part?.drawingNo}</span>
                  <span className="text-slate-700">{d.part?.name}</span>
                </div>
              </div>
              {/* 加工検索 */}
              <div className="px-5 py-3 border-b border-slate-100 shrink-0">
                <p className="text-xs font-bold text-slate-500 mb-2">STEP 1: 使いたい加工データを検索</p>
                <div className="flex gap-2">
                  <select value={cpSearchKey} onChange={e => setCpSearchKey(e.target.value)}
                    className="border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-bold focus:outline-none focus:ring-2 focus:ring-teal-400">
                    <option value="drawing_no">図面番号</option>
                    <option value="part_name">名称</option>
                    <option value="mcid">MCID</option>
                    <option value="machining_id">加工ID</option>
                    <option value="part_id">部品ID</option>
                  </select>
                  <input value={cpSearchQ} onChange={e => setCpSearchQ(e.target.value)}
                    onKeyDown={async e => {
                      if (e.key !== "Enter") return;
                      setCpSearchLoading(true); setCpSelected(null); setCpError(null);
                      try {
                        const res = await mcApi.search(cpSearchKey, cpSearchQ.trim());
                        setCpSearchResults((res as any).data?.rows ?? []);
                      } catch { setCpSearchResults([]); }
                      finally { setCpSearchLoading(false); }
                    }}
                    className="flex-1 border border-slate-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400"
                    placeholder="Enterで検索" />
                  <button
                    onClick={async () => {
                      setCpSearchLoading(true); setCpSelected(null); setCpError(null);
                      try {
                        const res = await mcApi.search(cpSearchKey, cpSearchQ.trim());
                        setCpSearchResults((res as any).data?.rows ?? []);
                      } catch { setCpSearchResults([]); }
                      finally { setCpSearchLoading(false); }
                    }}
                    disabled={cpSearchLoading}
                    className="px-3 py-1.5 bg-teal-600 text-white text-xs font-bold rounded-lg hover:bg-teal-700 disabled:opacity-50">
                    {cpSearchLoading ? "..." : "検索"}
                  </button>
                </div>
              </div>
              {/* 検索結果一覧 */}
              <div className="flex-1 overflow-y-auto min-h-0">
                {cpSearchResults.length === 0 && !cpSearchLoading && (
                  <div className="text-center text-slate-400 text-xs py-8">
                    検索条件を入力してEnterキーまたは検索ボタンを押してください
                  </div>
                )}
                {cpSearchResults.map((row: any) => {
                  const isSelected = cpSelected?.machining_id === row.machining_id;
                  const isSelf = row.machining_id === d.machiningId;
                  const isDup = d.commonGroup?.some((g: any) => g.machiningId === row.machining_id && g.part?.partId === d.part?.partId);
                  return (
                    <div key={row.mc_id}
                      onClick={() => { if (!isSelf && !isDup) setCpSelected(row); }}
                      className={`flex items-center gap-3 px-4 py-2.5 text-xs border-b border-slate-100 transition-colors
                        ${isSelf || isDup ? "opacity-40 cursor-not-allowed bg-slate-50" :
                          isSelected ? "bg-teal-50 border-l-4 border-teal-500 cursor-pointer" :
                          "hover:bg-teal-50 cursor-pointer"}`}>
                      <div className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${isSelected ? "border-teal-500 bg-teal-500" : "border-slate-300"}`}>
                        {isSelected && <div className="w-2 h-2 rounded-full bg-white" />}
                      </div>
                      <span className="font-mono font-bold text-teal-700 whitespace-nowrap">加工ID:{row.machining_id}</span>
                      <span className="font-mono text-blue-600 whitespace-nowrap">MCID:{row.legacy_mcid ?? "—"}</span>
                      <span className="font-mono font-bold text-slate-700 whitespace-nowrap">{row.drawing_no}</span>
                      <span className="text-slate-600 truncate max-w-[160px]">{row.part_name}</span>
                      <span className="text-slate-400 shrink-0"><MachineLabel code={row.machine_code} /></span>
                      <span className="font-mono text-slate-500 shrink-0">{row.version}</span>
                      {isSelf && <span className="ml-auto text-[10px] text-slate-400 shrink-0">（現在の加工）</span>}
                      {isDup && <span className="ml-auto text-[10px] text-amber-600 shrink-0">（登録済み）</span>}
                    </div>
                  );
                })}
              </div>
              {/* 選択確認 + 登録 */}
              {cpSelected && (
                <div className="border-t border-teal-200 bg-teal-50 px-5 py-3 shrink-0">
                  <p className="text-xs font-bold text-teal-700 mb-1">STEP 2: 選択した加工を確認して登録</p>
                  <div className="flex items-center gap-3 text-xs mb-2">
                    <span className="text-slate-500">使用する加工:</span>
                    <span className="font-mono font-bold text-teal-700">加工ID:{cpSelected.machining_id}</span>
                    <span className="font-mono font-bold">{cpSelected.drawing_no}</span>
                    <span className="text-slate-600">{cpSelected.part_name}</span>
                    <span className="font-mono text-slate-500">{cpSelected.version}</span>
                  </div>
                  <div className="flex gap-2 items-center">
                    <input value={cpNote} onChange={e => setCpNote(e.target.value)}
                      className="flex-1 border border-teal-300 rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-teal-400"
                      placeholder="備考（任意）" />
                    <button
                      disabled={cpSaving}
                      onClick={async () => {
                        if (!token || !cpSelected) return;
                        setCpSaving(true); setCpError(null);
                        try {
                          await mcApi.registerCommonPart({
                            source_machining_id: cpSelected.machining_id,
                            target_part_id: d.partId,
                            note: cpNote || undefined,
                          }, token);
                          setCpRegOpen(false);
                          showToast("✅ 共通登録しました");
                          const nr = await mcApi.findOne(mcId);
                          setDetail((nr as any).data ?? nr);
                        } catch (e: any) {
                          setCpError(e?.response?.data?.message ?? e?.message ?? "登録失敗");
                        } finally { setCpSaving(false); }
                      }}
                      className="px-4 py-1.5 bg-violet-600 text-white text-xs font-bold rounded-lg hover:bg-violet-700 disabled:opacity-50 whitespace-nowrap">
                      {cpSaving ? "登録中..." : "✅ 共通登録する"}
                    </button>
                  </div>
                  {cpError && <div className="mt-1 text-red-600 text-xs">{cpError}</div>}
                </div>
              )}
              {/* フッター */}
              <div className="px-5 py-2.5 border-t border-slate-200 flex justify-end shrink-0">
                <button onClick={() => { setCpRegOpen(false); setCpSearchResults([]); setCpSelected(null); setCpSearchQ(""); }}
                  className="px-4 py-2 bg-slate-200 text-slate-700 text-sm font-bold rounded-xl hover:bg-slate-300">
                  閉じる
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 🔍 共通部品検索モーダル */}
        {cpSearchOpen && (
          <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl flex flex-col max-h-[85vh]">
              <div className="bg-slate-800 px-5 py-3 rounded-t-2xl shrink-0 flex items-center justify-between">
                <div>
                  <h2 className="text-white font-bold text-sm">🔍 共通部品検索</h2>
                  <p className="text-slate-400 text-xs mt-0.5">加工データを検索して共通グループを確認できます</p>
                </div>
                <button onClick={() => setCpSearchOpen(false)} className="text-slate-400 hover:text-white text-lg font-bold">✕</button>
              </div>
              <div className="px-5 py-3 border-b border-slate-100 shrink-0">
                <div className="flex gap-2">
                  <select value={cpSearchKey} onChange={e => setCpSearchKey(e.target.value)}
                    className="border border-slate-300 rounded-lg px-2 py-1.5 text-xs font-bold focus:outline-none focus:ring-2 focus:ring-teal-400">
                    <option value="drawing_no">図面番号</option>
                    <option value="part_name">名称</option>
                    <option value="mcid">MCID</option>
                    <option value="machining_id">加工ID</option>
                    <option value="part_id">部品ID</option>
                  </select>
                  <input value={cpSearchQ} onChange={e => setCpSearchQ(e.target.value)}
                    onKeyDown={async e => {
                      if (e.key !== "Enter") return;
                      setCpSearchLoading(true);
                      try {
                        const res = await mcApi.search(cpSearchKey, cpSearchQ.trim());
                        setCpSearchResults((res as any).data?.rows ?? []);
                      } catch { setCpSearchResults([]); }
                      finally { setCpSearchLoading(false); }
                    }}
                    className="flex-1 border border-slate-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400"
                    placeholder="Enterで検索" autoFocus />
                  <button
                    onClick={async () => {
                      setCpSearchLoading(true);
                      try {
                        const res = await mcApi.search(cpSearchKey, cpSearchQ.trim());
                        setCpSearchResults((res as any).data?.rows ?? []);
                      } catch { setCpSearchResults([]); }
                      finally { setCpSearchLoading(false); }
                    }}
                    disabled={cpSearchLoading}
                    className="px-3 py-1.5 bg-teal-600 text-white text-xs font-bold rounded-lg hover:bg-teal-700 disabled:opacity-50">
                    {cpSearchLoading ? "..." : "検索"}
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto min-h-0">
                {cpSearchResults.length === 0 && !cpSearchLoading && (
                  <div className="text-center text-slate-400 text-xs py-8">条件を入力して検索してください</div>
                )}
                {cpSearchResults.map((row: any) => (
                  <div key={row.mc_id}
                    onClick={() => { setCpSearchOpen(false); router.push(`/mc/${row.mc_id}`); }}
                    className="flex items-center gap-3 px-4 py-2.5 text-xs border-b border-slate-100 hover:bg-teal-50 cursor-pointer transition-colors">
                    <span className="font-mono font-bold text-teal-700 whitespace-nowrap">加工ID:{row.machining_id}</span>
                    <span className="font-mono text-blue-600 whitespace-nowrap">MCID:{row.legacy_mcid ?? "—"}</span>
                    <span className="font-mono font-bold text-slate-700 whitespace-nowrap">{row.drawing_no}</span>
                    <span className="text-slate-600 truncate max-w-[180px]">{row.part_name}</span>
                    <span className="text-slate-400 shrink-0"><MachineLabel code={row.machine_code} /></span>
                    <span className="font-mono text-slate-500 shrink-0">{row.version}</span>
                    <span className="ml-auto text-teal-600 text-[10px] font-bold shrink-0">詳細を開く →</span>
                  </div>
                ))}
              </div>
              <div className="px-5 py-2.5 border-t border-slate-200 flex justify-end shrink-0">
                <button onClick={() => setCpSearchOpen(false)}
                  className="px-4 py-2 bg-slate-200 text-slate-700 text-sm font-bold rounded-xl hover:bg-slate-300">
                  閉じる
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ─── 履歴 ─── */}
        {mainTab === "history" && (
          <div className="max-w-3xl mx-auto">
            <div className="flex gap-2 mb-4">
              {[["change", tr("mcDetailPage.tabChangeHistory", "変更履歴")],["work", tr("mcDetailPage.tabWorkRecord", "作業記録")],["print", tr("mcDetailPage.tabPrintHistory", "印刷履歴")]].map(([k, l]) => (
                <button key={k} onClick={() => setHistTab(k)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                    histTab === k ? "bg-teal-600 text-white border-teal-600" : "border-slate-300 text-slate-500 hover:border-teal-400"}`}>
                  {l}
                </button>
              ))}
            </div>
            {histLoading && <div className="text-center py-8 text-slate-400">{tr("mcDetailPage.loadingEllipsis", "読み込み中…")}</div>}
            {!histLoading && histTab === "change" && (
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                {!changes || changes.length === 0 ? (
                  <div className="p-8 text-center text-slate-400 text-sm">{tr("mcDetailPage.noChangeHistory", "変更履歴がありません")}</div>
                ) : changes.map((c: any, i) => (
                  <div key={c.id} className={`px-4 py-3 border-b border-slate-100 text-sm ${i % 2 === 0 ? "bg-white" : "bg-slate-50"}`}>
                    <div className="flex items-center gap-3 flex-wrap">
                      <span className="text-slate-400 text-xs font-mono">{fmtDate(c.changed_at)}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        c.change_type === "APPROVAL" ? "bg-green-100 text-green-700" :
                        c.change_type === "NEW_REGISTRATION" ? "bg-blue-100 text-blue-700" :
                        "bg-amber-100 text-amber-700"}`}>
                        {c.change_type === "APPROVAL" ? tr("mcDetailPage.changeTypeApproval", "承認") : c.change_type === "NEW_REGISTRATION" ? tr("mcDetailPage.changeTypeNewReg", "新規登録") : tr("mcDetailPage.changeTypeChange", "変更")}
                      </span>
                      <span className="text-slate-600 font-bold">{c.operator_name ?? "—"}</span>
                      <span className="text-slate-700 flex-1">{c.change_detail ?? "—"}</span>
                      {c.ver_after && <span className="ml-auto font-mono text-[10px] text-slate-400 shrink-0">Ver.{c.ver_after}</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {!histLoading && histTab === "work" && (
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                {!works || works.length === 0 ? (
                  <div className="p-8 text-center text-slate-400 text-sm">{tr("mcDetailPage.noWorkRecord", "作業記録がありません")}</div>
                ) : works.map((r: McWorkRecord, i) => {
                  const fmtSec = (s: number | null) => {
                    if (s == null) return null;
                    const t = Math.round(s);
                    return `${Math.floor(t/3600)}h${Math.floor((t%3600)/60)}m${t%60}s`;
                  };
                  const fmtMin = (m: number | null) => (m == null ? null : fmtSec(m * 60));
                  const fmtDT = (s: string | null) => s
                    ? toJstMonthDayTimeString(s)
                    : null;
                  const setupNames = ((r as any).setup_operator_names as string[] | undefined) ?? [];
                  const prodNames  = ((r as any).production_operator_names as string[] | undefined) ?? [];
                  // 総時間: 保存値(旧データの総時間を含む)を優先。無ければ段取+加工
                  const totalMin   = r.total_time_min ?? ((r.setup_time_min ?? 0) + (r.machining_time_min ?? 0));
                  // 加工時間/1P・総時間/1P はDBに保存していないため表示なし（旧DBテキスト型のため）
                  return (
                  <div key={r.id} className={`px-3 py-2 border-b border-slate-100 text-xs ${i % 2 === 0 ? "bg-white" : "bg-slate-50"}`}>
                    {/* ヘッダ行: 日付・機械・W数 */}
                    <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                      <span className="font-mono text-slate-400 shrink-0 text-[11px]">{fmtDate(r.work_date)}</span>
                      {r.machine_code && <span className="px-1.5 py-0.5 bg-teal-50 border border-teal-200 rounded text-teal-700 font-mono font-bold text-[10px]"><MachineLabel code={r.machine_code} /></span>}
                      {r.quantity != null && <span className="ml-auto font-bold text-slate-700 shrink-0">W: <span className="text-teal-700">{r.quantity}</span></span>}
                      {r.setup_work_count != null && <span className="text-slate-400 text-[10px] shrink-0">{tr("mcDetailPage.setupWorkCountLabel", "段取W: {n}").replace("{n}", String(r.setup_work_count))}</span>}
                    </div>
                    {/* 段取セクション */}
                    <div className="bg-blue-50 rounded px-2 py-1 mb-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-blue-700 text-[11px] shrink-0">{tr("mcDetailPage.setupLabel", "段取")}</span>
                        {setupNames.length > 0
                          ? setupNames.map((n,j) => <span key={j} className="font-bold text-blue-800 text-[11px]">{n}</span>)
                          : <span className="text-slate-400 text-[10px]">—</span>}
                        {fmtMin(r.setup_time_min) && <span className="ml-auto font-mono font-bold text-blue-700">{fmtMin(r.setup_time_min)}</span>}
                        {r.interrupt_setup_min != null && r.interrupt_setup_min > 0 && (
                          <span className="text-orange-500 text-[10px]">{tr("mcDetailPage.interruptLabel", "中断 {n}分").replace("{n}", String(r.interrupt_setup_min))}</span>
                        )}
                      </div>
                      {(r.started_at || r.checked_at) && (
                        <div className="flex items-center gap-3 text-[10px] text-blue-500 mt-0.5 flex-wrap">
                          {r.started_at && <span>{tr("mcDetailPage.startedLabel", "開始:")} <span className="font-mono">{fmtDT(r.started_at)}</span></span>}
                          {r.checked_at && <span>{tr("mcDetailPage.checkedLabel", "ﾁｪｯｸ:")} <span className="font-mono">{fmtDT(r.checked_at)}</span></span>}
                        </div>
                      )}
                    </div>
                    {/* 量産セクション */}
                    <div className="bg-green-50 rounded px-2 py-1 mb-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-green-700 text-[11px] shrink-0">{tr("mcDetailPage.productionLabel", "量産")}</span>
                        {prodNames.length > 0
                          ? prodNames.map((n,j) => <span key={j} className="font-bold text-green-800 text-[11px]">{n}</span>)
                          : <span className="text-slate-400 text-[10px]">—</span>}
                        {fmtMin(r.machining_time_min) && <span className="ml-auto font-mono font-bold text-green-700">{fmtMin(r.machining_time_min)}</span>}
                        {r.interrupt_work_min != null && r.interrupt_work_min > 0 && (
                          <span className="text-orange-500 text-[10px]">{tr("mcDetailPage.interruptLabel", "中断 {n}分").replace("{n}", String(r.interrupt_work_min))}</span>
                        )}
                      </div>
                      {(r.checked_at || r.finished_at) && (
                        <div className="flex items-center gap-3 text-[10px] text-green-600 mt-0.5 flex-wrap">
                          {r.checked_at  && <span>{tr("mcDetailPage.startedLabel", "開始:")} <span className="font-mono">{fmtDT(r.checked_at)}</span></span>}
                          {r.finished_at && <span>{tr("mcDetailPage.finishedLabel", "終了:")} <span className="font-mono">{fmtDT(r.finished_at)}</span></span>}
                        </div>
                      )}
                    </div>
                    {/* 集計行: 総時間・C/T */}
                    <div className="flex items-center gap-3 text-[10px] text-slate-500 px-1 flex-wrap">
                      {totalMin > 0 && <span>{tr("mcDetailPage.totalTimeLabel", "総時間:")} <span className="font-mono font-bold text-slate-700">{fmtMin(totalMin)}</span></span>}
                      {r.cycle_time_sec != null && <span>C/T: <span className="font-mono font-bold">{fmtSec(r.cycle_time_sec)}</span></span>}
                    </div>
                    {/* Prg行 */}
                    {(r.prg_man || r.prg_time_min || r.prg_plas) && (
                      <div className="flex items-center gap-2 text-[10px] text-slate-400 px-1 mt-0.5 flex-wrap">
                        <span className="text-slate-500 font-bold">Prg</span>
                        {r.prg_man && <span className="font-bold text-slate-600">{r.prg_man}</span>}
                        {r.prg_time_min != null && r.prg_time_min > 0 && <span className="font-mono">{fmtMin(r.prg_time_min)}</span>}
                        {r.prg_plas && <span className={`px-1 rounded font-bold ${r.prg_plas==='+' ? 'bg-teal-100 text-teal-700' : 'bg-red-100 text-red-600'}`}>{r.prg_plas}</span>}
                      </div>
                    )}
                    {r.note && <div className="text-[10px] text-slate-400 italic px-1 mt-0.5">{r.note}</div>}
                  </div>
                  );
                })}
              </div>
            )}
            {!histLoading && histTab === "print" && (
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                {!prints || prints.length === 0 ? (
                  <div className="p-8 text-center text-slate-400 text-sm">{tr("mcDetailPage.noPrintHistory", "印刷履歴がありません")}</div>
                ) : prints.map((p: McSetupSheetLog, i) => (
                  <div key={p.id} className={`px-4 py-3 border-b border-slate-100 text-xs ${i % 2 === 0 ? "bg-white" : "bg-slate-50"}`}>
                    <div className="flex items-center gap-3">
                      {p.sheet_type === 'NEW' ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-100 text-teal-700 border border-teal-200">{tr("mcDetailPage.newSetupBadge", "新規段取")}</span>
                      ) : p.sheet_type === 'REPEAT' ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-700 border border-blue-200">{tr("mcDetailPage.repeatBadge", "リピート")}</span>
                      ) : null}
                      {p.is_reference && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-700 border border-amber-200">{tr("mcDetailPage.referenceBadge", "参考")}</span>
                      )}
                      {p.print_method === "MANUAL" && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-700 border border-indigo-200">{tr("manualPrint.historyBadge", "手動印刷")}</span>
                      )}
                      <span className="text-slate-400">{toJstDateTimeString(p.printed_at)}</span>
                      <span className="text-slate-600">{p.operator_name ?? "—"}</span>
                      {(p as any).machine_code && <span className="px-1.5 py-0.5 bg-slate-100 rounded text-slate-500 font-mono text-[10px]"><MachineLabel code={(p as any).machine_code} /></span>}
                      {p.purpose === 'reference' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-gray-100 text-gray-600">{tr("mcDetailPage.referenceDocBadge", "参考資料")}</span>
                      )}
                      {p.purpose === 'continuous' && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-700">{tr("mcDetailPage.continuousUseBadge", "連続使用")}</span>
                      )}
                      {p.quantity != null && (
                        <span className="text-slate-500">{tr("mcDetailPage.quantityWLabel", "W数:")} <span className="font-bold text-slate-700">{p.quantity}</span></span>
                      )}
                      {p.version && <span className="font-mono text-slate-400">Ver.{p.version}</span>}
                      {p.is_lost ? (
                        // [v089] 詳細コメント(lost_detail)がtitle属性(ホバー時のみ)にしか
                        //   表示されておらず、入力しても画面上は見えなかった不具合を修正。
                        //   常時見えるテキストとして表示する(理由バッジ＋詳細コメント)。
                        <span className="ml-auto flex items-center gap-1.5 flex-wrap justify-end">
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-700 text-white border border-slate-800">
                            {tr("mcDetailPage.lostLabel", "作業記録なしで回収:")} {p.lost_reason ?? tr("mcDetailPage.lostReasonUnrecorded", "理由未記載")}
                          </span>
                          {p.lost_detail && (
                            <span className="text-[10px] text-slate-500 max-w-[280px] truncate" title={p.lost_detail}>
                              {p.lost_detail}
                            </span>
                          )}
                        </span>
                      ) : !p.work_collected && (
                        <span className="ml-auto px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-100 text-red-600 border border-red-200">{tr("mcDetailPage.notCollectedBadge", "未回収")}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ─── 写真・図 ─── */}
        {mainTab === "files" && (
          <div className="max-w-3xl mx-auto space-y-6">
            {d.files.filter(f => f.file_type === "PHOTO" || f.file_type === "DRAWING").length === 0 ? (
              <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
                <div className="text-4xl mb-3">📁</div>
                <p className="text-slate-400 text-sm">{tr("mcDetailPage.noFiles", "ファイルがありません")}</p>
                <button onClick={() => router.push(`/mc/${mcId}/edit`)}
                  className="mt-4 text-teal-600 text-sm hover:underline">{tr("mcDetailPage.uploadInEditScreen", "編集画面でアップロード →")}</button>
              </div>
            ) : (
              <div>
                {/* 📷 写真セクション */}
                {d.files.filter(f => f.file_type === "PHOTO").length > 0 && (
                  <div className="mb-6">
                    <div className="flex items-center gap-2 mb-3">
                      <span className="text-xs font-bold text-white bg-teal-600 px-2.5 py-0.5 rounded-full">{tr("mcDetailPage.photoBadge", "📷 写真")}</span>
                      <span className="text-xs text-slate-400">{tr("mcDetailPage.sheetsCountSuffix", "{n}枚").replace("{n}", String(d.files.filter(f => f.file_type === "PHOTO").length))}</span>
                    </div>
                    <div className="grid grid-cols-3 gap-4">
                      {d.files.filter(f => f.file_type === "PHOTO").map(f => (
                        <div key={f.id} className="bg-white rounded-xl border-2 border-teal-300 overflow-hidden cursor-pointer hover:shadow-md transition-shadow"
                          onClick={() => setPreviewFile(f)}>
                          <div className="aspect-square bg-teal-50 flex items-center justify-center overflow-hidden">
                            <img src={`/api/mc/${mcId}/files/${f.id}/thumb?v=${encodeURIComponent(String(f.uploaded_at || ''))}`} alt={f.original_name}
                              className="w-full h-full object-contain" loading="lazy"
                              onError={e => { (e.target as HTMLImageElement).style.display = "none"; }} />
                          </div>
                          <div className="px-2 py-1.5 bg-teal-50 border-t border-teal-200">
                            <p className="text-[11px] text-teal-800 font-bold truncate">{f.stored_name ?? f.original_name}</p>
                            <p className="text-[10px] text-slate-400">{f.uploaded_by}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {/* 📐 図セクション */}
                {d.files.filter(f => f.file_type === "DRAWING").length > 0 && (
                  <div>
                    <div className="flex items-center gap-2 mb-3">
                      <span className="text-xs font-bold text-white bg-purple-600 px-2.5 py-0.5 rounded-full">{tr("mcDetailPage.drawingBadge2", "📐 図")}</span>
                      <span className="text-xs text-slate-400">{tr("mcDetailPage.sheetsCountSuffix", "{n}枚").replace("{n}", String(d.files.filter(f => f.file_type === "DRAWING").length))}</span>
                    </div>
                    <div className="grid grid-cols-3 gap-4">
                      {d.files.filter(f => f.file_type === "DRAWING").map(f => (
                        <div key={f.id} className="bg-white rounded-xl border-2 border-purple-300 overflow-hidden cursor-pointer hover:shadow-md transition-shadow"
                          onClick={() => setPreviewFile(f)}>
                          <div className="aspect-square bg-purple-50 flex items-center justify-center overflow-hidden">
                            <img src={`/api/mc/${mcId}/files/${f.id}/thumb?v=${encodeURIComponent(String(f.uploaded_at || ''))}`} alt={f.original_name}
                              className="w-full h-full object-contain" loading="lazy"
                              onError={e => { (e.target as HTMLImageElement).style.display = "none"; }} />
                          </div>
                          <div className="px-2 py-1.5 bg-purple-50 border-t border-purple-200">
                            <p className="text-[11px] text-purple-800 font-bold truncate">{f.stored_name ?? f.original_name}</p>
                            <p className="text-[10px] text-slate-400">{f.uploaded_by}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

      </div>
        </div>
        {/* No.36: Ridoc図面を右半分に常時表示 */}
        <DrawingSidePanel apiBase={`/api/mc/${mcId}`} drawingNo={d.part.drawingNo} docs={drawingDocs}
          onOpen={async (idx) => { setDrawingModal(true); await loadDrawingAt(idx); }} />
      </div>

      {/* [v081] 新共通コンポーネント(MC参照モード) */}
      {newPgViewerOpen && (
        <ProgramFileViewer
          system="mc"
          programId={mcId}
          mode="view"
          token={token}
          onClose={() => setNewPgViewerOpen(false)}
          onAuthRequired={() => openAuth("edit")}
        />
      )}

      {/* PGビューアモーダル(旧・未使用) */}
      {pgViewerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="bg-slate-900 rounded-xl shadow-2xl w-[90vw] max-w-5xl max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700 bg-slate-800 shrink-0 rounded-t-xl">
              <div className="flex items-center gap-3">
                <span className="text-slate-400 text-lg">📄</span>
                <span className="font-bold text-slate-100">{tr("mcDetailPage.pgViewerTitle", "PGビューア（参照専用）")}</span>
                {pgOrigName && (
                  <span className="text-xs text-slate-300 font-mono bg-slate-700 px-2.5 py-1 rounded-lg border border-slate-600">
                    {pgOrigName}
                  </span>
                )}
                {pgFileCount > 1 && (
                  <span className="text-xs text-amber-300 bg-amber-900/40 px-2 py-0.5 rounded border border-amber-700">
                    {tr("mcDetailPage.totalFilesLabel", "計{n}ファイル").replace("{n}", String(pgFileCount))}
                  </span>
                )}
                <span className="text-xs text-slate-500">{tr("mcDetailPage.lineCharCountLabel", "{lines}行 / {chars}文字").replace("{lines}", String((pgContent ?? "").split('\n').length)).replace("{chars}", String((pgContent ?? "").length))}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={async () => {
                    if (!isAuthenticated) { openAuth("edit"); return; }
                    setPgUsbBusy(true);
                    try {
                      const online = await isAgentOnline();
                      if (!online) {
                        window.alert(tr("mcDetailPage.agentNotRunningAlert","UploadAgentが起動していません。タスクトレイを確認し、UploadAgentを起動してください。"));
                        return;
                      }
                      const res = await fetch(`/api/mc/${mcId}/pg-to-usb-ticket`, {
                        method: "POST",
                        headers: { Authorization: `Bearer ${token}` },
                      });
                      if (!res.ok) throw new Error(tr("mcDetailPage.ticketIssueFailedHttp","チケット発行失敗: HTTP {status}").replace("{status}", String(res.status)));
                      const { ticket } = await res.json();
                      const apiBaseUrl = window.location.origin + "/api";
                      const result = await agentPgToUsb(ticket, apiBaseUrl, "mc");
                      if (!result.success) {
                        const fallback2 = result.error ?? tr("mcDetailPage.usbExportFailedLabel","USBへの書き出しに失敗しました").replace("❌ ", "");
                        showToast(`❌ ${translateAgentError(tr, result.errorCode, result.errorParams, fallback2) ?? fallback2}`);
                        return;
                      }
                      showToast(tr("mcDetailPage.usbExportSuccessLabel","✅ USBへ書き出しました（{n}件）").replace("{n}", String(result.copiedFiles.length)));
                    } catch (e: any) {
                      showToast(`❌ ${e?.message ?? tr("mcDetailPage.usbExportFailedLabel","USBへの書き出しに失敗しました").replace("❌ ", "")}`);
                    } finally { setPgUsbBusy(false); }
                  }}
                  disabled={pgUsbBusy}
                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg transition-colors disabled:opacity-50"
                >
                  {pgUsbBusy ? tr("mcDetailPage.exportingLabel","⏳ 書き出し中...") : `${tr("mcDetailPage.exportToUsbLabel","💾 USBへ書き出し(UA経由)")}${pgFileCount > 1 ? tr("mcDetailPage.allFilesParen","（全ファイル）") : ""}`}
                </button>
                <button
                  onClick={() => setPgViewerOpen(false)}
                  className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-slate-200 text-xs font-bold rounded-lg transition-colors"
                >
                  {tr("mcDetailPage.closeLabel2", "閉じる")}
                </button>
              </div>
            </div>
            <div className="flex flex-1 min-h-0">
              {pgFileList.length > 1 && (
                <div className="w-60 shrink-0 border-r border-slate-700 bg-slate-800 overflow-y-auto py-1">
                  {pgFileListLoading ? (
                    <div className="p-3 text-[11px] text-slate-400">{tr("mcDetailPage.loadingShort2", "読込中...")}</div>
                  ) : (() => {
                    const groups: Record<string, any[]> = {};
                    pgFileList.forEach((f: any) => {
                      const parts = String(f.file_path ?? "").split("/").filter(Boolean);
                      const dir = parts.length > 2 ? parts[parts.length - 2] : "";
                      const key = dir || tr("mcDetailPage.rootFolderLabel","（ルート）");
                      (groups[key] = groups[key] ?? []).push(f);
                    });
                    return Object.entries(groups).map(([dir, fs]) => (
                      <div key={dir} className="mb-1">
                        <div className="px-3 py-1 text-[10px] font-bold text-slate-400 uppercase tracking-wide">📁 {dir}</div>
                        {fs.map((f: any) => (
                          <button key={f.id} onClick={() => switchPgViewerFile(f)}
                            className={"w-full text-left pl-6 pr-3 py-1.5 text-[11px] font-mono truncate " +
                              (f.original_name === pgOrigName ? "bg-teal-700 text-white font-bold" : "text-slate-300 hover:bg-slate-700")}>
                            📄 {f.original_name}
                          </button>
                        ))}
                      </div>
                    ));
                  })()}
                </div>
              )}
              <div className="flex-1 overflow-auto p-4 bg-slate-900 rounded-b-xl">
                <pre className="font-mono text-xs text-green-300 whitespace-pre leading-relaxed select-all">
                  {pgContent ?? ""}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 認証モーダル */}
      {authOpen && (
        <AuthModal isOpen={true} ncProgramId={mcId} mcProgramId={mcId} sessionType={authType}
          onSuccess={() => setAuthOpen(false)}
          onCancel={() => setAuthOpen(false)} />
      )}

      {/* [v094] 承認モーダル */}
      <ApprovalModal
        isOpen={approvalModalOpen}
        system="MC"
        programId={mcId}
        onSuccess={() => {
          setApprovalModalOpen(false);
          mcApi.findOne(mcId).then(r => setDetail((r as any).data ?? r));
        }}
        onCancel={() => setApprovalModalOpen(false)}
      />

      {/* 📋 Ridoc図面 認証モーダル */}
      {drawingAuthOpen && (
        <AuthModal isOpen={true} mcProgramId={mcId} sessionType="edit"
          onSuccess={async () => {
            setDrawingAuthOpen(false);
            setDrawingModal(true);
            await loadDrawingAt(drawingIndex, localStorage.getItem("work_token") ?? "");
          }}
          onCancel={() => setDrawingAuthOpen(false)} />
      )}

      {/* 📋 Ridoc図面モーダル */}
      {drawingModal && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-0"
          onClick={() => { setDrawingModal(false); setDrawingZoom("fit"); setDrawingPan({x:0,y:0}); }}>
          <div className="bg-white flex flex-col w-screen h-screen" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-slate-50 shrink-0 gap-2">
              <p className="text-sm font-bold text-slate-700">{tr("mcDetailPage.drawingModalTitle", "📋 図面 — {no}").replace("{no}", d.part.drawingNo)}</p>
              {drawingDocs.length > 1 && (
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                  <button onClick={() => loadDrawingAt(drawingIndex - 1)} disabled={drawingLoading || drawingIndex <= 0}
                    className="px-2 py-1 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50 disabled:opacity-30">◀</button>
                  <span className="text-xs font-mono text-slate-600 whitespace-nowrap">{drawingIndex + 1} / {drawingDocs.length}</span>
                  <button onClick={() => loadDrawingAt(drawingIndex + 1)} disabled={drawingLoading || drawingIndex >= drawingDocs.length - 1}
                    className="px-2 py-1 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50 disabled:opacity-30">▶</button>
                  <span className="text-xs text-slate-500 truncate">{drawingDocs.find(x => x.index === drawingIndex)?.name ?? ""}</span>
                </div>
              )}
              <div className="flex items-center gap-1.5 shrink-0">
                {/* ズームコントロール */}
                <button onClick={() => { setDrawingZoom("fit"); setDrawingPan({x:0,y:0}); }}
                  className={`px-2.5 py-1 text-xs font-bold rounded border transition-colors ${drawingZoom === "fit" ? "bg-teal-600 text-white border-teal-600" : "bg-white text-slate-600 border-slate-300 hover:bg-slate-50"}`}>
                  FIT
                </button>
                <button onClick={() => { setDrawingZoom(100); setDrawingPan({x:0,y:0}); }}
                  className={`px-2.5 py-1 text-xs font-bold rounded border transition-colors ${drawingZoom === 100 ? "bg-teal-600 text-white border-teal-600" : "bg-white text-slate-600 border-slate-300 hover:bg-slate-50"}`}>
                  100%
                </button>
                <button onClick={() => setDrawingZoom(z => { const cur = typeof z === "number" ? z : 100; return Math.max(10, cur - 20); })}
                  className="px-2 py-1 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50">－</button>
                <span className="text-xs text-slate-500 w-12 text-center font-mono">
                  {drawingZoom === "fit" ? "FIT" : `${drawingZoom}%`}
                </span>
                <button onClick={() => setDrawingZoom(z => { const cur = typeof z === "number" ? z : 100; return Math.min(800, cur + 20); })}
                  className="px-2 py-1 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50">＋</button>
                <div className="w-px h-5 bg-slate-200 mx-1" />
                <style>{"@media print{body{display:none !important}}"}</style>
                <button onClick={() => { setDrawingModal(false); setDrawingZoom("fit"); setDrawingPan({x:0,y:0}); }}
                  className="ml-1 text-slate-400 hover:text-slate-700 text-lg px-1.5">✕</button>
              </div>
            </div>
            <div
              className="flex-1 relative overflow-hidden bg-slate-900 flex items-center justify-center"
              style={{ cursor: drawingZoom !== "fit" ? (drawingDrag.current ? "grabbing" : "grab") : "default" }}
              onWheel={e => {
                if (!drawingBlobUrl) return;
                e.preventDefault();
                const delta = e.deltaY > 0 ? -20 : 20;
                setDrawingZoom(z => {
                  const cur = typeof z === "number" ? z : 100;
                  const next = Math.max(10, Math.min(800, cur + delta));
                  return next;
                });
              }}
              onMouseDown={e => {
                if (drawingZoom === "fit") return;
                drawingDrag.current = { startX: e.clientX, startY: e.clientY, panX: drawingPan.x, panY: drawingPan.y };
              }}
              onMouseMove={e => {
                if (!drawingDrag.current) return;
                setDrawingPan({
                  x: drawingDrag.current.panX + (e.clientX - drawingDrag.current.startX),
                  y: drawingDrag.current.panY + (e.clientY - drawingDrag.current.startY),
                });
              }}
              onMouseUp={() => { drawingDrag.current = null; }}
              onMouseLeave={() => { drawingDrag.current = null; }}
            >
              {drawingLoading ? (
                <div className="flex flex-col items-center gap-3 text-slate-400">
                  <div className="w-8 h-8 border-2 border-slate-500 border-t-white rounded-full animate-spin" />
                  <span className="text-sm">{tr("mcDetailPage.fetchingDrawing", "図面を取得中…")}</span>
                </div>
              ) : drawingBlobUrl ? (
                <div
                  style={{
                    transform: drawingZoom === "fit"
                      ? `translate(${drawingPan.x}px, ${drawingPan.y}px)`
                      : `translate(${drawingPan.x}px, ${drawingPan.y}px) scale(${(drawingZoom as number) / 100})`,
                    transformOrigin: "center center",
                    transition: drawingDrag.current ? "none" : "transform 0.1s ease",
                    userSelect: "none",
                  }}
                >
                  <img
                    src={drawingBlobUrl}
                    alt={tr("mcDetailPage.drawingAlt", "図面 {no}").replace("{no}", d.part.drawingNo)}
                    draggable={false}
                    style={
                      drawingZoom === "fit"
                        ? { maxWidth: "95vw", maxHeight: "calc(100vh - 60px)", objectFit: "contain", display: "block" }
                        : { width: "auto", height: "auto", display: "block" }
                    }
                  />
                </div>
              ) : (
                <p className="text-slate-400 text-sm text-center px-8">
                  {tr("mcDetailPage.drawingFetchFailed", "図面を取得できませんでした")}<br />
                  <span className="text-xs text-slate-500">{tr("mcDetailPage.ridocServerNote", "（Ridocサーバー未応答またはRIDOC_API_URL未設定）")}</span>
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 写真・図プレビューモーダル */}
      {previewFile && (() => {
        const imgFiles = d.files.filter((f: any) => f.file_type === "PHOTO" || f.file_type === "DRAWING");
        const curIdx = imgFiles.findIndex((f: any) => f.id === previewFile.id);
        const goPrev = () => { if (curIdx > 0) { setPreviewFile(imgFiles[curIdx - 1]); setPreviewZoom("fit"); } };
        const goNext = () => { if (curIdx < imgFiles.length - 1) { setPreviewFile(imgFiles[curIdx + 1]); setPreviewZoom("fit"); } };
        return (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-0"
          onClick={() => { setPreviewFile(null); setPreviewZoom("fit"); }}>
          <div className="bg-white flex flex-col w-screen h-screen"
            onClick={e => e.stopPropagation()}>
            {/* ヘッダー */}
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-slate-50 shrink-0 gap-2">
              <p className="text-sm font-bold text-slate-700 truncate max-w-[40%]">
                {previewFile.original_name}
                <span className="ml-2 text-xs text-slate-400 font-normal">{curIdx + 1} / {imgFiles.length}</span>
              </p>
              <div className="flex items-center gap-1.5 shrink-0">
                <button onClick={() => setPreviewZoom("fit")}
                  className={`px-2.5 py-1 text-xs font-bold rounded border transition-colors ${previewZoom === "fit" ? "bg-teal-600 text-white border-teal-600" : "bg-white text-slate-600 border-slate-300 hover:bg-slate-50"}`}>
                  {tr("mcDetailPage.fitScreenLabel", "画面内")}
                </button>
                <button onClick={() => setPreviewZoom("real")}
                  className={`px-2.5 py-1 text-xs font-bold rounded border transition-colors ${previewZoom === "real" ? "bg-teal-600 text-white border-teal-600" : "bg-white text-slate-600 border-slate-300 hover:bg-slate-50"}`}>
                  {tr("mcDetailPage.realSizeLabel", "実寸(100%)")}
                </button>
                <button onClick={() => setPreviewZoom(z => {
                  const cur = typeof z === "number" ? z : z === "real" ? 100 : 100;
                  return Math.max(10, cur - 20);
                })} className="px-2 py-1 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50">－</button>
                <span className="text-xs text-slate-500 w-12 text-center font-mono">
                  {previewZoom === "fit" ? "FIT" : previewZoom === "real" ? "100%" : `${previewZoom}%`}
                </span>
                <button onClick={() => setPreviewZoom(z => {
                  const cur = typeof z === "number" ? z : z === "real" ? 100 : 100;
                  return Math.min(400, cur + 20);
                })} className="px-2 py-1 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50">＋</button>
                <div className="w-px h-5 bg-slate-200 mx-1" />
                <button onClick={() => {
                  const w = window.open("");
                  if (w) { w.document.write(`<style>@page{margin:0}html,body{margin:0;padding:0;height:100%}img{display:block;margin:auto;max-width:100vw;max-height:100vh;width:auto;height:auto;object-fit:contain;page-break-inside:avoid}</style><img src="/api/mc/${mcId}/files/${previewFile.id}/serve" onload="window.print();window.close()">`); }
                }} className="px-2.5 py-1 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50">{tr("mcDetailPage.printLabel", "🖨 印刷")}</button>
                {isAuthenticated && (
                  <a href={`/api/mc/${mcId}/files/${previewFile.id}/serve`} download={previewFile.original_name}
                    className="px-2.5 py-1 text-xs font-bold rounded border bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100">
                    {tr("mcDetailPage.editDownloadLabel", "✏️ 編集用DL")}
                  </a>
                )}
                <button onClick={() => { setPreviewFile(null); setPreviewZoom("fit"); }}
                  className="ml-1 text-slate-400 hover:text-slate-700 text-lg px-1.5">✕</button>
              </div>
            </div>
            {/* 画像エリア＋左右ナビ */}
            <div className="flex-1 relative overflow-hidden bg-slate-900 flex items-center justify-center">
              {/* 左矢印 */}
              {curIdx > 0 && (
                <button onClick={goPrev}
                  className="absolute left-3 z-10 w-10 h-10 rounded-full bg-black/40 hover:bg-black/70 text-white text-xl flex items-center justify-center transition-colors">
                  ‹
                </button>
              )}
              {/* 画像スクロールエリア */}
              <div className="w-full h-full overflow-auto flex items-center justify-center">
                <img
                  key={previewFile.id}
                  src={`/api/mc/${mcId}/files/${previewFile.id}/serve`}
                  alt={previewFile.original_name}
                  style={
                    previewZoom === "fit"
                      ? { maxWidth: "100%", maxHeight: "100%", objectFit: "contain", display: "block" }
                      : previewZoom === "real"
                      ? { width: "auto", height: "auto", maxWidth: "none", maxHeight: "none", display: "block" }
                      : { transform: `scale(${previewZoom / 100})`, transformOrigin: "top left", display: "block" }
                  }
                />
              </div>
              {/* 右矢印 */}
              {curIdx < imgFiles.length - 1 && (
                <button onClick={goNext}
                  className="absolute right-3 z-10 w-10 h-10 rounded-full bg-black/40 hover:bg-black/70 text-white text-xl flex items-center justify-center transition-colors">
                  ›
                </button>
              )}
            </div>
          </div>
        </div>
        );
      })()}

      {/* Toast */}
      {(spBadge as any)?._open && spBadge?.matched && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[80vh] flex flex-col overflow-hidden">
            <div className="bg-red-600 px-5 py-4 flex items-center gap-3 shrink-0">
              <span className="text-2xl">⚠️</span>
              <div>
                <p className="text-white font-bold text-base">{tr("mcDetailPage.specialSheetTitle", "スペシャル段取シート")}</p>
                <p className="text-red-100 text-xs">{tr("mcDetailPage.specialSheetDesc", "過去にクレーム・トラブル実績のある製品です")}</p>
              </div>
            </div>
            <div className="overflow-y-auto flex-1 p-5 space-y-3">
              {spBadge.sheets.map((s: any) => (
                <div key={s.id} className="border border-red-200 rounded-xl bg-red-50 p-4">
                  <p className="font-bold text-red-800 text-sm mb-1">{s.sheet_name}</p>
                  {s.keyword && <p className="text-[11px] text-red-600 mb-2">🔑 {s.keyword}</p>}
                  <p className="text-sm text-red-900 whitespace-pre-wrap">{s.content}</p>
                  {s.pdf_path && (
                    <a href={`/api/admin/special-sheets/${s.id}/pdf`} target="_blank"
                      className="mt-2 inline-flex items-center gap-1 text-xs bg-red-600 text-white px-3 py-1.5 rounded-lg hover:bg-red-700 font-bold">
                      {tr("mcDetailPage.specialSheetPdfLink", "📄 SPシートPDF を表示")}
                    </a>
                  )}
                </div>
              ))}
            </div>
            <div className="border-t border-slate-200 px-5 py-3 flex justify-end shrink-0">
              <button onClick={() => setSpBadge(prev => prev ? { ...prev, _open: false } as any : prev)}
                className="px-5 py-2 bg-slate-700 text-white rounded-lg text-sm font-bold hover:bg-slate-800">
                {tr("mcDetailPage.closeLabel2", "閉じる")}
              </button>
            </div>
          </div>
        </div>
      )}
      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-slate-800 text-white px-5 py-3 rounded-xl shadow-lg text-sm font-bold z-50">
          {toast}
        </div>
      )}
    </div>
  );
}
