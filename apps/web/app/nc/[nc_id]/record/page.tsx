"use client";
import { machineLabel, MachineLabel } from "@/lib/machineLabel";
import { CompanyBrandTag } from "@/components/CompanyBrandTag";
import { useState, useEffect, useLayoutEffect, useRef, useCallback, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useParams, useRouter } from "next/navigation";
import { toJstMonthDayString, toJstTimeString, toJstDateString, toJstYearMonthDayTimeString } from "@/lib/dateUtils";
import { LostSheetPastItems, type LostSheet } from "@/components/shared/LostSheetPastItems";
import {
  ncApi, workRecordsApi, machinesApi, usersApi, authApi,
  NcDetail, WorkRecord, Machine, UserInfo, SetupSheetLog,
  CreateWorkRecordBody, UpdateWorkRecordBody,
} from "@/lib/api";
import { NcPartHeader } from "@/components/nc/NcPartHeader";
import { useAuth } from "@/contexts/AuthContext";
import { useLanguage } from "@/lib/i18n/LanguageContext";

// ─── 時間入力コンポーネント ─────────────────────────────────────
function NumInput({ value, onChange, min=0, max=999, className="" }: {
  value: number; onChange: (v: number) => void; min?: number; max?: number; className?: string;
}) {
  return (
    <input type="number" min={min} max={max} value={value}
      onChange={e => onChange(Math.max(min, Math.min(max, Number(e.target.value) || 0)))}
      className={`border border-slate-300 rounded px-2 py-1.5 text-sm text-center w-16 focus:outline-none focus:ring-2 focus:ring-sky-300 ${className}`}
    />
  );
}

function TimeInput({ h, m, onH, onM }: { h:number; m:number; onH:(v:number)=>void; onM:(v:number)=>void }) {
  return (
    <div className="flex items-center gap-1">
      <NumInput value={h} onChange={onH} /><span className="text-xs text-slate-400">h</span>
      <NumInput value={m} onChange={onM} min={0} max={59} /><span className="text-xs text-slate-400">m</span>
    </div>
  );
}

// [担当者リスト] 選択肢に出すのは「有効かつNC/共通(BOTH)の担当者」だけ。
// 編集時(過去記録)は、その記録に登録済みの担当者に限り、無効/他システムでも表示する。
const isNcSelectable = (u: UserInfo) =>
  u.isActive !== false && (!u.systemType || u.systemType === "NC" || u.systemType === "BOTH");

// ─── 複数選択コンポーネント（Select2スタイル） ─────────────────
function MultiUserSelect({ users, selected, onChange, placeholder }: {
  users: UserInfo[]; selected: number[]; onChange: (ids: number[]) => void; placeholder: string;
}) {
  const { t: tr } = useLanguage();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const toggle = (id: number) => {
    onChange(selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id]);
  };

  const selectedUsers = users.filter(u => selected.includes(u.id));
  const visibleUsers  = users.filter(u => isNcSelectable(u) || selected.includes(u.id));

  return (
    <div ref={ref} className="relative">
      <div
        onClick={() => setOpen(o => !o)}
        className="min-h-[38px] w-full border border-slate-300 rounded px-2 py-1 cursor-pointer bg-white flex flex-wrap gap-1 items-center focus:ring-2 focus:ring-sky-300"
      >
        {selectedUsers.length === 0 && (
          <span className="text-slate-400 text-sm">{placeholder}</span>
        )}
        {selectedUsers.map(u => (
          <span key={u.id} className="bg-sky-100 text-sky-800 text-xs font-medium px-2 py-0.5 rounded-full flex items-center gap-1">
            {u.name}
            <button type="button" onClick={e => { e.stopPropagation(); toggle(u.id); }}
              className="text-sky-500 hover:text-sky-700 font-bold leading-none">&times;</button>
          </span>
        ))}
        <span className="ml-auto text-slate-400 text-xs">▼</span>
      </div>
      {open && (
        <div className="absolute z-50 w-full mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-48 overflow-y-auto">
          {visibleUsers.map(u => (
            <div key={u.id}
              onClick={() => { if (u.isActive || selected.includes(u.id)) toggle(u.id); }}
              className={`px-3 py-2 text-sm flex items-center gap-2 ${u.isActive ? "cursor-pointer hover:bg-sky-50" : "cursor-pointer opacity-60 hover:bg-slate-50"} ${selected.includes(u.id) ? "bg-sky-50 font-bold text-sky-700" : "text-slate-700"}`}
            >
              <span className={`w-4 h-4 rounded border flex items-center justify-center text-xs ${selected.includes(u.id) ? "bg-sky-500 border-sky-500 text-white" : "border-slate-300"}`}>
                {selected.includes(u.id) && "✓"}
              </span>
              {u.name}{!u.isActive && <span className="ml-1 text-[10px] text-slate-400">(無効)</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── メインページ ──────────────────────────────────────────────
function RecordPageInner() {
  const { t: tr } = useLanguage();
  const params    = useParams();
  const router    = useRouter();
  const ncId      = Number(params.nc_id);
  const searchParams = useSearchParams();

  // ── 段取シートバック(ダッシュボードからの回収フロー) — MC側と同一仕様 ──
  const [sbMode, setSbMode] = useState(false);
  const [sbSheetLogId, setSbSheetLogId] = useState<number>(0);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const v = sessionStorage.getItem("sb_next_record");
    if (v && parseInt(v) === ncId) {
      setSbMode(true);
      const lid = sessionStorage.getItem("sb_sheet_log_id");
      if (lid) setSbSheetLogId(parseInt(lid));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // [段取シートバック] STEP1(編集)で確立済みのAuthContextセッションをSTEP2(作業記録)へ
  // 引き継ぐために参照する — MC側(useAuth共有)と同一のユーザー体験にするための橋渡し。
  const { isAuthenticated: ctxIsAuthenticated, token: ctxToken, operator: ctxOperator, logout: ctxLogout } = useAuth();
  // sbフローが正規にSTEP2提出まで完了したかを追跡する(未完了のまま離脱した場合のlogout判定用)。
  const sbFlowCompletedRef = useRef(false);

  const [nc,       setNc]       = useState<NcDetail | null>(null);
  const [setupSheets, setSetupSheets] = useState<SetupSheetLog[]>([]);
  const [lostSheets, setLostSheets] = useState<LostSheet[]>([]);
  const [selectedSheet, setSelectedSheet] = useState<SetupSheetLog | null>(null);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [allUsers, setAllUsers] = useState<UserInfo[]>([]);
  const [loading,  setLoading]  = useState(true);
  const [toast,    setToast]    = useState("");
  const [saving,   setSaving]   = useState(false);
  // [二重登録防止] 連続クリックを確実に遮断する同期ロック
  const saveLockRef = useRef(false);

  // 認証
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [workToken,        setWorkToken]       = useState("");
  const [authUsers,        setAuthUsers]       = useState<UserInfo[]>([]);
  const [selOpId,          setSelOpId]         = useState<number | null>(null);
  const [selOpName,        setSelOpName]        = useState("");
  const [password,         setPassword]        = useState("");
  const [authError,        setAuthError]       = useState("");
  const [authLoading,      setAuthLoading]     = useState(false);
  const [showAuth,         setShowAuth]        = useState(false);

  // 編集モード
  const [editRecordId, setEditRecordId] = useState<number | null>(null);
  // [No.82] 新規の作業記録は段取シートを選んだとき(段取シートバック含む)だけ入力できる。過去記録の参照・修正はこれまでどおり
  const noSheetLock = !sbMode && editRecordId === null && !selectedSheet;
  // [バグ修正] 過去記録一覧が画面に存在しなかったため追加。
  const [records, setRecords] = useState<WorkRecord[]>([]);

  // フォーム
  const [workType,    setWorkType]    = useState("量産");
  const [machineId,   setMachineId]   = useState<number | null>(null);
  const [setupH,      setSetupH]      = useState(0);
  const [setupM,      setSetupM]      = useState(0);
  const [machH,       setMachH]       = useState(0);
  const [machM,       setMachM]       = useState(0);
  const [cycleM,      setCycleM]      = useState(0);
  const [cycleS,      setCycleS]      = useState(0);
  const [quantity,    setQuantity]    = useState<number|"">("");
  const [interruption,setInterruption]= useState(0);
  const [note,        setNote]        = useState("");
  // 担当者複数選択
  const [setupOps,    setSetupOps]    = useState<number[]>([]);
  const [prodOps,     setProdOps]     = useState<number[]>([]);
  const [timeMode, setTimeMode] = useState<"hm"|"datetime">("hm");
  const [setupStart,  setSetupStart]  = useState("");
  const [setupEnd,    setSetupEnd]    = useState("");
  const [prodStart,   setProdStart]   = useState("");
  const [prodEnd,     setProdEnd]     = useState("");
  const [setupInterruption, setSetupInterruption] = useState(0);

  // タイマー
  const [elapsed, setElapsed] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const showToast = (msg: string) => { setToast(msg); setTimeout(() => setToast(""), 2500); };

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [ncRes, sheetRes, machRes, userRes] = await Promise.all([
        ncApi.findOne(ncId),
        ncApi.setupSheetLogs(ncId),
        machinesApi.list("NC", true),
        usersApi.list(undefined, undefined, true),
      ]);
      setNc(ncRes.data);
      // [バグ修正] 行方不明/回収済み処理(is_lost)されたシートも除外する。
      setSetupSheets((sheetRes.data as any[]).filter(s => !s.work_collected && !s.is_lost));
      // [No.50] 作業記録なしで回収済みにした段取シートは過去記録に表示する
      setLostSheets((sheetRes.data as any[]).filter(s => s.is_lost));
      // [バグ修正] ここでisActiveフィルタをかけて非アクティブ機械をstateから
      // 完全に除外していたため、過去記録がその機械を使っていた場合に
      // machines.find()がヒットせず選択済み表示ができなかった。フィルタは
      // セレクトの描画側(disabled付与)に移し、stateには全件保持する。
      setMachines(machRes.data);
      setAllUsers(userRes.data);
      setAuthUsers(userRes.data.filter((u: UserInfo) => isNcSelectable(u)));
      // 機械初期値
      if (ncRes.data?.machine?.id) setMachineId(ncRes.data.machine.id);
    } catch { showToast(tr("ncRecordPage.dataFetchFailedMsg","❌ データ取得失敗")); }
    finally { setLoading(false); }
  }, [ncId]);

  useEffect(() => { loadData(); }, [loadData]);

  // [段取シートバック] sb_sheet_log_id に一致する未回収シートを自動選択する。
  // 認証済みかどうかは(レンダー遅延のない)AuthContext基準(ctxIsAuthenticated)で
  // 判定する — ローカルisAuthenticatedへの橋渡し(下記effect)が完了するまでの
  // 1レンダー分のずれで誤って担当者認証モーダルが開いてしまうのを防ぐため。
  useEffect(() => {
    if (!sbMode || !sbSheetLogId || setupSheets.length === 0) return;
    const target = (setupSheets as any[]).find(s => s.id === sbSheetLogId);
    if (target) {
      setSelectedSheet(target);
      if (!ctxIsAuthenticated) setShowAuth(true);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sbMode, sbSheetLogId, setupSheets, ctxIsAuthenticated]);

  // [バグ修正] 段取シート選択時(段取シートバックSTEP2含む)は、印刷時に入力した機械を
  // 今回使用機械にセットする(過去記録の編集中は上書きしない)。
  useEffect(() => {
    if (!selectedSheet || editRecordId != null || machines.length === 0) return;
    const mid = selectedSheet.machine_id_log ?? null;
    if (mid && machines.some(m => m.id === mid)) setMachineId(mid);
  }, [selectedSheet, machines, editRecordId]);

  // [段取シートバック] STEP1(編集)のAuthContextセッションをSTEP2(作業記録)の
  // ローカル認証状態へそのまま引き継ぐ。担当者認証UIの再表示は不要 — MC側は
  // useAuthを直接共有しているため元々このような再認証は発生しない。
  useEffect(() => {
    if (sbMode && ctxIsAuthenticated && ctxToken) {
      setIsAuthenticated(true);
      setWorkToken(ctxToken);
      setShowAuth(false);
      if (ctxOperator) {
        setSelOpId(ctxOperator.id);
        setSelOpName(ctxOperator.name);
      }
    }
  }, [sbMode, ctxIsAuthenticated, ctxToken, ctxOperator]);

  // ?edit=ID がある場合、データ取得後に編集モードで開く
  useEffect(() => {
    const editId = typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("edit")
      : null;
    if (!editId || loading) return;
    const id = parseInt(editId);
    if (!id) return;
    // work_record を直接APIから取得してフォームにセット
    import("axios").then(({ default: axios }) => {
      axios.get(`/api/nc/${ncId}/work-records/${id}`).then(res => {
        const r = res.data;
        const sm = r.setup_time_min ?? 0;
        setSetupH(Math.floor(sm/60)); setSetupM(sm%60);
        const mm = r.machining_time_min ?? 0;
        setMachH(Math.floor(mm/60)); setMachM(mm%60);
        const cs = r.cycle_time_sec ?? 0;
        setCycleM(Math.floor(cs/60)); setCycleS(cs%60);
        setQuantity(r.quantity ?? "");
        setInterruption(r.interruption_time_min ?? 0);
        setWorkType(r.work_type ?? "量産");
        setNote(r.note ?? "");
        if (r.machine_id) setMachineId(r.machine_id);
        setSetupOps(Array.isArray(r.setup_operator_ids) ? r.setup_operator_ids : []);
        setProdOps(Array.isArray(r.production_operator_ids) ? r.production_operator_ids : []);
        setEditRecordId(id);
        if (!isAuthenticated && !sbMode) setShowAuth(true);
      }).catch(() => {});
    });
  }, [loading, ncId, isAuthenticated, sbMode]);

  // [バグ修正] 過去記録一覧が画面に存在しなかったため追加(MC側と同じ方式)。
  useEffect(() => {
    ncApi.workRecords(ncId).then(r => {
      const recs = (r as any).data ?? [];
      setRecords(recs);
      console.log("[RECORD] 作業記録一覧取得", { count: recs.length, latest: recs[0] });
    }).catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ncId]);

  // タイマー
  useEffect(() => {
    if (isAuthenticated) {
      timerRef.current = setInterval(() => setElapsed(e => e + 1), 1000);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
      setElapsed(0);
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [isAuthenticated]);

  // [段取シートバック] 離脱警告(STEP2作業中) — MC側と同一仕様。
  useEffect(() => {
    if (!sbMode) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = tr("ncRecordPage.beforeUnloadMsg","作業が完了していません。このページを離れますか？");
      return e.returnValue;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [sbMode]);

  // [段取シートバック] STEP2を提出せずにこの画面を離れた場合はAuthContextセッションを
  // 終了し、sessionStorageのsb_*フラグをクリアする(NC-EDIT側と同一仕様)。
  useLayoutEffect(() => {
    return () => {
      if (sbMode && !sbFlowCompletedRef.current) {
        if (typeof window !== "undefined") {
          sessionStorage.removeItem("sb_next_record");
          sessionStorage.removeItem("sb_sheet_log_id");
        }
        ctxLogout();
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fmtTime = (s: number) => {
    const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), sec = s%60;
    return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(sec).padStart(2,"0")}`;
  };

  const fmtMin = (min: number | null) => {
    if (min == null) return "—";
    return `${Math.floor(min/60)}h${min%60}m0s`;
  };

  const handleAuth = async () => {
    if (!selOpId || !password) { setAuthError(tr("ncRecordPage.authRequiredMsg2","担当者とパスワードを入力してください")); return; }
    setAuthLoading(true); setAuthError("");
    try {
      const res = await authApi.createWorkSession({
        operator_id: selOpId, password, session_type: "work_record", nc_program_id: ncId,
      });
      setWorkToken(res.data.access_token);
      setSelOpName(res.data.operator?.name ?? "");
      setIsAuthenticated(true);
      setShowAuth(false);
      setPassword("");
    } catch { setAuthError(tr("ncRecordPage.authFailedMsg","認証に失敗しました。パスワードを確認してください")); }
    finally { setAuthLoading(false); }
  };

  const endSession = async () => {
    if (workToken) { try { await authApi.endWorkSession(workToken); } catch {} }
    setIsAuthenticated(false); setWorkToken(""); setSelOpId(null); setSelOpName("");
  };

  const resetForm = useCallback((ncData?: NcDetail | null) => {
    setEditRecordId(null);
    setWorkType("量産"); setNote("");
    setSetupH(0); setSetupM(0); setMachH(0); setMachM(0);
    setCycleM(0); setCycleS(0); setQuantity(""); setInterruption(0);
    setSetupOps([]); setProdOps([]);
    setTimeMode("hm");
    setSetupStart(""); setSetupEnd(""); setProdStart(""); setProdEnd("");
    setSetupInterruption(0);
    if (ncData?.machine?.id) setMachineId(ncData.machine.id);
    else setMachineId(null);
  }, []);

  const handleEdit = (r: WorkRecord) => {
    // [バグ修正] 未認証だと読み込み自体をブロックしていたため、過去記録を
    // 参照することすらできなかった(MC側は認証不要でまず参照できる)。
    // 保存はhandleSave側でworkTokenが無ければ失敗するため、参照だけなら
    // 未認証でも許可して良い。
    setEditRecordId(r.id);
    const sm = r.setup_time ?? 0;
    setSetupH(Math.floor(sm/60)); setSetupM(sm%60);
    const mm = r.machining_time ?? 0;
    setMachH(Math.floor(mm/60)); setMachM(mm%60);
    const cs = r.cycle_time_sec ?? 0;
    setCycleM(Math.floor(cs/60)); setCycleS(cs%60);
    setQuantity(r.quantity ?? "");
    setInterruption(r.interruption_time_min ?? 0);
    setWorkType(r.work_type ?? "量産");
    setNote(r.note ?? "");
    // 機械コードは重複しうるため記録の machine_id を使う(無い場合だけコードで照合)
    setMachineId((r as any).machine_id ?? machines.find(m => m.machineCode === r.machine_code)?.id ?? null);
    setSetupOps((r.setup_operator_ids as any) ?? []);
    setProdOps((r.production_operator_ids as any) ?? []);
  };

  const handleSave = async () => {
    if (noSheetLock) { showToast(tr("ncRecordPage.noSheetLockMsg", "作業記録は印刷済みの段取シートに対して入力します。先に段取シートを印刷してください")); return; }
    if (saving || saveLockRef.current) return;
    // [No.38] 作業内容が何も入っていない記録は登録しない(参考として回収する場合はダッシュボードから)
    const hasWork =
      (timeMode === "datetime" ? !!(setupStart || setupEnd || prodStart || prodEnd) : (setupH * 60 + setupM + machH * 60 + machM) > 0) ||
      (quantity !== "" && Number(quantity) > 0) || setupOps.length > 0 || prodOps.length > 0;
    if (!editRecordId && !hasWork) {
      showToast(tr("ncRecordPage.emptyRecordError", "⚠ 作業記録が未入力です。作業なしで段取シートを回収する場合は、ダッシュボードの未回収シート一覧の🗑️から「参考として回収」を選んでください。"));
      return;
    }
    saveLockRef.current = true;
    setSaving(true);
    try {
      const base = {
        setup_time_min:         timeMode==="datetime" && setupStart && setupEnd
          ? Math.max(0, Math.round((new Date(setupEnd).getTime()-new Date(setupStart).getTime())/60000) - setupInterruption)
          : (setupH*60+setupM) || undefined,
        interruption_time_min:  timeMode==="datetime" ? (setupInterruption || undefined) : (interruption || undefined),
        machining_time_min:     timeMode==="datetime" && prodStart && prodEnd
          ? Math.max(0, Math.round((new Date(prodEnd).getTime()-new Date(prodStart).getTime())/60000) - (interruption||0))
          : (machH*60+machM) || undefined,
        cycle_time_sec:         (cycleM*60+cycleS) || undefined,
        quantity:               quantity !== "" ? Number(quantity) : undefined,
        work_type:              workType,
        note:                   note || undefined,
        machine_id:             machineId ?? undefined,
        setup_operator_ids:     setupOps.length > 0 ? setupOps : undefined,
        production_operator_ids:prodOps.length  > 0 ? prodOps  : undefined,
      };
      if (editRecordId) {
        // 編集モードは空欄にした項目もクリアされるよう undefined を null にして送る(MCと同じ)
        const upd: Record<string, unknown> = { ...base };
        for (const k of Object.keys(upd)) if (upd[k] === undefined) upd[k] = null;
        await workRecordsApi.update(ncId, editRecordId, upd as unknown as UpdateWorkRecordBody, workToken);
        showToast(tr("ncRecordPage.updatedMsg","✅ 更新しました"));
      } else {
        // [追加] 段取シート選択中なら新規作成時のみそのIDを送信し、work_records側に
        // 正しく紐付けて発行日時・発行者を後から正確に表示できるようにする。
        const createBody: CreateWorkRecordBody = {
          ...(base as CreateWorkRecordBody),
          setup_sheet_log_id: selectedSheet ? selectedSheet.id : undefined,
        };
        const res = await workRecordsApi.create(ncId, createBody, workToken);
        if (!res.data?.id) throw new Error();
        // 段取シート回収済みマーク
        if (selectedSheet) {
          const tok = workToken || localStorage.getItem("work_token") || "";
          if (tok) {
            try { await ncApi.collectSetupSheet(ncId, selectedSheet.id, tok); } catch (e) { console.error("collect error", e); }
          }
        }
        await endSession();
        if (sbMode) {
          showToast(tr("ncRecordPage.sbCollectDoneMsg2","✅ 段取シートバック完了 — 回収済みに更新しました"));
          sbFlowCompletedRef.current = true;
          if (typeof window !== "undefined") {
            sessionStorage.removeItem("sb_next_record");
            sessionStorage.removeItem("sb_sheet_log_id");
          }
          ctxLogout();
          setTimeout(() => router.push("/nc"), 1200);
          return;
        }
        showToast(tr("ncRecordPage.recordSavedMsg2","✅ 作業記録を登録しました"));
        setTimeout(() => router.push(`/nc/${ncId}`), 1200);
        return;
      }
      await loadData();
      resetForm(nc);
    } catch { showToast(tr("ncRecordPage.saveFailedMsg2","❌ 保存に失敗しました")); }
    finally { setSaving(false); saveLockRef.current = false; }
  };

  if (loading) return <div className="min-h-screen flex items-center justify-center text-slate-400">{tr("ncRecordPage.loadingDots2","読み込み中...")}</div>;
  if (!nc)     return <div className="min-h-screen flex items-center justify-center text-red-500">{tr("ncRecordPage.dataNotFoundMsg","データが見つかりません")}</div>;

  // [仮登録] 「作業完了（登録）」で確定するまでは作業記録に直接アクセスされても
  // ブロックする(タブの非活性化に加え、URL直打ちに対する防御)。
  if (nc.status === "PROVISIONAL") return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50">
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-10 max-w-md w-full text-center">
        <div className="text-5xl mb-4">🔒</div>
        <h2 className="text-slate-700 font-bold text-lg mb-2">{tr("ncRecordPage.recordLockedTitle", "作業記録はまだ利用できません")}</h2>
        <p className="text-slate-400 text-sm mb-6">{tr("ncRecordPage.recordLockedDesc", "この新規登録はまだ確定していません。「変更・登録」で「✓ 作業完了（登録）」を行うと利用できるようになります。")}</p>
        <button onClick={() => router.push(`/nc/${ncId}/edit`)}
          className="w-full py-3 bg-sky-600 hover:bg-sky-700 text-white font-bold rounded-xl transition-colors">
          {tr("ncRecordPage.backToEditButton2", "変更・登録へ戻る")}
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      {/* グローバルヘッダー */}
      <header className="bg-slate-800 text-white px-5 py-2.5 flex items-center gap-3 shrink-0">
        {!sbMode && (
          <>
            <button onClick={() => router.push(`/nc/${ncId}`)} className="inline-flex items-center gap-2 px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 rounded-lg text-xs font-medium text-white transition-colors shrink-0">
              <span className="w-5 h-5 rounded-full bg-amber-500 flex items-center justify-center shrink-0"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="3"><path d="M19 12H5M12 5l-7 7 7 7"/></svg></span>{tr("ncRecordPage.ncDetailTabLink3", "NC詳細")}
            </button>
            <span className="text-slate-600">|</span>
            <button onClick={() => router.push("/nc")} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-600 hover:bg-slate-500 rounded-lg text-xs font-bold text-white transition-colors shrink-0">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>{tr("ncRecordPage.backToDashboardLink3", "ダッシュボードへ")}
            </button>
          </>
        )}
        {sbMode && (
          <span className="flex items-center gap-2 bg-sky-700 border border-sky-500 rounded-lg px-3 py-1">
            <span className="bg-sky-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs font-bold shrink-0">2</span>
            <span className="text-xs font-bold text-sky-100">{tr("ncRecordPage.sbStep2Badge2", "段取シートバック — STEP2: 作業記録入力")}</span>
            <span className="text-sky-300 text-xs">{tr("ncRecordPage.sbStep2Note2", "（登録で回収済みになります）")}</span>
          </span>
        )}
        <span className="font-mono text-sky-400 font-bold text-base">MachCore</span>
        <CompanyBrandTag />
        <span className="text-sm font-medium">{tr("ncRecordPage.workRecordTitle2", "作業記録")}</span>
        <span className="ml-auto">
          {isAuthenticated ? (
            <span className="text-[11px] bg-amber-600 text-white px-3 py-1 rounded font-bold animate-pulse">
              {tr("ncRecordPage.workingStatus2", "作業中: {name}　{elapsed}").replace("{name}", selOpName).replace("{elapsed}", fmtTime(elapsed))}
            </span>
          ) : (
            <span className="text-[11px] text-slate-400 bg-slate-700 px-2 py-1 rounded">{tr("ncRecordPage.authWaiting2", "🔒 認証待ち")}</span>
          )}
        </span>
      </header>

      {/* 部品情報エリア（共通コンポーネント） */}
      <NcPartHeader data={nc} />

      {/* タブナビ（MC側準拠: ブラウザタブ風） */}
      <nav className="bg-white border-b border-[#d0d8e4] px-4 flex gap-1.5 items-end shrink-0 pt-1.5">
        <button onClick={() => !sbMode && router.push(`/nc/${ncId}`)}
          disabled={sbMode}
          className={"px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t border border-b-0 transition-colors " + (sbMode ? "border-slate-200 bg-slate-100 text-slate-300 cursor-not-allowed pointer-events-none opacity-40" : "border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8] hover:text-[#1b2a41]")}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>{tr("ncRecordPage.ncDetailTabLink3", "NC詳細")}
        </button>
        <button onClick={() => !sbMode && router.push(`/nc/${ncId}/edit`)}
          disabled={sbMode}
          className={"px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t border border-b-0 transition-colors " + (sbMode ? "border-slate-200 bg-slate-100 text-slate-300 cursor-not-allowed pointer-events-none opacity-40" : "border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8] hover:text-[#1b2a41]")}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>{tr("ncRecordPage.editRegisterTabLink3", "変更・登録")}
        </button>
        <button onClick={() => !sbMode && router.push(`/nc/${ncId}/print`)}
          disabled={sbMode}
          className={"px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t border border-b-0 transition-colors " + (sbMode ? "border-slate-200 bg-slate-100 text-slate-300 cursor-not-allowed pointer-events-none opacity-40" : "border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8] hover:text-[#1b2a41]")}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>{tr("ncRecordPage.setupSheetTabLink3", "段取シート")}
        </button>
        <button onClick={() => router.push(`/nc/${ncId}/record`)}
          className="px-4 py-1.5 text-[12px] font-bold flex items-center gap-1.5 rounded-t border border-b-0 border-[#1b2a41] bg-[#1b2a41] text-white">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>{tr("ncRecordPage.workRecordTabLink3", "作業記録")}
        </button>
      </nav>

      <div className="flex flex-1 min-h-0">
        {/* 左ペイン: 段取シートリスト */}
        <div className="w-[380px] shrink-0 bg-white border-r border-slate-200 flex flex-col">
          <div className="px-4 py-3 border-b border-slate-100 bg-slate-50 flex items-center justify-between">
            <div>
              <span className="text-sm font-bold text-slate-700">{tr("ncRecordPage.setupSheetListTitle2", "🗒 段取シート一覧")}</span>
              <span className="ml-2 text-[11px] text-slate-400">{tr("ncRecordPage.uncollectedCountLabel2", "未回収: {n}件").replace("{n}", String(setupSheets.length))}</span>
            </div>
            <span className="text-[10px] text-slate-400 bg-slate-100 px-2 py-0.5 rounded">{tr("ncRecordPage.printDateSortLabel", "印刷日付新しい順")}</span>
          </div>
          <div className="flex-1 overflow-y-auto">
            {setupSheets.length === 0 && (
              <div className="flex flex-col items-center justify-center h-full text-slate-400 gap-2 py-12">
                <span className="text-3xl">📋</span>
                <p className="text-sm">{tr("ncRecordPage.noPrintedSheets", "印刷済み段取シートなし")}</p>
                <p className="text-xs text-slate-300">{tr("ncRecordPage.printFromSetupSheetScreen", "段取シート画面から印刷してください")}</p>
              </div>
            )}
            {setupSheets.map(s => (
              <div key={s.id}
                onClick={() => { setSelectedSheet(s); if (!isAuthenticated) setShowAuth(true); }}
                className={`px-4 py-3 border-b border-slate-100 cursor-pointer transition-colors ${
                  selectedSheet?.id === s.id
                    ? "bg-emerald-50 border-l-4 border-l-emerald-500"
                    : "hover:bg-slate-50"
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-mono font-bold text-slate-600">
                    {toJstYearMonthDayTimeString(s.printed_at)}
                  </span>
                  {s.version && (
                    <span className="text-[10px] bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded font-mono">
                      Ver.{s.version}
                    </span>
                  )}
                </div>
                <div className="text-xs text-slate-500">
                  {tr("ncRecordPage.printerPrefix", "印刷者: ")}{(s as any).operator_name ?? "—"}
                </div>
                {selectedSheet?.id === s.id && (
                  <div className="mt-1.5 text-[11px] text-emerald-700 font-bold">{tr("ncRecordPage.currentInputSheetLabel", "▶ この段取シートで記録入力中")}</div>
                )}
              </div>
            ))}
          </div>
          {/* [バグ修正] 過去記録一覧が画面に存在しなかったため追加(MC側と同じ方式)。 */}
          <div className="px-3 py-2 border-t border-b border-slate-100 mt-2">
            <p className="text-[10px] font-bold text-slate-400 uppercase">{tr("ncRecordPage.pastRecordsTitle2", "過去記録")}</p>
          </div>
          {records.length === 0 && lostSheets.length === 0 ? (
            <div className="px-3 py-2 text-xs text-slate-400">{tr("ncRecordPage.noneShort3", "なし")}</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {/* 過去記録は段取シートの印刷日時の新しい順(印刷記録が無ければ作業日) */}
              {[...records].sort((a: any, b: any) => new Date(b.setup_sheet_printed_at ?? b.work_date).getTime() - new Date(a.setup_sheet_printed_at ?? a.work_date).getTime()).map(r => (
                <button key={r.id} onClick={() => handleEdit(r)}
                  className={`w-full text-left px-3 py-2 text-xs hover:bg-amber-50 transition-colors ${editRecordId===r.id ? "bg-amber-50 border-l-2 border-amber-400" : ""}`}>
                  <div className="font-bold text-slate-700">{(r as any).setup_sheet_printed_at
                    ? toJstYearMonthDayTimeString((r as any).setup_sheet_printed_at)
                    : <span className="font-normal text-slate-400">印刷記録なし（作業日 {toJstDateString(r.work_date)}）</span>}</div>
                  <div className="text-slate-400">{r.operator_name ?? "—"} / <MachineLabel code={r.machine_code} /></div>
                  <div className="text-slate-400">{fmtMin(r.setup_time)} / {fmtMin(r.machining_time)}</div>
                </button>
              ))}
              <LostSheetPastItems sheets={lostSheets} />
            </div>
          )}
        </div>

        {/* 右ペイン: 入力フォーム */}
        <div className="flex-1 overflow-y-auto p-5">
          {!isAuthenticated && (
            <div className="mb-5 p-4 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center gap-4">
              <span className="text-3xl">⏱</span>
              <div className="flex-1">
                <div className="text-sm font-bold text-emerald-800">{tr("ncRecordPage.recordBeforeStart2", "作業記録 — 作業開始前")}</div>
                <div className="text-xs text-emerald-600 mt-0.5">
                  {selectedSheet ? tr("ncRecordPage.selectedSheetLabel","段取シート（{date}）を選択中").replace("{date}", String(toJstDateString(selectedSheet.printed_at))) : tr("ncRecordPage.selectSheetFromListHint","左リストから段取シートを選択してください")}
                </div>
              </div>
              <button onClick={() => setShowAuth(true)} disabled={noSheetLock}
                title={noSheetLock ? tr("ncRecordPage.noSheetLockMsg", "作業記録は印刷済みの段取シートに対して入力します。先に段取シートを印刷してください") : undefined}
                className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold rounded-xl text-sm transition-colors whitespace-nowrap">
                {tr("ncRecordPage.startWorkButton3", "🔓 作業を開始する")}
              </button>
            </div>
          )}
          {/* コントラストごと薄れて読みにくいopacity-40から、白黒コントラストは保ったまま
              操作不可を示せるgrayscaleに変更(MC作業記録画面と統一)。 */}
          {/* [BUGFIX] pointer-events-noneがgrayscaleと同じ条件にまとまっていたため、
              過去記録を参照中(editRecordId有り)だと未認証でも操作できてしまって
              いた。操作禁止(常に未認証なら適用)と見た目のフェード(空状態のみ)を
              別条件に分離する。 */}
          {noSheetLock && (
            <div className="mb-4 px-4 py-2.5 rounded-lg bg-amber-50 border border-amber-300 text-sm font-bold text-amber-800">
              {tr("ncRecordPage.noSheetLockMsg", "作業記録は印刷済みの段取シートに対して入力します。先に段取シートを印刷してください")}
            </div>
          )}
          <div className={`${!isAuthenticated || noSheetLock ? "pointer-events-none select-none" : ""} ${
            (!isAuthenticated || noSheetLock) && !editRecordId ? "grayscale opacity-90" : ""
          }`}>
          {/* モードバー */}
          <div className={`flex items-center justify-between px-4 py-2 rounded-lg text-sm font-bold mb-4 ${
            editRecordId && isAuthenticated ? "bg-amber-100 border border-amber-300 text-amber-800" :
            editRecordId && !isAuthenticated ? "bg-slate-100 border border-slate-300 text-slate-600" :
            "bg-sky-50 border border-sky-200 text-sky-700"
          }`}>
            <span>{
              editRecordId && isAuthenticated ? tr("ncRecordPage.editModeLabel2","✏️ 編集モード — 記録ID: {id}").replace("{id}", String(editRecordId)) :
              editRecordId && !isAuthenticated ? tr("ncRecordPage.viewModeLabel2","👁 参照モード（編集するには認証してください）") :
              tr("ncRecordPage.newInputModeLabel2", "＋ 新規入力モード")
            }</span>
            {editRecordId && (
              <button onClick={() => resetForm(nc)} className="text-xs bg-white border border-slate-300 text-slate-600 px-2 py-1 rounded hover:bg-slate-50">
                {tr("ncRecordPage.resetToNewButton2", "＋ 新規に戻す")}
              </button>
            )}
          </div>

          {/* [追加] 過去記録参照中はその記録自体の入力日時・入力者を表示する。
              段取シート発行日時・発行者は、work_recordsとsetup_sheet_logsを
              紐付けるFKが存在しないため表示できない(調査済み)。 */}
          {editRecordId && (() => {
            const rec = records.find(r => r.id === editRecordId);
            if (!rec) return null;
            return (
              <div className="text-xs text-slate-500 mb-3">
                {tr("ncRecordPage.recordInputAtLabel2", "入力日時")}: {(rec as any).created_at ? String((rec as any).created_at).replace("T"," ").slice(0,16) : "—"}
                {"　"}
                {tr("ncRecordPage.recordInputByLabel2", "入力者")}: {rec.operator_name ?? "—"}
                {"　|　"}
                {tr("ncRecordPage.sheetIssuedAtLabel2", "段取シート発行日時")}: {(rec as any).setup_sheet_printed_at ? String((rec as any).setup_sheet_printed_at).replace("T"," ").slice(0,16) : "—"}
                {"　"}
                {tr("ncRecordPage.sheetIssuedByLabel2", "発行者")}: {(rec as any).setup_sheet_issued_by ?? "—"}
              </div>
            );
          })()}

          <div className="space-y-4 max-w-2xl">
            {/* 種別 + 機械 */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 grid grid-cols-2 gap-4">
              <div>
                <label className="text-xs font-bold text-slate-500 block mb-2">{tr("ncRecordPage.workTypeLabel", "種別 *")}</label>
                <div className="flex gap-2 flex-wrap">
                  {(["量産","試作"] as const).map(t => (
                    <button key={t} type="button" onClick={() => setWorkType(t)}
                      className={`px-3 py-1.5 rounded-lg text-sm font-bold transition-colors ${workType === t ? "bg-sky-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>
                      {t === "量産" ? tr("ncRecordPage.workTypeProd","量産") : tr("ncRecordPage.workTypeTrial","試作")}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-xs font-bold text-slate-500 block mb-2">{tr("ncRecordPage.usedMachineLabel2", "使用機械")}</label>
                <select value={machineId ?? ""}
                  onChange={e => setMachineId(e.target.value ? Number(e.target.value) : null)}
                  className="w-full border border-slate-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-300 bg-white">
                  <option value="">{tr("ncRecordPage.selectPlaceholder3", "— 選択 —")}</option>
                  {/* [バグ修正] 非アクティブ(廃止)機械でも「現在選択中の機械」なら表示だけはし、
                      新規選択はdisabledで防ぐ。 */}
                  {machines.filter(m => m.isActive || m.id === machineId).map(m => (
                    <option key={m.id} value={m.id} disabled={!m.isActive}>
                      {machineLabel(m)}{!m.isActive ? tr("ncRecordPage.inactiveMachineSuffix2", "（無効）") : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 段取セクション */}
            <div className="bg-blue-50 rounded-xl border border-blue-200 p-4 space-y-3">
              <div className="flex items-center justify-between border-b border-blue-200 pb-2">
                <span className="text-sm font-bold text-blue-700">{tr("ncRecordPage.setupGroupTitle2", "🔧 段取")}</span>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-slate-500">{tr("ncRecordPage.inputMethodLabel2", "入力方法:")}</span>
                  <button type="button" onClick={() => setTimeMode("hm")}
                    className={`px-2 py-0.5 rounded font-bold transition-colors ${timeMode==="hm" ? "bg-blue-600 text-white" : "bg-white text-slate-500 border border-slate-300"}`}>
                    {tr("ncRecordPage.hmModeButton2", "h/m入力")}
                  </button>
                  <button type="button" onClick={() => setTimeMode("datetime")}
                    className={`px-2 py-0.5 rounded font-bold transition-colors ${timeMode==="datetime" ? "bg-blue-600 text-white" : "bg-white text-slate-500 border border-slate-300"}`}>
                    {tr("ncRecordPage.dateTimeModeButton2", "開始/終了日時")}
                  </button>
                </div>
              </div>
              {timeMode === "hm" ? (
                <div className="grid grid-cols-3 gap-4">
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.setupTimeLabel2", "段取時間")}</label>
                    <TimeInput h={setupH} m={setupM} onH={setSetupH} onM={setSetupM} />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.interruptTimeLabel2", "中断時間")}</label>
                    <div className="flex items-center gap-1">
                      <NumInput value={setupInterruption} onChange={setSetupInterruption} className="w-16" />
                      <span className="text-xs text-slate-400">{tr("ncRecordPage.unitMinuteShort", "分")}</span>
                    </div>
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.setupOperatorsLabel2", "段取担当者（複数可）")}</label>
                    <MultiUserSelect users={allUsers} selected={setupOps} onChange={setSetupOps} placeholder={tr("ncRecordPage.selectOperatorPlaceholder2", "担当者を選択...")} />
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.setupStartDateTimeLabel", "段取開始日時")}</label>
                      <input type="datetime-local" value={setupStart} onChange={e => setSetupStart(e.target.value)}
                        className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-300" />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.setupEndDateTimeLabel", "段取終了日時")}</label>
                      <input type="datetime-local" value={setupEnd} onChange={e => { setSetupEnd(e.target.value); setProdStart(e.target.value); }}
                        className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-300" />
                    </div>
                  </div>
                  {setupStart && setupEnd && (() => {
                    const mins = Math.round((new Date(setupEnd).getTime() - new Date(setupStart).getTime()) / 60000);
                    return mins > 0 ? <p className="text-xs text-blue-600 font-bold">{tr("ncRecordPage.setupTimeResult2", "→ 段取時間: {h}h {m}m（{total}分）").replace("{h}", String(Math.floor(mins/60))).replace("{m}", String(mins%60)).replace("{total}", String(mins))}</p> : null;
                  })()}
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.interruptTimeMinLabel", "中断時間（分）")}</label>
                      <div className="flex items-center gap-1">
                        <NumInput value={setupInterruption} onChange={setSetupInterruption} className="w-16" />
                        <span className="text-xs text-slate-400">{tr("ncRecordPage.unitMinuteShort", "分")}</span>
                      </div>
                    </div>
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.setupOperatorsLabel2", "段取担当者（複数可）")}</label>
                      <MultiUserSelect users={allUsers} selected={setupOps} onChange={setSetupOps} placeholder={tr("ncRecordPage.selectOperatorPlaceholder2", "担当者を選択...")} />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 量産セクション */}
            <div className="bg-green-50 rounded-xl border border-green-200 p-4 space-y-3">
              <div className="text-sm font-bold text-green-700 border-b border-green-200 pb-2">{tr("ncRecordPage.prodGroupTitle2", "⚙️ 量産")}</div>
              {timeMode === "hm" ? (
                <div className="grid grid-cols-3 gap-4">
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.machTimeLabel2", "加工時間")}</label>
                    <TimeInput h={machH} m={machM} onH={setMachH} onM={setMachM} />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.interruptTimeLabel2", "中断時間")}</label>
                    <div className="flex items-center gap-1">
                      <NumInput value={interruption} onChange={setInterruption} className="w-16" />
                      <span className="text-xs text-slate-400">{tr("ncRecordPage.unitMinuteShort", "分")}</span>
                    </div>
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.prodOperatorsLabel2", "量産担当者（複数可）")}</label>
                    <MultiUserSelect users={allUsers} selected={prodOps} onChange={setProdOps} placeholder={tr("ncRecordPage.selectOperatorPlaceholder2", "担当者を選択...")} />
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.prodStartDateTimeLabel", "量産開始日時")}</label>
                      <input type="datetime-local" value={prodStart} onChange={e => { setProdStart(e.target.value); setSetupEnd(e.target.value); }}
                        className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-300" />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.prodEndDateTimeLabel", "量産終了日時")}</label>
                      <input type="datetime-local" value={prodEnd} onChange={e => setProdEnd(e.target.value)}
                        className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-300" />
                    </div>
                  </div>
                  {prodStart && prodEnd && (() => {
                    const mins = Math.round((new Date(prodEnd).getTime() - new Date(prodStart).getTime()) / 60000);
                    return mins > 0 ? <p className="text-xs text-green-600 font-bold">{tr("ncRecordPage.prodTimeResult", "→ 量産時間: {h}h {m}m（{total}分）").replace("{h}", String(Math.floor(mins/60))).replace("{m}", String(mins%60)).replace("{total}", String(mins))}</p> : null;
                  })()}
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.interruptTimeMinLabel", "中断時間（分）")}</label>
                      <div className="flex items-center gap-1">
                        <NumInput value={interruption} onChange={setInterruption} className="w-16" />
                        <span className="text-xs text-slate-400">{tr("ncRecordPage.unitMinuteShort", "分")}</span>
                      </div>
                    </div>
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.prodOperatorsLabel2", "量産担当者（複数可）")}</label>
                      <MultiUserSelect users={allUsers} selected={prodOps} onChange={setProdOps} placeholder={tr("ncRecordPage.selectOperatorPlaceholder2", "担当者を選択...")} />
                    </div>
                  </div>
                </div>
              )}
              <div>
                <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.machQtyLabel", "加工個数")}</label>
                <div className="flex items-center gap-1">
                  <input type="number" min={0} value={quantity}
                    onChange={e => setQuantity(e.target.value === "" ? "" : Number(e.target.value))}
                    className="border border-slate-300 rounded px-2 py-1.5 text-sm w-20 focus:outline-none focus:ring-2 focus:ring-sky-300" />
                  <span className="text-xs text-slate-400">{tr("ncRecordPage.unitPiece4", "個")}</span>
                </div>
              </div>
            </div>

            {/* 備考 */}
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <label className="text-xs font-bold text-slate-500 block mb-2">{tr("ncRecordPage.noteLabel4", "備考")}</label>
              <textarea value={note} onChange={e => setNote(e.target.value)} maxLength={1000} rows={3}
                className="w-full border border-slate-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-300 resize-none"
                placeholder={tr("ncRecordPage.notePlaceholder2", "問題点・注意事項・特記事項")} />
              <div className="text-right text-xs text-slate-400 mt-1">{note.length} / 1000</div>
            </div>

            {/* ボタン */}
            <div className="flex gap-3">
              <button onClick={handleSave} disabled={saving}
                className="flex-1 py-3 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-40 text-white font-bold text-sm transition-colors">
                {saving ? tr("ncRecordPage.savingLabel2", "保存中...") : editRecordId ? tr("ncRecordPage.updateSaveButton2", "✓ 更新（保存）") : tr("ncRecordPage.completeRegisterButton2", "✓ 作業完了（登録）")}
              </button>
              <button onClick={() => { resetForm(nc); if (!editRecordId) endSession(); router.push(`/nc/${ncId}`); }}
                className="px-6 py-3 rounded-xl border border-slate-300 text-slate-600 font-bold text-sm hover:bg-slate-50 transition-colors">
                {tr("ncRecordPage.cancelButton3", "✕ キャンセル")}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 認証モーダル */}
      {showAuth && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
            <div className="bg-slate-800 px-5 py-4">
              <h2 className="text-white font-bold">{tr("ncRecordPage.authModalTitle", "⏱ 作業記録 — 担当者認証")}</h2>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <label className="text-xs font-bold text-slate-500 block mb-2">{tr("ncRecordPage.selectOperatorLabel", "担当者を選択")}</label>
                <div className="grid grid-cols-3 gap-2 max-h-40 overflow-y-auto">
                  {authUsers.map(u => (
                    <button key={u.id} type="button" onClick={() => { setSelOpId(u.id); setAuthError(""); }}
                      className={`py-2 px-1 rounded-lg text-xs font-bold border transition-colors ${selOpId === u.id ? "bg-sky-600 text-white border-sky-600" : "bg-white text-slate-700 border-slate-200 hover:border-sky-400"}`}>
                      {u.name}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-xs font-bold text-slate-500 block mb-1">{tr("ncRecordPage.passwordLabel", "パスワード")}</label>
                <input type="password" value={password} onChange={e => setPassword(e.target.value)}
                  onKeyDown={e => e.key === "Enter" && handleAuth()}
                  className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400" />
              </div>
              {authError && <p className="text-red-600 text-sm bg-red-50 rounded px-3 py-2">{authError}</p>}
              <div className="flex gap-3">
                <button onClick={() => { setShowAuth(false); setPassword(""); setAuthError(""); }}
                  className="flex-1 py-2 rounded-lg border border-slate-300 text-slate-600 text-sm font-medium">{tr("ncRecordPage.cancelButton4", "キャンセル")}</button>
                <button onClick={handleAuth} disabled={authLoading || !selOpId || !password}
                  className="flex-1 py-2 rounded-lg bg-sky-600 text-white text-sm font-bold disabled:opacity-40">
                  {authLoading ? tr("ncRecordPage.authenticatingLabel", "認証中...") : tr("ncRecordPage.confirmAndStartButton", "確認して開始")}
                </button>
              </div>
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
  </div>
  );
}

export default function RecordPage() {
  const { t: tr } = useLanguage();
  return (
    <Suspense fallback={<div className="flex items-center justify-center h-screen text-slate-400">{tr("ncRecordPage.loadingEllipsis5","読み込み中…")}</div>}>
      <RecordPageInner />
    </Suspense>
  );
}
