"use client";
import { machineLabel, MachineLabel } from "@/lib/machineLabel";
import { CompanyBrandTag } from "@/components/CompanyBrandTag";
import React, { useState, useEffect, useRef, useCallback, Suspense } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { mcApi, machinesApi, usersApi, McDetail, McSetupSheetLog, McWorkRecord, Machine, UserInfo, CreateMcWorkRecordBody } from "@/lib/api";
import { StatusBadge } from "@/components/nc/StatusBadge";
import { useAuth } from "@/contexts/AuthContext";
import AuthModal from "@/components/auth/AuthModal";
import { calcKadouMinutes, fmtKadouMinutes } from "@/lib/kadouTime";
import { toJstDateString, toJstDateTimeString, toJstYearMonthDayTimeString } from "@/lib/dateUtils";
import { LostSheetPastItems } from "@/components/shared/LostSheetPastItems";
import { useLanguage } from "@/lib/i18n/LanguageContext";

// ── 共通コンポーネント ──────────────────────────────────────────
function NumInput({ value, onChange, min=0, max=999, className="" }: {
  value: number; onChange: (v: number) => void; min?: number; max?: number; className?: string;
}) {
  const nav = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const all = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
    const i = all.indexOf(e.currentTarget);
    const el2 = e.currentTarget;
    const lbl = el2.closest("div")?.querySelector("label")?.textContent?.trim().slice(0,15)
      ?? el2.closest("div")?.previousElementSibling?.textContent?.trim().slice(0,15)
      ?? el2.closest("[class*='grid']")?.querySelector("label")?.textContent?.trim().slice(0,15)
      ?? "NumInput";
    if (e.shiftKey) {
      if (i > 0) { console.log(`[RECORD][NumInput:${lbl}] Shift+Enter後退`, {from:i, to:i-1, value:e.currentTarget.value}); all[i-1].focus(); }
    } else {
      if (i < all.length-1) { console.log(`[RECORD][NumInput:${lbl}] Enter前進`, {from:i, to:i+1, value:e.currentTarget.value}); all[i+1].focus(); }
    }
  };
  return (
    <input type="number" min={min} max={max} value={value} data-fi="true"
      onChange={e => { const v=Math.max(min,Math.min(max,Number(e.target.value)||0)); console.log("[RECORD] NumInput変更",{value:v}); onChange(v); }}
      onFocus={e => e.target.select()}
      onKeyDown={nav}
      className={`border border-slate-200 rounded px-2 py-1.5 text-sm text-center w-16 focus:outline-none focus:ring-2 focus:ring-teal-400 ${className}`}
    />
  );
}

function TimeInput({ h, m, onH, onM }: { h:number; m:number; onH:(v:number)=>void; onM:(v:number)=>void }) {
  return (
    <div className="flex items-center gap-1">
      <NumInput value={h} onChange={onH} /><span className="text-xs text-slate-500">h</span>
      <NumInput value={m} onChange={onM} min={0} max={59} /><span className="text-xs text-slate-500">m</span>
    </div>
  );
}

// [担当者リスト] 選択肢に出すのは「有効かつMC/共通(BOTH)の担当者」だけ。
// 編集時(過去記録)は、その記録に登録済みの担当者に限り、無効/他システムでも表示する。
const isMcSelectable = (u: UserInfo) =>
  u.isActive !== false && (!u.systemType || u.systemType === "MC" || u.systemType === "BOTH");

// 複数選択（段取担当・量産作業者）
function MultiUserSelect({ users, selected, onChange, placeholder }: {
  users: UserInfo[]; selected: number[]; onChange: (ids: number[]) => void; placeholder?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);
  // [バグ修正] マウスで1回目にクリックすると onFocus で開いた直後に onClick のトグルで閉じていた。
  // マウス操作によるフォーカスでは開かず、クリックだけで開閉する(キーボードのTab移動では従来どおり開く)。
  const mouseDownRef = React.useRef(false);
  const visibleUsers = users.filter(u => isMcSelectable(u) || selected.includes(u.id));
  React.useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);
  const toggle = (id: number) => {
    const next = selected.includes(id) ? selected.filter(x=>x!==id) : [...selected, id];
    console.log("[RECORD] MultiUserSelect変更",{ids:next,names:next.map((i:number)=>users.find(u=>u.id===i)?.name??"").filter(Boolean)});
    onChange(next);
  };
  const names = selected.map(id => users.find(u=>u.id===id)?.name ?? "").filter(Boolean).join(" & ");
  const navKey = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const lbl = e.currentTarget.closest("div.relative")?.closest("div")?.querySelector("label")?.textContent?.trim().slice(0,15)
      ?? e.currentTarget.closest("div.relative")?.previousElementSibling?.textContent?.trim().slice(0,15)
      ?? placeholder ?? "MultiSelect";
    console.log(`[RECORD][MultiSelect:${lbl}] KeyDown`,{key:e.key,shift:e.shiftKey,open});
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        setOpen(false);
        const all = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
        const i = all.indexOf(e.currentTarget);
        if (i > 0) { console.log(`[RECORD][MultiSelect:${lbl}] Shift+Enter後退`); all[i-1].focus(); }
      } else {
        console.log(`[RECORD][MultiSelect:${lbl}] Enter→ドロップダウンTOGGLE`);
        setOpen(v => !v);
      }
    } else if (e.key === "Tab" && e.shiftKey) {
      setOpen(false);
      const all = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
      const i = all.indexOf(e.currentTarget);
      if (i > 0) { e.preventDefault(); console.log(`[RECORD][MultiSelect:${lbl}] Shift+Tab後退`); all[i-1].focus(); }
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      setOpen(true);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };
  const closeNav = (e: React.KeyboardEvent) => {
    if (e.key === "Tab" && !e.shiftKey) {
      setOpen(false);
      const btn = ref.current?.querySelector<HTMLElement>("button[data-fi]");
      if (btn) {
        const all = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
        const i = all.indexOf(btn);
        if (i < all.length-1) { e.preventDefault(); all[i+1].focus(); }
      }
    }
  };
  return (
    <div ref={ref} className="relative">
      <button type="button" data-fi="true"
        onMouseDown={() => { mouseDownRef.current = true; }}
        onClick={() => { mouseDownRef.current = false; setOpen(v=>!v); }}
        onFocus={e => {
          if (mouseDownRef.current) return;
          setOpen(true);
          const lbl = e.currentTarget.closest("div.relative")?.closest("div")?.querySelector("label")?.textContent?.trim().slice(0,15) ?? placeholder ?? "MultiSelect";
          console.log(`[RECORD][MultiSelect:${lbl}] フォーカスIN→ドロップダウンOPEN`);
        }}
        onKeyDown={navKey}
        className="w-full text-left border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white hover:border-teal-400 focus:outline-none focus:ring-2 focus:ring-teal-400 min-h-[38px]">
        {names || <span className="text-slate-400">{placeholder}</span>}
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-slate-200 rounded-lg shadow-lg max-h-52 overflow-y-auto" onKeyDown={closeNav}>
          {visibleUsers.map(u => (
            <label key={u.id} className={`flex items-center gap-2 px-3 py-1.5 text-sm ${u.isActive===false ? "opacity-60 hover:bg-slate-50 cursor-pointer" : "hover:bg-teal-50 cursor-pointer"}`}>
              <input type="checkbox" checked={selected.includes(u.id)} disabled={u.isActive===false && !selected.includes(u.id)} onChange={() => toggle(u.id)} className="accent-teal-600" />
              {u.name}{u.isActive===false && <span className="ml-1 text-[10px] text-slate-400">(無効)</span>}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

// 単一選択（チェック担当・プログラム担当）
function SingleUserSelect({ users, selected, onChange, placeholder }: {
  users: UserInfo[]; selected: number | null; onChange: (id: number | null) => void; placeholder?: string;
}) {
  const { t: tr } = useLanguage();
  const nav = (e: React.KeyboardEvent<HTMLSelectElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const el = e.currentTarget;
    const lbl = el.closest("div")?.querySelector("label")?.textContent?.trim().slice(0,15)
      ?? el.closest("div")?.previousElementSibling?.textContent?.trim().slice(0,15)
      ?? el.closest("[class*='grid']")?.querySelector("label")?.textContent?.trim().slice(0,15)
      ?? "Select";
    const all = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
    const i = all.indexOf(el);
    if (e.shiftKey) {
      if (i > 0) { console.log(`[RECORD][SingleSelect:${lbl}] Shift+Enter後退`, {from:i,to:i-1}); all[i-1].focus(); }
    } else {
      if (i < all.length-1) { console.log(`[RECORD][SingleSelect:${lbl}] Enter前進`, {from:i,to:i+1}); all[i+1].focus(); }
    }
  };
  return (
    <select value={selected ?? ""} data-fi="true"
      onChange={e => { const v=e.target.value?parseInt(e.target.value):null; console.log("[RECORD] SingleUserSelect変更",{id:v,name:e.target.options[e.target.selectedIndex]?.text}); onChange(v); }}
      onKeyDown={nav}
      className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400">
      <option value="">{placeholder ?? tr("mcRecordPage.selectPlaceholder", "— 選択 —")}</option>
      {users.filter(u => isMcSelectable(u) || u.id === selected).map(u => <option key={u.id} value={u.id} disabled={u.isActive===false && u.id !== selected}>{u.name}{u.isActive===false ? " (無効)" : ""}</option>)}
    </select>
  );
}

// ── カスタム日時入力（年→月→日→時→分 数値入力+Enter前進/Shift+Enter後退） ──
function DateTimeInput({ value, onChange, hasError, onAfterMi, label="日時" }: {
  value: string; onChange: (v: string) => void; hasError?: boolean; onAfterMi?: () => void; label?: string;
}) {
  const { t: tr } = useLanguage();
  const [y,  setY]  = React.useState("");
  const [mo, setMo] = React.useState("");
  const [d,  setD]  = React.useState("");
  const [h,  setH]  = React.useState("");
  const [mi, setMi] = React.useState("");

  const moRef = React.useRef<HTMLInputElement>(null);
  const dRef  = React.useRef<HTMLInputElement>(null);
  const hRef  = React.useRef<HTMLInputElement>(null);
  const miRef = React.useRef<HTMLInputElement>(null);

  // value→各stateへ同期（外部変更を反映）
  React.useEffect(() => {
    if (value && value.length >= 16) {
      setY(value.slice(0,4));
      setMo(String(parseInt(value.slice(5,7))));
      setD(String(parseInt(value.slice(8,10))));
      setH(String(parseInt(value.slice(11,13))));
      setMi(String(parseInt(value.slice(14,16))));
    } else { setY(""); setMo(""); setD(""); setH(""); setMi(""); }
  }, [value]);

  const emit = (ny: string, nmo: string, nd: string, nh: string, nmi: string) => {
    const yi=parseInt(ny), moi=parseInt(nmo), di=parseInt(nd), hi=parseInt(nh), mii=parseInt(nmi);
    if (yi>=1000&&yi<=9999&&moi>=1&&moi<=12&&di>=1&&hi>=0&&hi<=23&&mii>=0&&mii<=59) {
      const maxD=new Date(yi,moi,0).getDate();
      const safeD=Math.min(di,maxD);
      const p=(n:number,len=2)=>String(n).padStart(len,"0");
      const dtv=`${p(yi,4)}-${p(moi)}-${p(safeD)}T${p(hi)}:${p(mii)}`;
      console.log(`[RECORD][DTI:${label}] 値確定`, {value:dtv});
      onChange(dtv);
    }
  };

  // data-fi付き全要素を取得してFW/BW移動
  const moveFi = (el: HTMLElement, forward: boolean) => {
    const all = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
    const i = all.indexOf(el);
    const target = forward ? all[i+1] : all[i-1];
    if (target) {
      console.log(`[RECORD][DTI:${label}] フォーカス移動`, {from:el.getAttribute("placeholder")||el.tagName, to:target.getAttribute("placeholder")||target.tagName, direction:forward?"→":"←"});
      target.focus();
    }
  };

  const afterMi = onAfterMi ?? (() => { if (miRef.current) moveFi(miRef.current, true); });

  const ic = "border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-teal-400 bg-white text-center py-1.5 px-1";
  const ec = hasError ? " border-red-400 bg-red-50" : "";

  const mkKD = (
    placeholder: string,
    nextRef: React.RefObject<HTMLInputElement|null>|null,
    isLast=false
  ) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    console.log(`[RECORD][DTI:${label}][${placeholder}] KeyDown`, {key:e.key, shift:e.shiftKey, value:e.currentTarget.value});
    if (e.key==="Enter" && !e.shiftKey) {
      e.preventDefault();
      if (isLast) { afterMi(); }
      else if (nextRef?.current) {
        console.log(`[RECORD][DTI:${label}] Enter前進 ${placeholder}→${nextRef.current.getAttribute("placeholder")}`);
        nextRef.current.focus();
      }
    } else if ((e.key==="Enter"&&e.shiftKey)||(e.key==="Tab"&&e.shiftKey)) {
      e.preventDefault();
      moveFi(e.currentTarget, false);
    }
  };

  const mkCh = (
    placeholder: string,
    setter: (v:string)=>void,
    maxLen: number,
    nextRef: React.RefObject<HTMLInputElement|null>|null,
    onCommit: (v:string)=>void
  ) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const v=e.target.value.replace(/[^0-9]/g,"").slice(0,maxLen);
    setter(v);
    onCommit(v);
    console.log(`[RECORD][DTI:${label}][${placeholder}] 入力`, {value:v, len:v.length, maxLen});
    if (v.length>=maxLen && nextRef?.current) {
      console.log(`[RECORD][DTI:${label}] 桁数到達→自動前進 ${placeholder}→${nextRef.current.getAttribute("placeholder")}`);
      setTimeout(()=>nextRef.current?.focus(),0);
    }
  };

  const mkFocus = (placeholder: string) => (e: React.FocusEvent<HTMLInputElement>) => {
    e.target.select();
    console.log(`[RECORD][DTI:${label}][${placeholder}] フォーカスIN`, {currentValue:e.target.value});
  };

  const baseStyle = (maxLen:number) => ({ width: maxLen===4?"4rem":"3.2rem" } as React.CSSProperties);

  return (
    <div className={"flex items-center gap-1 flex-wrap" + (hasError?" rounded-lg ring-1 ring-red-400 p-0.5":"")}>
      <input type="text" inputMode="numeric" value={y} placeholder={tr("mcRecordPage.yearPlaceholder", "年")} data-fi="true"
        className={`${ic}${ec}`} style={baseStyle(4)}
        onFocus={mkFocus("年")}
        onChange={mkCh("年",setY,4,moRef,v=>emit(v,mo,d,h,mi))}
        onKeyDown={mkKD("年",moRef)} />
      <span className="text-xs text-slate-400">/</span>
      <input ref={moRef} type="text" inputMode="numeric" value={mo} placeholder={tr("mcRecordPage.monthPlaceholder", "月")} data-fi="true"
        className={`${ic}${ec}`} style={baseStyle(2)}
        onFocus={mkFocus("月")}
        onChange={mkCh("月",setMo,2,dRef,v=>emit(y,v,d,h,mi))}
        onKeyDown={mkKD("月",dRef)} />
      <span className="text-xs text-slate-400">/</span>
      <input ref={dRef} type="text" inputMode="numeric" value={d} placeholder={tr("mcRecordPage.dayPlaceholder", "日")} data-fi="true"
        className={`${ic}${ec}`} style={baseStyle(2)}
        onFocus={mkFocus("日")}
        onChange={mkCh("日",setD,2,hRef,v=>emit(y,mo,v,h,mi))}
        onKeyDown={mkKD("日",hRef)} />
      <span className="text-xs text-slate-400 ml-0.5"> </span>
      <input ref={hRef} type="text" inputMode="numeric" value={h} placeholder={tr("mcRecordPage.hourPlaceholder", "時")} data-fi="true"
        className={`${ic}${ec}`} style={baseStyle(2)}
        onFocus={mkFocus("時")}
        onChange={mkCh("時",setH,2,miRef,v=>emit(y,mo,d,v,mi))}
        onKeyDown={mkKD("時",miRef)} />
      <span className="text-xs text-slate-400">:</span>
      <input ref={miRef} type="text" inputMode="numeric" value={mi} placeholder={tr("mcRecordPage.minutePlaceholder", "分")} data-fi="true"
        className={`${ic}${ec}`} style={baseStyle(2)}
        onFocus={mkFocus("分")}
        onChange={mkCh("分",setMi,2,null,v=>emit(y,mo,d,h,v))}
        onKeyDown={mkKD("分",null,true)} />
      {/* カレンダーピッカー: SVGアイコンクリックで開く */}
      <label className="ml-1 cursor-pointer text-slate-400 hover:text-teal-600" title={tr("mcRecordPage.calendarSelectTitle", "カレンダーから選択")}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="inline-block align-middle">
          <rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        <input type="datetime-local" value={value} tabIndex={-1}
          onChange={e => { console.log(`[RECORD][DTI:${label}] カレンダー選択`,{value:e.target.value}); onChange(e.target.value); }}
          className="sr-only"
          style={{position:"absolute",opacity:0,width:0,height:0}} />
      </label>
    </div>
  );
}

function fmtDate(s: string | null) {
  if (!s) return "—";
  // [No.43] 段取シート一覧は年・時刻まで表示(過去記録と同じ YY/MM/DD HH:mm)
  return toJstYearMonthDayTimeString(s) ?? s;
}

// [No.39] 時間表記を 0h0m0s(小文字)に統一。辞書が旧形式 "{h}H {m}M" のままでも新形式で表示する。
function fillKadou(tpl: string, mins: number): string {
  return tpl.replace("{h}H {m}M", "{t}").replace("{t}", fmtKadouMinutes(mins))
    .replace("{h}", String(Math.floor(mins / 60))).replace("{m}", String(mins % 60));
}
// 時間表記は 0h0m0s(小文字・常に時分秒)に統一
function fmtSec(sec: number | null) {
  if (sec == null || sec < 0 || isNaN(sec)) return "—";
  const t = Math.round(sec);
  return `${Math.floor(t / 3600)}h${Math.floor((t % 3600) / 60)}m${t % 60}s`;
}
/** 時間集計に関わる入力値の組(過去記録の保存値を使うか判定するため) */
function timeInputKey(...v: Array<string | number>): string {
  return JSON.stringify(v);
}
function fmtMin(min: number | null) {
  if (min == null || min < 0 || isNaN(min)) return "—";
  return fmtSec(min * 60);
}
function fmtNow() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2,"0");
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function toLocalInput(dt: string | null): string {
  if (!dt) return "";
  try {
    const d = new Date(dt);
    const p = (n: number) => String(n).padStart(2,"0");
    return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch { return ""; }
}
function fmtElapsed(s: number) { return `${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`; }

// ─────────────────────────────────────────────────────────────────────
// 機械タイムカード参照モーダル
// ─────────────────────────────────────────────────────────────────────
interface TcRow {
  id: number | null;
  date: string;
  startTime: string;
  endTime: string;
  dirty: boolean;
  saving: boolean;
  /** [No.37] 営業日なのにタイムカード未作成(既定時間で稼働扱い・登録ボタン表示) */
  missing?: boolean;
}

/** [No.37] 期間内の休日一覧(取得失敗時は空=全日営業日扱い) */
async function fetchHolidaySet(dates: string[]): Promise<Set<string>> {
  if (dates.length === 0) return new Set();
  try {
    const res = await mcApi.timecardHolidays(dates[0], dates[dates.length - 1]);
    const arr: string[] = Array.isArray((res as any).data) ? (res as any).data : [];
    return new Set(arr);
  } catch { return new Set(); }
}
interface TimecardModalProps {
  open: boolean;
  onClose: () => void;
  machineCode: string;
  machineId: number;
  startedAt: string;
  checkedAt: string;
  finishedAt: string;
  token: string | null;
  onKadouChange: (setupKadouMin: number | null, machKadouMin: number | null) => void;
}
function TimecardModal({
  open, onClose, machineCode, machineId,
  startedAt, checkedAt, finishedAt, token, onKadouChange,
}: TimecardModalProps) {
  const { t: tr } = useLanguage();
  const [rows, setRows] = React.useState<TcRow[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [tcToast, setTcToast] = React.useState<string | null>(null);
  const showTcToast = (msg: string) => { setTcToast(msg); setTimeout(() => setTcToast(null), 3000); };

  const dateRange = React.useMemo((): string[] => {
    const ws = startedAt ? toJstDateString(startedAt) : null;
    const we = finishedAt ? toJstDateString(finishedAt) : checkedAt ? toJstDateString(checkedAt) : null;
    if (!ws) return [];
    const dates: string[] = [];
    const cur = new Date(ws + "T12:00:00");
    const end = new Date((we ?? ws) + "T12:00:00");
    while (cur <= end) {
      dates.push(toJstDateString(cur)!);
      cur.setDate(cur.getDate() + 1);
    }
    return dates;
  }, [startedAt, checkedAt, finishedAt]);

  // [v083] 稼働時間計算ロジックを共通化（apps/web/lib/kadouTime.ts に一本化）
  const calcKadou = React.useCallback((wsD: Date, weD: Date, tcRows: TcRow[]): number => {
    return calcKadouMinutes(wsD, weD, tcRows);
  }, []);

  const loadCards = React.useCallback(async () => {
    if (!open || dateRange.length === 0) return;
    setLoading(true);
    try {
      const newRows: TcRow[] = [];
      const holidays = await fetchHolidaySet(dateRange);
      for (const dt of dateRange) {
        const res = await mcApi.timecardsByDate(dt);
        const all: any[] = (res as any).data ?? [];
        // 機械コードは重複しうるため機械IDで照合
        const card = all.find((c: any) => machineId ? c.machine_id === machineId : c.machine?.machineCode === machineCode);
        if (card) {
          const fmtT = (s: string) => s && s.length >= 8 ? s.slice(0, 5) : "08:00";
          newRows.push({ id: card.id, date: dt,
            startTime: fmtT(card.start_time ?? ""),
            endTime:   fmtT(card.end_time   ?? ""),
            dirty: false, saving: false });
        } else if (holidays.has(dt)) {
          newRows.push({ id: null, date: dt, startTime: "08:00", endTime: "17:00", dirty: false, saving: false });
        } else {
          // [No.37] 営業日なのに未作成 → 休日扱いにせず既定時間で稼働に含め、登録できるようにする
          newRows.push({ id: null, date: dt, startTime: "08:00", endTime: "17:00", dirty: true, saving: false, missing: true });
        }
      }
      setRows(newRows);
    } catch { showTcToast(tr("mcRecordPage.tcFetchFailed","タイムカード取得失敗")); }
    finally  { setLoading(false); }
  }, [open, dateRange, machineCode]);

  React.useEffect(() => { loadCards(); }, [loadCards]);

  React.useEffect(() => {
    if (rows.length === 0) return;
    const ws = startedAt  ? new Date(startedAt)  : null;
    const ck = checkedAt  ? new Date(checkedAt)  : null;
    const we = finishedAt ? new Date(finishedAt) : null;
    onKadouChange(
      ws && ck ? calcKadou(ws, ck, rows) : null,
      ck && we ? calcKadou(ck, we, rows) : null,
    );
  }, [rows, startedAt, checkedAt, finishedAt, calcKadou, onKadouChange]);

  const updateField = (idx: number, field: "startTime" | "endTime", val: string) =>
    setRows(prev => prev.map((r, i) => i === idx ? { ...r, [field]: val, dirty: true } : r));

  const handleSave = async (idx: number) => {
    const row = rows[idx];
    if (!token) { showTcToast(tr("mcRecordPage.tcAuthRequired","認証が必要です")); return; }
    setRows(prev => prev.map((r, i) => i === idx ? { ...r, saving: true } : r));
    try {
      if (row.id !== null) {
        await mcApi.updateTimecard(row.id, { start_time: row.startTime + ":00", end_time: row.endTime + ":00" }, token);
        setRows(prev => prev.map((r, i) => i === idx ? { ...r, dirty: false, saving: false } : r));
        showTcToast(tr("mcRecordPage.tcUpdatedMsg","更新しました: {date}").replace("{date}", row.date));
      } else {
        const res = await mcApi.createTimecard({ machine_id: machineId, work_date: row.date,
          start_time: row.startTime + ":00", end_time: row.endTime + ":00" }, token);
        const newId: number = (res as any).data?.id ?? (res as any).id ?? -1;
        setRows(prev => prev.map((r, i) => i === idx ? { ...r, id: newId, dirty: false, saving: false, missing: false } : r));
        showTcToast(tr("mcRecordPage.tcCreatedMsg","登録しました: {date}").replace("{date}", row.date));
      }
    } catch {
      setRows(prev => prev.map((r, i) => i === idx ? { ...r, saving: false } : r));
      showTcToast(tr("mcRecordPage.tcSaveFailed","保存失敗"));
    }
  };

  const fmtK = (min: number) => fmtKadouMinutes(min);
  const summaryK = (wsStr: string, weStr: string): string => {
    if (!wsStr || !weStr || rows.length === 0) return "—";
    const w = new Date(wsStr), e = new Date(weStr);
    if (isNaN(w.getTime()) || isNaN(e.getTime())) return "—";
    return fmtK(calcKadou(w, e, rows));
  };
  const dayK = (row: TcRow): string => {
    if (row.id === null && !row.dirty) return "—";
    const w = startedAt  ? new Date(startedAt)  : new Date(row.date + "T00:00:00");
    const e = finishedAt ? new Date(finishedAt) : (checkedAt ? new Date(checkedAt) : new Date(row.date + "T23:59:59"));
    const m = calcKadou(w, e, [row]);
    return m > 0 ? fmtK(m) : "—";
  };
  // [No.37] その日のタイムカード全体(出勤〜退勤、昼休み控除)の稼働。作業範囲で切れている日は併記して誤解を防ぐ
  const dayFullK = (row: TcRow): string => {
    if (row.id === null && !row.dirty) return "—";
    const m = calcKadou(new Date(row.date + "T00:00:00"), new Date(row.date + "T23:59:59"), [row]);
    return m > 0 ? fmtK(m) : "—";
  };

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl mx-4 flex flex-col max-h-[85vh]">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 shrink-0">
          <div>
            <h2 className="text-sm font-bold text-slate-800">{tr("mcRecordPage.tcModalTitle", "📅 機械タイムカード参照 — {code}").replace("{code}", machineCode)}</h2>
            <p className="text-[11px] text-slate-400 mt-0.5">{tr("mcRecordPage.tcModalDesc", "タイムカードを確認・編集できます。更新すると稼働時間に即反映されます。")}</p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 text-lg font-bold px-2">&#10005;</button>
        </div>
        <div className="grid grid-cols-3 gap-3 px-5 py-3 bg-slate-50 border-b border-slate-100 shrink-0">
          <div className="text-center text-xs font-bold">
            <p className="text-slate-400 mb-0.5">{tr("mcRecordPage.setupKadouLabel", "段取稼働")}</p>
            <p className="text-blue-700 text-sm">{summaryK(startedAt, checkedAt || finishedAt)}</p>
          </div>
          <div className="text-center text-xs font-bold">
            <p className="text-slate-400 mb-0.5">{tr("mcRecordPage.prodKadouLabel", "量産稼働")}</p>
            <p className="text-green-700 text-sm">{checkedAt ? summaryK(checkedAt, finishedAt) : "—"}</p>
          </div>
          <div className="text-center text-xs font-bold">
            <p className="text-slate-400 mb-0.5">{tr("mcRecordPage.totalKadouLabel", "総稼働")}</p>
            <p className="text-teal-700 text-sm">{summaryK(startedAt, finishedAt || checkedAt)}</p>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-3">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-slate-400 text-sm">{tr("mcRecordPage.tcLoading", "読み込み中...")}</div>
          ) : (
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-slate-200">
                  <th className="pb-2 text-left font-bold text-slate-500 w-24">{tr("mcRecordPage.colDate", "日付")}</th>
                  <th className="pb-2 text-left font-bold text-slate-500 w-20">{tr("mcRecordPage.colStart", "開始")}</th>
                  <th className="pb-2 text-left font-bold text-slate-500 w-20">{tr("mcRecordPage.colEnd", "終了")}</th>
                  <th className="pb-2 text-center font-bold text-slate-500 w-28">{tr("mcRecordPage.colKadouTime", "稼働時間（作業範囲内）")}</th>
                  <th className="pb-2 text-center font-bold text-slate-500 w-14">{tr("mcRecordPage.colOperation", "操作")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, idx) => {
                  const isHoliday = row.id === null && !row.dirty;
                  const kStr = dayK(row);
                  const fullStr = dayFullK(row);
                  return (
                    <tr key={row.date} className={"border-b border-slate-100 " + (isHoliday ? "bg-slate-50/60" : row.missing ? "bg-amber-50/60" : "")}>
                      <td className="py-2 font-mono text-slate-700">
                        {row.date.slice(5)}
                        {row.missing && <span className="block text-[10px] text-amber-700 font-sans font-bold">{tr("mcRecordPage.tcMissingLabel", "未登録（既定時間で計算）")}</span>}
                      </td>
                      <td className="py-2">
                        {isHoliday
                          ? <span className="text-slate-400 text-[11px]">{tr("mcRecordPage.holidayLabel", "― 休日 ―")}</span>
                          : <input type="time" value={row.startTime} onChange={e => updateField(idx,"startTime",e.target.value)}
                              className="border border-slate-200 rounded px-1.5 py-0.5 text-xs focus:outline-none focus:ring-1 focus:ring-teal-400" />}
                      </td>
                      <td className="py-2">
                        {!isHoliday && <input type="time" value={row.endTime} onChange={e => updateField(idx,"endTime",e.target.value)}
                          className="border border-slate-200 rounded px-1.5 py-0.5 text-xs focus:outline-none focus:ring-1 focus:ring-teal-400" />}
                      </td>
                      <td className="py-2 text-center">
                        <span className={"font-bold " + (kStr !== "—" ? "text-teal-700" : "text-slate-400")}>{kStr}</span>
                        {fullStr !== "—" && fullStr !== kStr && (
                          <span className="block text-[10px] text-slate-400">{tr("mcRecordPage.tcFullDayLabel", "終日 {t}").replace("{t}", fullStr)}</span>
                        )}
                      </td>
                      <td className="py-2 text-center">
                        {row.dirty && (
                          <button onClick={() => handleSave(idx)} disabled={row.saving}
                            className="text-[11px] px-2.5 py-1 bg-teal-600 hover:bg-teal-700 text-white rounded-lg font-bold disabled:opacity-50 transition-colors whitespace-nowrap">
                            {row.saving ? "..." : row.id === null ? tr("mcRecordPage.tcRegister", "登録") : tr("mcRecordPage.tcUpdate", "更新")}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <div className="flex items-center justify-between px-5 py-3 border-t border-slate-100 shrink-0">
          <p className="text-[10px] text-slate-400">{tr("mcRecordPage.tcFooterNote", "※ 稼働時間 = タイムカードと作業範囲（段取開始〜加工終了）の重なり。12:00-13:00は自動控除。未登録の営業日は既定時間で計算")}</p>
          <button onClick={onClose} className="ml-3 shrink-0 whitespace-nowrap px-4 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-bold rounded-lg transition-colors">{tr("mcRecordPage.close", "閉じる")}</button>
        </div>
        {tcToast && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 bg-slate-800 text-white text-xs px-4 py-2 rounded-full shadow-lg whitespace-nowrap">{tcToast}</div>
        )}
      </div>
    </div>
  );
}

function McRecordPageInner() {
  const { t: tr } = useLanguage();
  const { mc_id } = useParams<{ mc_id: string }>();
  const mcId = parseInt(mc_id);
  const router = useRouter();
  const searchParams = useSearchParams();

  // sbMode
  const [sbMode, setSbMode] = React.useState(false);
  const [sbSheetLogId, setSbSheetLogId] = React.useState<number>(0);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const v = sessionStorage.getItem("sb_next_record");
    if (v && parseInt(v) === mcId) {
      setSbMode(true);
      const lid = sessionStorage.getItem("sb_sheet_log_id");
      if (lid) setSbSheetLogId(parseInt(lid));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { operator, isAuthenticated, token, logout, isSessionForMc } = useAuth();

  // -- 別mc_id向けセッションが残っていれば強制ログアウト --
  React.useLayoutEffect(() => {
    if (isAuthenticated && !isSessionForMc(mcId)) {
      console.warn("[MC-RECORD] 認証セッションが別のmc_id向けのため強制ログアウト", { mcId });
      logout();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcId, isAuthenticated]);

  // ── 離脱警告（sbMode=STEP2作業中） ─────────────────────────
  React.useEffect(() => {
    if (!sbMode && !isAuthenticated) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "作業が完了していません。このページを離れますか？";
      return e.returnValue;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [sbMode, isAuthenticated]);

  // -- ページ離脱時（アンマウント）に確実にセッションをクリア --
  React.useLayoutEffect(() => {
    return () => {
      logout();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [authOpen, setAuthOpen] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const [detail, setDetail] = useState<McDetail | null>(null);
  const [setupSheets, setSetupSheets] = useState<McSetupSheetLog[]>([]);
  const [lostSheets, setLostSheets] = useState<McSetupSheetLog[]>([]);
  const [selectedSheet, setSelectedSheet] = useState<McSetupSheetLog | null>(null);
  const [records, setRecords] = useState<McWorkRecord[]>([]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [editRecordId, setEditRecordId] = useState<number | null>(null);
  // [No.82] 新規の作業記録は段取シートを選んだとき(段取シートバック含む)だけ入力できる。過去記録の参照・修正はこれまでどおり
  const noSheetLock = !sbMode && editRecordId === null && !selectedSheet;
  // 今回使用機械を手動変更したか(自動設定で上書きしないため)/フォームリセット通知
  const machineTouchedRef = useRef(false);
  const [formResetSeq, setFormResetSeq] = useState(0);
  // [二重登録防止] state(saving)は再描画まで反映されないため、連続クリックを確実に遮断する同期ロック
  const submitLockRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [timeValidErr, setTimeValidErr] = useState<{ field: "checked" | "finished"; key: string; fallback: string } | null>(null);
  const [tcWarnMsg, setTcWarnMsg] = useState<string | null>(null);
  const [tcModalOpen, setTcModalOpen] = useState(false);
  const [setupKadouMin, setSetupKadouMin] = useState<number | null>(null);
  const [machKadouMin,  setMachKadouMin]  = useState<number | null>(null);
  // [過去記録の時間表示] 過去記録を開いたときは保存されている段取/加工/総時間をそのまま表示する。
  // 従来は開くたびに段取開始〜加工終了の日時の差(昼休みのみ控除)から計算し直していたため、
  // 旧システムの値(例 加工 14H15M)が 27h0m 等に化けていた。
  // 時間に関わる入力(日時・中断・h/m・入力モード)を変更したときだけ再計算に切り替える。
  const [storedTimes, setStoredTimes] = useState<{ key: string; setupMin: number | null; machMin: number | null; totalMin: number | null } | null>(null);

  // ── 入力mode ──────────────────────────────────
  const [timeMode, setTimeMode] = useState<"hm" | "datetime">("datetime");

  // ── フォーム state ────────────────────────────
  const [machineId, setMachineId] = useState<string>("");
  const [cycleH, setCycleH] = useState(0);
  const [cycleM, setCycleM] = useState(0);
  const [cycleS, setCycleS] = useState(0);
  const [cyclePcs, setCyclePcs] = useState("");

  // 段取グループ
  const [setupOps, setSetupOps] = useState<number[]>([]);
  const [startedAt, setStartedAt] = useState(""); // 段取開始
  const [checkedAt, setCheckedAt] = useState(""); // 段取終了(ﾁｪｯｸTime)
  const [checkMan, setCheckMan] = useState<number | null>(null); // ﾁｪｯｸMan
  const [dStopH, setDStopH] = useState(0);
  const [dStopM, setDStopM] = useState(0);
  const [setupQty, setSetupQty] = useState("");
  // h/m直接入力用
  const [setupH, setSetupH] = useState(0);
  const [setupMm, setSetupMm] = useState(0);
  const [setupInterruption, setSetupInterruption] = useState(0);

  // 量産グループ
  const [prodOps, setProdOps] = useState<number[]>([]);
  const [finishedAt, setFinishedAt] = useState(""); // 加工終了
  const [yStopH, setYStopH] = useState(0);
  const [yStopM, setYStopM] = useState(0);
  const [quantity, setQuantity] = useState("");
  // h/m直接入力用
  const [machH, setMachH] = useState(0);
  const [machMm, setMachMm] = useState(0);
  const [machInterruption, setMachInterruption] = useState(0);

  // プログラム
  const [prgMan, setPrgMan] = useState<number | null>(null);
  const [prgTimeH, setPrgTimeH] = useState(0);
  const [prgTimeM, setPrgTimeM] = useState(0);
  const [prgPlas, setPrgPlas] = useState("");

  const [note, setNote] = useState("");

  const showToast = (msg: string) => { setToast(msg); setTimeout(() => setToast(null), 3000); };

  useEffect(() => {
    mcApi.findOne(mcId).then(r => {
      const d = (r as any).data ?? (r as any);
      console.log("[RECORD] 初期データ取得", JSON.stringify({id:d?.id,mcid:d?.mcid,part:d?.part,machine:d?.machine,cycleTimeSec:d?.cycleTimeSec,machiningQty:d?.machiningQty},null,2));
      setDetail(d);
      // 機械の初期値は下の自動解決effect(段取シートの印刷機械 → 登録機械の順)で決める
      if (d?.cycleTimeSec != null && d.cycleTimeSec > 0) {
        setCycleH(Math.floor(d.cycleTimeSec / 3600));
        setCycleM(Math.floor((d.cycleTimeSec % 3600) / 60));
        setCycleS(d.cycleTimeSec % 60);
      }
      if (d?.machiningQty != null && d.machiningQty > 0) {
        setCyclePcs(String(d.machiningQty));
      }
    }).catch(() => {});
    mcApi.setupSheetLogs(mcId).then(r => {
      // [バグ修正] 行方不明/回収済み処理(is_lost)されたシートも除外する。
      const all = ((r as any).data ?? []) as McSetupSheetLog[];
      const sheets = all.filter((s: McSetupSheetLog) => !s.work_collected && !(s as any).is_lost);
      // [No.50] 作業記録なしで回収済みにした段取シートは過去記録に表示する
      setLostSheets(all.filter(s => s.is_lost));
      setSetupSheets(sheets);
      if (sheets.length > 0) setSelectedSheet(sheets[0]);
    }).catch(() => {});
    mcApi.workRecords(mcId).then(r => { const recs=(r as any).data??[]; setRecords(recs); console.log("[RECORD] 作業記録一覧取得",{count:recs.length,latest:recs[0]}); }).catch(() => {});
    machinesApi.list("MC", true).then(r => setMachines((r as any).data ?? [])).catch(() => {});
    usersApi.list(undefined, undefined, true).then(r => setUsers((r as any).data ?? [])).catch(() => {});
  }, [mcId]);

  // [段取シートバック] STEP2では回収対象(sb_sheet_log_id)の段取シートを選択する
  useEffect(() => {
    if (!sbMode || !sbSheetLogId || setupSheets.length === 0) return;
    const target = setupSheets.find(s => s.id === sbSheetLogId);
    if (target) setSelectedSheet(target);
  }, [sbMode, sbSheetLogId, setupSheets]);

  // [バグ修正] 今回使用機械の自動解決。
  // 従来は詳細の登録機械を先に仮セットしていたため、段取シート印刷時に入力した機械が反映されなかった。
  // 新規入力時は「選択中の段取シートの印刷機械」→「登録機械」の順で決める。
  // 手動で機械を変更した後と、過去記録の編集中は上書きしない。
  useEffect(() => {
    if (!machines.length) return;
    if (editRecordId != null) return;
    if (machineTouchedRef.current) return;
    let found: Machine | undefined;
    if (selectedSheet) {
      const mid: number | null = selectedSheet.machine_id_log ?? null;
      const mcode: string | null = (selectedSheet as any).machine_code ?? null;
      if (mid) found = machines.find(m => m.id === mid);
      if (!found && mcode) found = machines.find(m => m.machineCode === mcode);
    }
    if (!found && detail?.machine?.machineCode) {
      // 機械コードは重複しうるため登録機械の id で照合(id が無い場合だけコード)
      const dmid = (detail.machine as any).id;
      found = dmid != null
        ? machines.find(m => m.id === dmid && m.isActive !== false)
        : machines.find(m => m.machineCode === detail.machine!.machineCode && m.isActive !== false);
    }
    const next = found ? String(found.id) : "";
    if (next !== machineId) {
      console.log("[RECORD] 今回使用機械を自動設定", { sheetId: selectedSheet?.id ?? null, machine: found?.machineCode ?? null });
      setMachineId(next);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machines, selectedSheet, detail, editRecordId, formResetSeq]);

  // タイムカードバックグラウンド取得 & kadouMin自動計算
  const fetchKadouFromTimecards = React.useCallback(async (sa: string, ca: string, fa: string, mId: number | string) => {
    if (!sa) return;
    const ws = toJstDateString(sa)!;
    const we = fa ? toJstDateString(fa)! : ca ? toJstDateString(ca)! : ws;
    const dates: string[] = [];
    const cur = new Date(ws + "T12:00:00");
    const end = new Date(we + "T12:00:00");
    while (cur <= end) { dates.push(toJstDateString(cur)!); cur.setDate(cur.getDate() + 1); }
    if (dates.length === 0) return;

    // machineCodeを特定
    // ★[v067] machineId state は常に文字列型のため typeof での判定は無効。
    //    数値としてパースできる場合は machines一覧からmachineCodeを正しく引き当てる。
    const mIdNum = typeof mId === "number" ? mId : parseInt(String(mId), 10);
    const mCode = !isNaN(mIdNum)
      ? (machines.find(m => m.id === mIdNum)?.machineCode ?? "")
      : String(mId);
    if (!mCode) return;

    try {
      const rows: Array<{id:number|null,date:string,startTime:string,endTime:string,dirty?:boolean}> = [];
      const holidays = await fetchHolidaySet(dates);
      for (const dt of dates) {
        const res = await mcApi.timecardsByDate(dt);
        const all: any[] = (res as any).data ?? [];
        // 機械コードは重複しうるため機械IDで照合
        const card = all.find((c: any) => !isNaN(mIdNum) ? c.machine_id === mIdNum : c.machine?.machineCode === mCode);
        const fmtT = (s: string) => s && s.length >= 8 ? s.slice(0, 5) : "08:00";
        if (card) rows.push({ id: card.id, date: dt, startTime: fmtT(card.start_time ?? ""), endTime: fmtT(card.end_time ?? "") });
        else if (holidays.has(dt)) rows.push({ id: null, date: dt, startTime: "08:00", endTime: "17:00" });
        // [No.37] 営業日なのに未作成の日は休日扱い(稼働0)にせず既定時間で計算する(モーダルと同じ判定)
        else rows.push({ id: null, date: dt, startTime: "08:00", endTime: "17:00", dirty: true });
      }

      // [v083] 稼働時間計算ロジックを共通化（apps/web/lib/kadouTime.ts に一本化）
      const calcK = (wsD: Date, weD: Date): number => calcKadouMinutes(wsD, weD, rows);

      const wsD = new Date(sa), ckD = ca ? new Date(ca) : null, weD = fa ? new Date(fa) : null;
      // タイムカード取得完了: 休日=id null=稼働0として計算済み。必ず値をセット（フォールバック計算を使わない）
      const sk = ckD ? calcK(wsD, ckD) : null;
      const mk = ckD && weD ? calcK(ckD, weD) : null;
      console.log("[RECORD] タイムカードBG取得完了", { setupKadouMin: sk, machKadouMin: mk, dates });
      setSetupKadouMin(sk ?? 0);
      setMachKadouMin(mk ?? 0);
    } catch (e) {
      console.log("[RECORD] タイムカードBG取得失敗", e);
    }
  }, [machines]);

  useEffect(() => {
    if (isAuthenticated) {
      timerRef.current = setInterval(() => setElapsed(s => s + 1), 1000);
      // 認証直後に段取開始の年inputへ自動フォーカス
      setTimeout(() => {
        (document.querySelector("#dti-started input[placeholder='年']") as HTMLElement|null)?.focus();
      }, 100);
      // タイムカードをバックグラウンド取得
      if (startedAt) fetchKadouFromTimecards(startedAt, checkedAt, finishedAt, machineId);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
      setElapsed(0);
      setSetupKadouMin(null);
      setMachKadouMin(null);
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [isAuthenticated]);

  // ── [v065] タイムカード自動反映: 日時/機械が変わるたびに自動的に再計算する(MC) ──
  useEffect(() => {
    if (!isAuthenticated || !startedAt) return;
    const t = setTimeout(() => {
      fetchKadouFromTimecards(startedAt, checkedAt, finishedAt, machineId);
    }, 500);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startedAt, checkedAt, finishedAt, machineId, isAuthenticated]);

  // ── Enter/Shift+EnterでFW/BW移動（data-fi属性付き要素が対象） ──
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Enter") return;
      const el = e.target as HTMLElement;
      if (el.tagName === "TEXTAREA" || el.tagName === "BUTTON") return;
      if (!el.hasAttribute("data-fi")) return;
      if (el.closest("[data-dti]")) return;
      e.preventDefault();
      const allFi = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
      const idx = allFi.indexOf(el);
      if (e.shiftKey) {
        if (idx > 0) allFi[idx - 1].focus();
      } else {
        if (idx >= 0 && idx < allFi.length - 1) allFi[idx + 1].focus();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  // 機械選択時にサイクルタイム自動セット
  useEffect(() => {
    if (!detail || !machineId) return;
    // 過去記録の編集中は記録に保存されているサイクルタイムを上書きしない
    if (editRecordId != null) return;
    const sel = machines.find(m => String(m.id) === machineId);
    if (sel && detail.machine && ((detail.machine as any).id != null ? sel.id === (detail.machine as any).id : sel.machineCode === detail.machine.machineCode)) {
      const sec = detail.cycleTimeSec ?? 0;
      if (sec) {
        setCycleH(Math.floor(sec / 3600));
        setCycleM(Math.floor((sec % 3600) / 60));
        setCycleS(sec % 60);
        setCyclePcs(String(detail.machiningQty ?? "1"));
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId]);

  const resetForm = () => {
    setEditRecordId(null);
    machineTouchedRef.current = false;
    setFormResetSeq(s => s + 1);
    setMachineId(""); setCycleH(0); setCycleM(0); setCycleS(0); setCyclePcs("");
    setSetupOps([]); setStartedAt(""); setCheckedAt(""); setCheckMan(null);
    setDStopH(0); setDStopM(0); setSetupQty("");
    setSetupH(0); setSetupMm(0); setSetupInterruption(0);
    setProdOps([]); setFinishedAt("");
    setYStopH(0); setYStopM(0); setQuantity("");
    setMachH(0); setMachMm(0); setMachInterruption(0);
    setPrgMan(null); setPrgTimeH(0); setPrgTimeM(0); setPrgPlas("");
    setNote(""); setSaveError(null);
    setStoredTimes(null);
  };

  const loadRecord = (r: McWorkRecord) => {
    setEditRecordId(r.id);
    // [バグ修正] 無条件に空へリセットしていたため、DBには保存されている
    // machine_id が過去記録読込時に復元表示されなかった。
    setMachineId(r.machine_id != null ? String(r.machine_id) : "");
    const cSec = r.cycle_time_sec ?? 0;
    setCycleH(Math.floor(cSec / 3600)); setCycleM(Math.floor((cSec % 3600) / 60)); setCycleS(cSec % 60);
    // [バグ修正] 個/1サイクルを空にしていたため、過去記録でサイクルタイム/1Pが表示されなかった
    setCyclePcs(r.cycle_pcs ? String(r.cycle_pcs) : "");
    setSetupOps((r.setup_operator_ids ?? []) as number[]);
    setStartedAt(toLocalInput(r.started_at));
    setCheckedAt(toLocalInput(r.checked_at));
    setCheckMan(r.check_operator_id ?? null);
    const dstop = r.interrupt_setup_min ?? 0;
    setDStopH(Math.floor(dstop / 60)); setDStopM(dstop % 60);
    setSetupQty(r.setup_work_count ? String(r.setup_work_count) : "");
    const sMin = r.setup_time_min ?? 0;
    setSetupH(Math.floor(sMin / 60)); setSetupMm(sMin % 60); setSetupInterruption(0);
    setProdOps((r.production_operator_ids ?? []) as number[]);
    setFinishedAt(toLocalInput(r.finished_at));
    const ystop = r.interrupt_work_min ?? 0;
    setYStopH(Math.floor(ystop / 60)); setYStopM(ystop % 60);
    setQuantity(r.quantity ? String(r.quantity) : "");
    const mMin = r.machining_time_min ?? 0;
    setMachH(Math.floor(mMin / 60)); setMachMm(mMin % 60); setMachInterruption(0);
    // [バグ修正] prg_manはDBに氏名の文字列で保存されているため、
    // usersリストから名前が一致するユーザーIDを逆引きして復元する。
    // 無条件にnullへリセットしていたため復元表示されていなかった。
    setPrgMan(r.prg_man ? (users.find(u => u.name === r.prg_man)?.id ?? null) : null);
    const pt = (r as any).prg_time_min ?? 0;
    setPrgTimeH(Math.floor(pt / 60)); setPrgTimeM(pt % 60);
    setPrgPlas((r as any).prg_plas ?? "");
    setNote(r.note ?? "");
    // 日時入力データがあればdatetime modeに切り替え
    const mode: "hm" | "datetime" = (r.started_at || r.finished_at) ? "datetime" : "hm";
    setTimeMode(mode);
    // 保存されている時間をそのまま表示する(時間に関わる入力を変えるまで)
    const hasStored = r.setup_time_min != null || r.machining_time_min != null || r.total_time_min != null;
    setStoredTimes(hasStored ? {
      key: timeInputKey(mode, toLocalInput(r.started_at), toLocalInput(r.checked_at), toLocalInput(r.finished_at),
                        Math.floor(dstop / 60), dstop % 60, Math.floor(ystop / 60), ystop % 60,
                        Math.floor(sMin / 60), sMin % 60, Math.floor(mMin / 60), mMin % 60),
      setupMin: r.setup_time_min ?? null,
      machMin:  r.machining_time_min ?? null,
      totalMin: r.total_time_min ?? (r.setup_time_min != null || r.machining_time_min != null
        ? (r.setup_time_min ?? 0) + (r.machining_time_min ?? 0) : null),
    } : null);
  };

  // ── VBA W_TIME準拠の時間自動計算 ──────────────────────────────
  const calcTimes = useCallback(() => {
    // 共通: サイクルタイム/1P（常に計算可能）
    const cycSec2 = cycleH * 3600 + cycleM * 60 + cycleS;
    const cycPcs2 = parseInt(cyclePcs)||0;
    const cyclePerPSec = cycSec2 > 0 && cycPcs2 > 0 ? cycSec2 / cycPcs2 : null;

    const qtyN     = parseInt(quantity)||0;
    const setupQtyN = parseInt(setupQty)||0;
    // 加工時間/1P の分母: ワーク数 - 段取良品数 (同じ場合はワーク数)
    // [バグ修正] 同じ場合の分母が「ワーク数+段取良品数」になっていたため、加工時間/1P が旧の半分になっていた
    //   (旧データの加工時間/1Pは 全良品数=段取良品数 のとき 全良品数 で割った値)
    const machQtyBase = qtyN > 0 && qtyN !== setupQtyN ? Math.max(1, qtyN - setupQtyN) : Math.max(1, qtyN);

    // 過去記録を開いた直後(時間に関わる入力が未変更)は保存値をそのまま使う
    if (storedTimes && storedTimes.key === timeInputKey(timeMode, startedAt, checkedAt, finishedAt,
          dStopH, dStopM, yStopH, yStopM, setupH, setupMm, machH, machMm)) {
      const { setupMin, machMin, totalMin } = storedTimes;
      return {
        setupMin, machMin, totalMin, cyclePerPSec,
        machPerPSec:  machMin != null && machMin > 0 && qtyN > 0 ? Math.round(machMin / machQtyBase * 60) : null,
        totalPerPSec: totalMin != null && totalMin > 0 && qtyN > 0 ? Math.round(totalMin / qtyN * 60) : null,
      };
    }

    if (timeMode === "hm") {
      const setupMin = setupH * 60 + setupMm;
      const machMin  = machH * 60 + machMm;
      const totalMin = setupMin + machMin;
      // h/m入力では setupMin/machMin が直接値なので必ず表示
      return {
        setupMin,
        machMin,
        totalMin,
        cyclePerPSec,
        machPerPSec:  machMin > 0 && qtyN > 0 ? Math.round(machMin / machQtyBase * 60) : null,
        totalPerPSec: totalMin > 0 && qtyN > 0 ? Math.round(totalMin / qtyN * 60) : null,
      };
    }

    // datetime mode — タイムカード稼働実績があればそれを優先
    const dStopMin = dStopH * 60 + dStopM;
    const yStopMin = yStopH * 60 + yStopM;

    let setupMin: number | null = null;
    let machMin:  number | null = null;
    let totalMin: number | null = null;

    // タイムカード稼働実績がある場合はそれを優先（中断時間のみ控除）
    if (setupKadouMin !== null) {
      setupMin = Math.max(0, setupKadouMin - dStopMin);
    }
    if (machKadouMin !== null) {
      machMin = Math.max(0, machKadouMin - yStopMin);
    }
    if (setupMin !== null && machMin !== null) {
      totalMin = setupMin + machMin;
      const cyclePerPSec2 = cyclePerPSec;
      return {
        setupMin, machMin, totalMin, cyclePerPSec: cyclePerPSec2,
        machPerPSec:  machMin > 0 && qtyN > 0 ? Math.round(machMin / machQtyBase * 60) : null,
        totalPerPSec: totalMin > 0 && qtyN > 0 ? Math.round(totalMin / qtyN * 60) : null,
      };
    }

    // 昼休み控除: 12:00-13:00を跨ぐ日数を返す（複数日対応）
    const lunchDeductMin = (s: Date, e: Date): number => {
      if (isNaN(s.getTime()) || isNaN(e.getTime()) || e <= s) return 0;
      let count = 0;
      const cur = new Date(s);
      cur.setHours(0, 0, 0, 0);
      const endDay = new Date(e);
      endDay.setHours(0, 0, 0, 0);
      while (cur <= endDay) {
        const lS = new Date(cur); lS.setHours(12, 0, 0, 0);
        const lE = new Date(cur); lE.setHours(13, 0, 0, 0);
        const oS = s > lS ? s : lS;
        const oE = e < lE ? e : lE;
        if (oE > oS) count += Math.round((oE.getTime() - oS.getTime()) / 60000);
        cur.setDate(cur.getDate() + 1);
      }
      return count;
    };

    if (startedAt && finishedAt) {
      const sv = new Date(startedAt); const fv = new Date(finishedAt);
      if (!isNaN(sv.getTime()) && !isNaN(fv.getTime())) {
        const rawMin = Math.round((fv.getTime() - sv.getTime()) / 60000);
        totalMin = Math.max(0, rawMin - lunchDeductMin(sv, fv) - dStopMin - yStopMin);
      }
    }
    if (startedAt && checkedAt) {
      const sv = new Date(startedAt); const cv = new Date(checkedAt);
      if (!isNaN(sv.getTime()) && !isNaN(cv.getTime())) {
        const rawMin = Math.round((cv.getTime() - sv.getTime()) / 60000);
        setupMin = Math.max(0, rawMin - lunchDeductMin(sv, cv) - dStopMin);
      }
    }
    if (checkedAt && finishedAt) {
      const cv = new Date(checkedAt); const fv = new Date(finishedAt);
      if (!isNaN(cv.getTime()) && !isNaN(fv.getTime())) {
        const rawMin = Math.round((fv.getTime() - cv.getTime()) / 60000);
        machMin = Math.max(0, rawMin - lunchDeductMin(cv, fv) - yStopMin);
      }
    }
    // 何も計算できていない場合はnull返す
    if (setupMin === null && machMin === null && totalMin === null && cyclePerPSec === null) return null;

    return {
      setupMin,
      machMin,
      totalMin,
      cyclePerPSec,
      machPerPSec:  machMin != null && machMin > 0 && qtyN > 0 ? Math.round(machMin / machQtyBase * 60) : null,
      totalPerPSec: totalMin != null && totalMin > 0 && qtyN > 0 ? Math.round(totalMin / qtyN * 60) : null,
    };
  }, [timeMode, setupH, setupMm, machH, machMm, startedAt, checkedAt, finishedAt,
      dStopH, dStopM, yStopH, yStopM, quantity, setupQty, cycleH, cycleM, cycleS, cyclePcs,
      setupKadouMin, machKadouMin, storedTimes]);

  const times = calcTimes();


  // ── 日時バリデーション: 段取開始 < 段取終了 < 加工終了 ───────────────
  const validateDateOrder = (sa: string, ca: string, fa: string): { field: "checked" | "finished"; key: string; fallback: string } | null => {
    if (sa && ca) {
      if (new Date(ca) <= new Date(sa)) return { field: "checked", key: "mcRecordPage.validSetupEndAfterStart", fallback: "段取終了は段取開始より後の日時を入力してください" };
    }
    if (ca && fa) {
      if (new Date(fa) <= new Date(ca)) return { field: "finished", key: "mcRecordPage.validMachEndAfterCheck", fallback: "加工終了は段取終了（チェックTime）より後の日時を入力してください" };
    }
    if (sa && fa && !ca) {
      if (new Date(fa) <= new Date(sa)) return { field: "finished", key: "mcRecordPage.validMachEndAfterStart", fallback: "加工終了は段取開始より後の日時を入力してください" };
    }
    return null;
  };


    const handleSubmit = async () => {
    console.log("[RECORD] handleSubmit 全フォーム値", JSON.stringify({machineId,cycleH,cycleM,cycleS,cyclePcs,startedAt,checkedAt,finishedAt,dStopH,dStopM,yStopH,yStopM,setupOps,prodOps,checkMan,prgMan,setupQty,quantity,note,prgPlas,prgTimeH,prgTimeM,timeMode},null,2));
    console.log("[STEP2] handleSubmit sbMode=", sbMode, "token=", token ? "あり" : "なし", "isAuthenticated=", isAuthenticated);
    if (noSheetLock) { setSaveError(tr("mcRecordPage.noSheetLockMsg", "作業記録は印刷済みの段取シートに対して入力します。先に段取シートを印刷してください")); return; }
    if (!token) { setSaveError(tr("mcRecordPage.authSessionExpired","認証セッションが切れています。再認証してください。")); setAuthOpen(true); return; }
    // 日時バリデーション
    if (timeMode === "datetime") {
      const vErr = validateDateOrder(startedAt, checkedAt, finishedAt);
      if (vErr) { setTimeValidErr(vErr); return; }
    }
    setTimeValidErr(null);
    // [No.38] 作業内容が何も入っていない記録は登録しない(参考として回収する場合はダッシュボードから)
    const hasWork =
      (timeMode === "datetime" ? !!(startedAt || checkedAt || finishedAt) : (setupH * 60 + setupMm + machH * 60 + machMm) > 0) ||
      (!!quantity && parseInt(quantity) > 0) || (!!setupQty && parseInt(setupQty) > 0) ||
      setupOps.length > 0 || prodOps.length > 0;
    // [No.49] 段取をしたのに段取良品数が未入力だと、加工時間/1P は「加工時間÷全良品数」で計算される(段取良品数を引かない)。
    //   入力漏れに気付けるよう、登録の前に確認する(段取良品数が本当に0なら「0」を入力)。
    const didSetup = timeMode === "datetime" ? !!(startedAt || checkedAt) : (setupH * 60 + setupMm) > 0;
    if (didSetup && setupQty.trim() === "" && !!quantity && parseInt(quantity) > 0) {
      const ok = window.confirm(tr("mcRecordPage.setupQtyEmptyConfirm",
        "段取良品数が未入力です。\n加工時間/1P は「加工時間 ÷ 全良品数」で計算されます(段取良品数を引きません)。\n段取良品数が0のときは「0」を入力してください。\n\nこのまま登録しますか？"));
      if (!ok) return;
    }
    if (!editRecordId && !hasWork) {
      setSaveError(tr("mcRecordPage.emptyRecordError", "作業記録が未入力です。段取・量産の日時や良品数などを入力してください。作業なしで段取シートを回収する場合は、ダッシュボードの未回収シート一覧の🗑️から「参考として回収」を選んでください。"));
      return;
    }
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setSaving(true); setSaveError(null);
    try {
      const cycSec = cycleH * 3600 + cycleM * 60 + cycleS;
      const body: CreateMcWorkRecordBody = {
        setup_time_min:      (times?.setupMin != null && !isNaN(times.setupMin)) ? times.setupMin : undefined,
        machining_time_min:  (times?.machMin  != null && !isNaN(times.machMin))  ? times.machMin  : undefined,
        cycle_time_sec:      cycSec || undefined,
        quantity:            (quantity && !isNaN(parseInt(quantity))) ? parseInt(quantity) : undefined,
        setup_work_count:    (setupQty && !isNaN(parseInt(setupQty))) ? parseInt(setupQty) : undefined,
        started_at:          startedAt ? new Date(startedAt).toISOString() : undefined,
        checked_at:          checkedAt ? new Date(checkedAt).toISOString() : undefined,
        finished_at:         finishedAt ? new Date(finishedAt).toISOString() : undefined,
        interrupt_setup_min: (dStopH * 60 + dStopM) > 0 ? (dStopH * 60 + dStopM) : undefined,
        interrupt_work_min:  (yStopH * 60 + yStopM) > 0 ? (yStopH * 60 + yStopM) : undefined,
        setup_operator_ids:  setupOps.length ? setupOps : undefined,
        production_operator_ids: prodOps.length ? prodOps : undefined,
        prg_man:             prgMan ? (users.find(u=>u.id===prgMan)?.name ?? undefined) : undefined,
        prg_time_min:        (prgTimeH * 60 + prgTimeM) > 0 ? (prgTimeH * 60 + prgTimeM) : undefined,
        prg_plas:            prgPlas || undefined,
        cycle_pcs:           (cyclePcs && !isNaN(parseInt(cyclePcs)) && parseInt(cyclePcs) > 0) ? parseInt(cyclePcs) : undefined,
        check_operator_id:   checkMan ?? undefined,
        total_time_min:      (times?.totalMin != null && !isNaN(times.totalMin)) ? times.totalMin : undefined,
        note:                note || undefined,
        machine_id:          (machineId && !isNaN(parseInt(machineId))) ? parseInt(machineId) : undefined,
        // [追加] 段取シートバック元のログIDを新規作成時のみ送信し、work_records側に
        // 正しく紐付けて発行日時・発行者を後から正確に表示できるようにする。
        setup_sheet_log_id:  (!editRecordId && sbMode)
          ? (sbSheetLogId || parseInt(sessionStorage.getItem("sb_sheet_log_id") ?? "0") || undefined)
          : (!editRecordId ? selectedSheet?.id : undefined),
      };
      const wasEdit = editRecordId != null;
      let savedId: number | null = wasEdit ? (editRecordId as number) : null;
      if (wasEdit) {
        // 編集モードは更新API。空欄にした項目もクリアされるよう undefined を null にして送る。
        const upd: Record<string, unknown> = { ...body };
        for (const k of Object.keys(upd)) if (upd[k] === undefined) upd[k] = null;
        delete upd.setup_sheet_log_id;
        await mcApi.updateWorkRecord(mcId, editRecordId as number, upd, token);
      } else {
        const created = await mcApi.createWorkRecord(mcId, body, token);
        savedId = (created as any)?.data?.id ?? null;
        // [No.82] この画面で選んだ段取シートに作業記録を入れたので回収済みにする(段取シートバックは下で処理)
        if (!sbMode && selectedSheet) {
          try { await mcApi.collectSetupSheet(mcId, selectedSheet.id, token); } catch (e) { console.error("collect error", e); }
          setSetupSheets(prev => prev.filter(s => s.id !== selectedSheet.id));
          setSelectedSheet(null);
        }
      }
      const r = await mcApi.workRecords(mcId);
      const freshRecords: McWorkRecord[] = (r as any).data ?? [];
      setRecords(freshRecords);
      // [No.75] 保存後にフォームを空にしていたため、プログラム担当・PrgTime・± などが消えて見えた。
      //   段取シートバック以外は、保存した記録をそのまま再表示する
      const savedRec = !sbMode ? freshRecords.find(x => x.id === savedId) : undefined;
      if (savedRec) loadRecord(savedRec); else resetForm();
      showToast(wasEdit ? tr("mcRecordPage.recordUpdatedMsg","✅ 作業記録を更新しました") : tr("mcRecordPage.recordSavedMsg","✅ 作業記録を登録しました"));
      if (!wasEdit && sbMode && typeof window !== "undefined") {
        const v = sessionStorage.getItem("sb_next_record");
        if (v && parseInt(v) === mcId) {
          const logId = sbSheetLogId || parseInt(sessionStorage.getItem("sb_sheet_log_id") ?? "0");
          if (logId && token) {
            try { await mcApi.collectSetupSheet(mcId, logId, token); showToast(tr("mcRecordPage.sbCollectDoneMsg","✅ 段取シートバック完了 — 回収済みに更新しました")); }
            catch { showToast(tr("mcRecordPage.sbCollectFailedMsg","⚠️ 作業記録登録済み（回収済み更新に失敗）")); }
          }
          sessionStorage.removeItem("sb_next_record");
          sessionStorage.removeItem("sb_sheet_log_id");
          logout();
          setTimeout(() => router.push("/mc"), 1500);
        }
      }
    } catch (e: any) {
      console.error("[STEP2] API error detail:", e?.response?.status, e?.response?.data);
      const msg = e?.response?.data?.message ?? e?.message ?? tr("mcRecordPage.registerFailedDefault","登録に失敗しました");
      setSaveError(msg);
      console.error("[STEP2] submit error:", e);
    } finally { setSaving(false); submitLockRef.current = false; }
  };

  return (
    <div className="h-screen flex flex-col bg-slate-50">
      {/* ヘッダー */}
      <header className="bg-slate-800 text-white px-5 py-2.5 flex items-center gap-3 shrink-0">
        {!sbMode && (
          <>
            <button onClick={() => router.push(`/mc/${mcId}`)} className="inline-flex items-center gap-2 px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 rounded-lg text-xs font-medium text-white transition-colors shrink-0">
              <span className="w-5 h-5 rounded-full bg-teal-500 flex items-center justify-center shrink-0"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="3"><path d="M19 12H5M12 5l-7 7 7 7"/></svg></span>{tr("mcRecordPage.mcDetailTabLink", "MC詳細")}
            </button>
            <span className="text-slate-600">|</span>
            <button onClick={() => router.push("/mc")} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-600 hover:bg-slate-500 rounded-lg text-xs font-bold text-white transition-colors shrink-0">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M19 12H5M12 5l-7 7 7 7"/></svg>{tr("mcRecordPage.backToDashboardLink", "ダッシュボードへ")}
            </button>
          </>
        )}
        {sbMode && (
          <span className="flex items-center gap-2 bg-teal-700 border border-teal-500 rounded-lg px-3 py-1">
            <span className="bg-teal-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs font-bold shrink-0">2</span>
            <span className="text-xs font-bold text-teal-100">{tr("mcRecordPage.sbStep2Badge", "段取シートバック — STEP2: 作業記録入力")}</span>
            <span className="text-teal-400 text-xs">{tr("mcRecordPage.sbStep2Note", "（登録で回収済みになります）")}</span>
          </span>
        )}
        <span className="font-mono text-teal-400 font-bold text-base">MachCore</span>
        <CompanyBrandTag />
        <span className="text-sm font-medium">{tr("mcRecordPage.workRecordTitle", "作業記録")}</span>
        <span className="ml-auto">
          {isAuthenticated && operator ? (
            <span className="text-[11px] bg-red-600 text-white px-2 py-0.5 rounded font-bold animate-pulse">
              {tr("mcRecordPage.workingStatus", "作業中: {name} {elapsed}").replace("{name}", operator.name).replace("{elapsed}", fmtElapsed(elapsed))}
            </span>
          ) : (
            <span className="text-[11px] text-slate-400">{tr("mcRecordPage.notAuthenticated", "未認証")}</span>
          )}
        </span>
      </header>

      {/* 部品情報バー */}
      {detail && (
        <div className="bg-white border-b border-slate-200 px-5 py-3 shrink-0">
          <div className="flex items-center gap-3 flex-wrap mb-1.5">
            <span className="font-mono text-teal-600 font-bold text-2xl leading-none">{detail.part?.drawingNo ?? "—"}</span>
            <span className="text-slate-300 text-xl font-light">/</span>
            <span className="font-bold text-slate-800 text-xl leading-none">{detail.part?.name ?? "—"}</span>
            {(detail as any).part?.mainModel && <>
              <span className="text-slate-300 text-xl font-light">/</span>
              <span className="text-slate-500 text-lg font-medium leading-none">{(detail as any).part.mainModel}</span>
            </>}
            <div className="flex items-center gap-2 ml-2">
              {(detail as any).machine && <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-teal-100 text-teal-700">{machineLabel((detail as any).machine)}</span>}
              <StatusBadge status={detail.status} />
              <span className="text-[11px] bg-slate-100 text-slate-500 px-2 py-0.5 rounded font-mono">Ver. {detail.version}</span>
            </div>
          </div>
          <div className="flex items-center gap-3 text-[13px] text-slate-500 font-mono font-medium">
            {(detail as any)?.mcProcessNo != null && <span className="font-bold text-teal-700 text-sm">{tr("mcRecordPage.processNoLabel3", "工程No: {n}").replace("{n}", String((detail as any).mcProcessNo))}</span>}
            <span className="text-slate-400">|</span>
            <span>{tr("mcRecordPage.mcIdPrefix", "MCID: ")}<span className="text-slate-700">{detail.legacyMcid ?? "—"}</span></span>
            <span className="text-slate-400">|</span>
            <span>{tr("mcRecordPage.machiningIdPrefix", "加工ID: ")}<span className="text-slate-700">{detail.machiningId}</span></span>
            {detail.part?.partId && <><span className="text-slate-400">|</span><span>{tr("mcRecordPage.partIdPrefix", "部品ID: ")}<span className="text-slate-700">{detail.part.partId}</span></span></>}
          </div>
        </div>
      )}

      {/* タブナビ */}
      <nav className="bg-white border-b border-[#d0d8e4] px-4 flex gap-1.5 items-end shrink-0 pt-1.5">
        <button onClick={() => !sbMode && router.push(`/mc/${mcId}`)}
          className={"px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t-md border border-b-0 transition-colors " + (sbMode ? "border-slate-200 bg-slate-100 text-slate-300 cursor-not-allowed pointer-events-none opacity-40" : "border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8]")}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>{tr("mcRecordPage.mcDetailTabLink", "MC詳細")}
        </button>
        <button onClick={() => !sbMode && router.push(`/mc/${mcId}/edit`)}
          className={"px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t-md border border-b-0 transition-colors " + (sbMode ? "border-slate-200 bg-slate-100 text-slate-300 cursor-not-allowed pointer-events-none opacity-40" : "border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8]")}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/></svg>{tr("mcRecordPage.editRegisterTabLink", "変更・登録")}
        </button>
        <button onClick={() => !sbMode && router.push(`/mc/${mcId}/print`)}
          className={"px-4 py-1.5 text-[12px] font-semibold flex items-center gap-1.5 rounded-t-md border border-b-0 transition-colors " + (sbMode ? "border-slate-200 bg-slate-100 text-slate-300 cursor-not-allowed pointer-events-none opacity-40" : "border-[#c4cfdb] bg-white text-[#4a5568] hover:bg-[#eef3f8]")}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>{tr("mcRecordPage.setupSheetTabLink", "段取シート")}
        </button>
        <button className="px-4 py-1.5 text-[12px] font-bold flex items-center gap-1.5 rounded-t-md border border-b-0 border-[#1b2a41] bg-[#1b2a41] text-white">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>{tr("mcRecordPage.workRecordTabLink", "作業記録")}
        </button>
      </nav>

      {/* メイン */}
      <div className="flex flex-1 overflow-hidden">
        {/* 左ペイン: 段取シート一覧 */}
        <div className="w-52 flex-shrink-0 bg-white border-r border-slate-200 flex flex-col overflow-y-auto">
          <div className="px-3 py-2 border-b border-slate-100">
            <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">{tr("mcRecordPage.setupSheetListTitle", "段取シート一覧")}</p>
          </div>
          {setupSheets.length === 0 ? (
            <div className="px-3 py-4 text-xs text-slate-400">{tr("mcRecordPage.noUncollected", "未回収なし")}</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {setupSheets.map(s => (
                <button key={s.id} data-sheet-id={s.id} onClick={() => { machineTouchedRef.current = false; setSelectedSheet(s); }}
                  className={`w-full text-left px-3 py-2 text-xs transition-colors ${selectedSheet?.id===s.id ? "bg-teal-50 border-l-2 border-teal-500" : "hover:bg-slate-50"}`}>
                  <div className="font-bold text-slate-700">{fmtDate(s.printed_at)}</div>
                  <div className="text-slate-400">Ver{s.version ?? "—"} {s.operator_name ?? ""}</div>
                </button>
              ))}
            </div>
          )}
          {/* 過去記録 */}
          <div className="px-3 py-2 border-t border-b border-slate-100 mt-2">
            <p className="text-[10px] font-bold text-slate-400 uppercase">{tr("mcRecordPage.pastRecordsTitle", "過去記録")}</p>
          </div>
          {records.length === 0 && lostSheets.length === 0 ? (
            <div className="px-3 py-2 text-xs text-slate-400">{tr("mcRecordPage.noneShort2", "なし")}</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {/* 過去記録は段取シートの印刷日時の新しい順(印刷記録が無ければ作業日) */}
              {[...records].sort((a: any, b: any) => new Date(b.setup_sheet_printed_at ?? b.work_date).getTime() - new Date(a.setup_sheet_printed_at ?? a.work_date).getTime()).map(r => (
                <button key={r.id} onClick={() => loadRecord(r)}
                  className={`w-full text-left px-3 py-2 text-xs hover:bg-amber-50 transition-colors ${editRecordId===r.id ? "bg-amber-50 border-l-2 border-amber-400" : ""}`}>
                  <div className="font-bold text-slate-700">{(r as any).setup_sheet_printed_at
                    ? toJstYearMonthDayTimeString((r as any).setup_sheet_printed_at)
                    : <span className="font-normal text-slate-400">印刷記録なし（作業日 {toJstDateString(r.work_date)}）</span>}</div>
                  <div className="text-slate-400">{r.operator_name ?? "—"} / <MachineLabel code={r.machine_code} /></div>
                  <div className="text-slate-400">{fmtMin(r.setup_time_min)} / {fmtMin(r.machining_time_min)}</div>
                </button>
              ))}
              <LostSheetPastItems sheets={lostSheets} />
            </div>
          )}
        </div>

        {/* 右ペイン: 入力フォーム */}
        <div className="flex-1 overflow-y-auto">
          {!isAuthenticated && !sbMode && (
            <div className="m-5 p-4 bg-teal-50 border border-teal-200 rounded-xl flex items-center gap-4">
              <span className="text-3xl">⏱</span>
              <div className="flex-1">
                <div className="text-sm font-bold text-teal-800">{tr("mcRecordPage.recordBeforeStart", "作業記録 — 作業開始前")}</div>
                <div className="text-xs text-teal-600 mt-0.5">{tr("mcRecordPage.operatorAuthRequired", "担当者認証が必要です")}</div>
              </div>
              <button onClick={() => setAuthOpen(true)} disabled={noSheetLock}
                title={noSheetLock ? tr("mcRecordPage.noSheetLockMsg", "作業記録は印刷済みの段取シートに対して入力します。先に段取シートを印刷してください") : undefined}
                className="px-4 py-2.5 bg-teal-600 hover:bg-teal-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold rounded-xl text-sm transition-colors whitespace-nowrap">
                {tr("mcRecordPage.startWorkButton", "この作業を開始する")}
              </button>
            </div>
          )}

          {/* [バグ修正] 過去記録を選択して読み込んだか(editRecordId)ではなく無関係な
              sbMode(段取シート選択モード)を見ていたため、未認証のまま過去記録を参照
              すると読み込んだ内容までopacity-40で薄くフォグられて読めなくなっていた。
              editRecordIdがセットされている(=過去記録を参照中)場合はフェードしない。
              また空状態のフェードも、コントラストごと薄れて読みにくいopacity-40から、
              白黒コントラストは保ったまま操作不可を示せるgrayscaleに変更する。 */}
          {/* [BUGFIX] pointer-events-noneがgrayscaleと同じ条件にまとまっていたため、
              過去記録を参照中(editRecordId有り)だと未認証でも操作できてしまって
              いた。操作禁止(常に未認証なら適用)と見た目のフェード(空状態のみ)を
              別条件に分離する。 */}
          {noSheetLock && (
            <div className="mx-5 mt-4 px-4 py-2.5 rounded-lg bg-amber-50 border border-amber-300 text-sm font-bold text-amber-800">
              {tr("mcRecordPage.noSheetLockMsg", "作業記録は印刷済みの段取シートに対して入力します。先に段取シートを印刷してください")}
            </div>
          )}
          <div className={`px-5 pb-5 ${(!isAuthenticated && !sbMode) || noSheetLock ? "pointer-events-none select-none" : "pt-4"} ${
            ((!isAuthenticated && !sbMode) || noSheetLock) && editRecordId === null ? "grayscale opacity-90" : ""
          }`}>
            {/* Ver・登録日・回収日時・オペレータ（表示専用）*/}
            {/* [バグ修正] 新規入力モード用のライブプレビュー(回収日時=現在時刻、
                オペレータ=ログイン中の担当者)であり、過去記録の内容とは無関係。
                過去記録参照中(editRecordId有り)は紛らわしいので非表示にする。 */}
            {detail && !editRecordId && (
              <div className="bg-slate-100 rounded-xl border border-slate-200 p-3 mb-4 max-w-3xl">
                <div className="grid grid-cols-4 gap-3 text-xs">
                  <div>
                    <span className="text-slate-400 block mb-0.5">Ver</span>
                    <span className="font-bold text-slate-700">{detail.version}</span>
                  </div>
                  <div>
                    <span className="text-slate-400 block mb-0.5">{tr("mcRecordPage.verSheetLabel", "登録・出力（段取シート）")}</span>
                    <span className="font-bold text-slate-700">{selectedSheet ? toJstDateTimeString(selectedSheet.printed_at) : "—"}</span>
                  </div>
                  <div>
                    <span className="text-slate-400 block mb-0.5">{tr("mcRecordPage.collectedAtLabel", "回収日時")}</span>
                    <span className="font-bold text-slate-700">{fmtNow()}</span>
                  </div>
                  <div>
                    <span className="text-slate-400 block mb-0.5">{tr("mcRecordPage.operatorLabel3", "オペレータ")}</span>
                    <span className="font-bold text-teal-700">{operator?.name ?? "—"}</span>
                  </div>
                </div>
              </div>
            )}

            {/* モードバー */}
            <div className={`flex items-center justify-between px-4 py-2 rounded-lg text-sm font-bold mb-4 max-w-3xl ${
              editRecordId && isAuthenticated ? "bg-amber-100 border border-amber-300 text-amber-800" :
              editRecordId && !isAuthenticated ? "bg-slate-100 border border-slate-300 text-slate-600" :
              "bg-teal-50 border border-teal-200 text-teal-700"
            }`}>
              <span>{
                editRecordId && isAuthenticated ? tr("mcRecordPage.editModeLabel", "✏️ 編集モード") :
                editRecordId && !isAuthenticated ? tr("mcRecordPage.viewModeLabel","👁 参照モード（編集するには認証してください）") :
                tr("mcRecordPage.newInputModeLabel", "＋ 新規入力モード")
              }</span>
              <div className="flex items-center gap-3">
                {/* 入力方法切り替え */}
                <div className="flex items-center gap-1 text-xs">
                  <span className="text-slate-500 mr-1">{tr("mcRecordPage.inputMethodLabel", "入力方法:")}</span>
                  <button onClick={() => setTimeMode("datetime")}
                    className={`px-2 py-0.5 rounded font-bold transition-colors ${timeMode==="datetime" ? "bg-teal-600 text-white" : "bg-white text-slate-500 border border-slate-300"}`}>
                    {tr("mcRecordPage.dateTimeModeButton", "開始/終了日時")}
                  </button>
                  <button onClick={() => setTimeMode("hm")}
                    className={`px-2 py-0.5 rounded font-bold transition-colors ${timeMode==="hm" ? "bg-teal-600 text-white" : "bg-white text-slate-500 border border-slate-300"}`}>
                    {tr("mcRecordPage.hmModeButton", "h/m入力")}
                  </button>
                </div>
                {editRecordId && (
                  <button onClick={resetForm} className="text-xs bg-white border border-slate-300 text-slate-600 px-2 py-1 rounded hover:bg-slate-50">
                    {tr("mcRecordPage.resetToNewButton", "＋ 新規に戻す")}
                  </button>
                )}
              </div>
            </div>

            {/* [追加] 過去記録参照中はその記録自体の入力日時・入力者を表示する。
                段取シート発行日時・発行者は、work_recordsとsetup_sheet_logsを
                紐付けるFKが存在しないため表示できない(調査済み)。 */}
            {editRecordId && (() => {
              const rec = records.find(r => r.id === editRecordId);
              if (!rec) return null;
              return (
                <div className="text-xs text-slate-500 mb-3 max-w-3xl">
                  {tr("mcRecordPage.recordInputAtLabel", "入力日時")}: {(toLocalInput((rec as any).created_at) || "—").replace("T"," ")}
                  {"　"}
                  {tr("mcRecordPage.recordInputByLabel", "入力者")}: {rec.operator_name ?? "—"}
                  {"　|　"}
                  {tr("mcRecordPage.sheetIssuedAtLabel", "段取シート発行日時")}: {(rec as any).setup_sheet_printed_at ? (toLocalInput((rec as any).setup_sheet_printed_at) || "—").replace("T"," ") : "—"}
                  {"　"}
                  {tr("mcRecordPage.sheetIssuedByLabel", "発行者")}: {(rec as any).setup_sheet_issued_by ?? "—"}
                </div>
              );
            })()}

            <div className="space-y-4 max-w-3xl">
              {/* 機械 + サイクルタイム */}
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.thisMachineLabel", "今回使用機械")}</label>
                    <select value={machineId} onChange={e => { machineTouchedRef.current = true; setMachineId(e.target.value); console.log("[RECORD] 機械変更",{machineId:e.target.value,label:e.target.options[e.target.selectedIndex]?.text}); }} data-fi="true"
                      onKeyDown={e => {
                        const allFi = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
                        const idx = allFi.indexOf(e.currentTarget);
                        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); console.log("[RECORD][機械select] Enter前進"); if (idx>=0&&idx<allFi.length-1) allFi[idx+1].focus(); }
                        else if ((e.key==="Enter"&&e.shiftKey)||(e.key==="Tab"&&e.shiftKey)) { e.preventDefault(); console.log("[RECORD][機械select] Shift+Enter後退"); if (idx>0) allFi[idx-1].focus(); }
                      }}
                      className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400">
                      <option value="">{tr("mcRecordPage.selectPlaceholder", "— 選択 —")}</option>
                      {/* [バグ修正] 非アクティブ(廃止)機械を選択肢から完全除外していたため、
                          過去記録がその機械を使っていた場合に選択済み表示ができなかった。
                          非アクティブでも「現在選択中の機械」なら表示だけはし、新規選択は
                          disabledで防ぐ。 */}
                      {machines.filter(m => m.isActive || String(m.id) === machineId).map(m => (
                        <option key={m.id} value={m.id} disabled={!m.isActive}>
                          {machineLabel(m)}{!m.isActive ? tr("mcRecordPage.inactiveMachineSuffix", "（無効）") : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.cycleTimePerP2", "サイクルタイム / 1P")}</label>
                    <div className="flex items-center gap-1 flex-wrap">
                      <NumInput value={cycleH} onChange={setCycleH} /><span className="text-xs text-slate-500">h</span>
                      <NumInput value={cycleM} onChange={setCycleM} min={0} max={59} /><span className="text-xs text-slate-500">m</span>
                      <NumInput value={cycleS} onChange={setCycleS} min={0} max={59} /><span className="text-xs text-slate-500">s</span>
                      <span className="text-xs text-slate-500 ml-2">{tr("mcRecordPage.piecesPerCycle", "個/1サイクル:")}</span>
                      <input type="number" min="1" value={cyclePcs} onChange={e => setCyclePcs(e.target.value)}
                        data-fi="true" onFocus={e => e.target.select()}
                        onKeyDown={e => {
                          const allFi = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
                          const idx = allFi.indexOf(e.currentTarget);
                          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (idx >= 0 && idx < allFi.length-1) allFi[idx+1].focus(); }
                          else if ((e.key === "Enter" && e.shiftKey) || (e.key === "Tab" && e.shiftKey)) { e.preventDefault(); if (idx > 0) allFi[idx-1].focus(); }
                        }}
                        className="w-14 border border-slate-200 rounded px-2 py-1.5 text-sm text-center focus:outline-none focus:ring-1 focus:ring-teal-400" />
                    </div>
                  </div>
                </div>
              </div>

              {/* 段取グループ */}
              <div className="bg-blue-50 rounded-xl border border-blue-200 p-4 space-y-3">
                <h3 className="text-xs font-bold text-blue-700 border-b border-blue-200 pb-2">{tr("mcRecordPage.setupGroupTitle", "🔧 段取")}</h3>
                {timeMode === "hm" ? (
                  <div className="grid grid-cols-3 gap-4">
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.setupTimeLabel", "段取時間")}</label>
                      <TimeInput h={setupH} m={setupMm} onH={setSetupH} onM={setSetupMm} />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.interruptTimeLabel", "中断時間")}</label>
                      <div className="flex items-center gap-1">
                        <NumInput value={setupInterruption} onChange={setSetupInterruption} /><span className="text-xs text-slate-500">m</span>
                      </div>
                    </div>
                    <div />
                  </div>
                ) : (
                  <div className="space-y-3">
                    {/* 日時バリデーションエラー */}
                    {timeValidErr && (
                      <div className="flex items-center gap-2 bg-red-50 border border-red-300 rounded-lg px-3 py-2 text-xs text-red-700 font-bold">
                        <span>⛔</span><span>{tr(timeValidErr.key, timeValidErr.fallback)}</span>
                      </div>
                    )}
                    {/* タイムカード未登録警告 */}
                    {tcWarnMsg && (
                      <div className="flex items-start gap-2 bg-amber-50 border border-amber-300 rounded-lg px-3 py-2 text-xs text-amber-800">
                        <span className="shrink-0 mt-0.5">⚠️</span>
                        <div>
                          <p className="font-bold">{tr("mcRecordPage.tcNotRegisteredTitle", "機械タイムカード未登録")}</p>
                          <p className="mt-0.5 font-normal">{tcWarnMsg.replace("⚠️ ", "")}</p>
                          <p className="mt-1 text-amber-600">{tr("mcRecordPage.manualInterruptHint", "中断時間を手動で入力してください")}</p>
                        </div>
                        <button className="ml-auto shrink-0 text-amber-500 hover:text-amber-700" onClick={() => setTcWarnMsg(null)}>✕</button>
                      </div>
                    )}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.setupStartLabel", "段取開始")}</label>
                        <div id="dti-started" data-dti="true">
                          <DateTimeInput value={startedAt} label="段取開始"
                            onChange={v => { setStartedAt(v); setTimeValidErr(validateDateOrder(v, checkedAt, finishedAt)); setSetupKadouMin(null); setMachKadouMin(null); }}
                            onAfterMi={() => {
                              const t = document.querySelector("#dti-checked input[placeholder='年']") as HTMLElement|null;
                              console.log("[RECORD] 段取開始→段取終了年へ移動");
                              t?.focus();
                            }} />
                        </div>
                      </div>
                      <div>
                        <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.setupEndLabel", "段取終了（ﾁｪｯｸTime）")}</label>
                        <div id="dti-checked" data-dti="true">
                          <DateTimeInput value={checkedAt} label="段取終了"
                            hasError={!!(timeValidErr && timeValidErr.field === "checked")}
                            onChange={v => { setCheckedAt(v); setTimeValidErr(validateDateOrder(startedAt, v, finishedAt)); setSetupKadouMin(null); setMachKadouMin(null); }} />
                        </div>
                      </div>
                    </div>
                    {startedAt && checkedAt && (() => {
                      // [v083] 独自の日付差分計算を廃止し、機械タイムカードの実稼働時間(setupKadouMin)に一本化
                      const dStopMin = dStopH * 60 + dStopM;
                      if (setupKadouMin === null) {
                        return <p className="text-xs text-slate-400">{tr("mcRecordPage.setupTimeAggregating", "→ 段取時間: タイムカード集計中…")}</p>;
                      }
                      const mins = Math.max(0, setupKadouMin - dStopMin);
                      return mins > 0 ? <p className="text-xs text-blue-600 font-bold">{fillKadou(tr("mcRecordPage.setupTimeResult", "→ 段取時間: {t}（実稼働ベース）"), mins)}</p> : null;
                    })()}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.setupInterruptLabel", "段取時の中断")}</label>
                        <div className="flex items-center gap-1 flex-wrap">
                          <NumInput value={dStopH} onChange={setDStopH} /><span className="text-xs text-slate-500">h</span>
                          <NumInput value={dStopM} onChange={setDStopM} min={0} max={59} /><span className="text-xs text-slate-500">m</span>

                        </div>
                      </div>
                      <div />
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.setupOperatorsLabel", "段取担当者（複数可）")}</label>
                    <MultiUserSelect users={users} selected={setupOps} onChange={setSetupOps} placeholder={tr("mcRecordPage.selectOperatorPlaceholder", "担当者を選択...")} />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.checkManLabel", "チェック担当（ﾁｪｯｸMan）")}</label>
                    <SingleUserSelect users={users} selected={checkMan} onChange={setCheckMan} placeholder={tr("mcRecordPage.selectPlaceholder", "— 選択 —")} />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.setupGoodQtyLabel", "段取良品数")}</label>
                    <div className="flex items-center gap-1">
                      <input type="number" min="0" value={setupQty} onChange={e => { setSetupQty(e.target.value); console.log("[RECORD] 段取良品数変更",{setupQty:e.target.value}); }}
                        data-fi="true" onFocus={e => (e.target as HTMLInputElement).select()}
                        onKeyDown={e => {
                          const allFi = Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])"));
                          const idx = allFi.indexOf(e.currentTarget);
                          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (idx >= 0 && idx < allFi.length-1) allFi[idx+1].focus(); }
                          else if ((e.key === "Enter" && e.shiftKey) || (e.key === "Tab" && e.shiftKey)) { e.preventDefault(); if (idx > 0) allFi[idx-1].focus(); }
                        }}
                        className="w-24 border border-slate-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-teal-400" placeholder="0" />
                      <span className="text-xs text-slate-500">{tr("mcRecordPage.unitPiece2", "個")}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 量産グループ */}
              <div className="bg-green-50 rounded-xl border border-green-200 p-4 space-y-3">
                <h3 className="text-xs font-bold text-green-700 border-b border-green-200 pb-2">{tr("mcRecordPage.prodGroupTitle", "⚙️ 量産")}</h3>
                {timeMode === "hm" ? (
                  <div className="grid grid-cols-3 gap-4">
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.machTimeLabel", "加工時間")}</label>
                      <TimeInput h={machH} m={machMm} onH={setMachH} onM={setMachMm} />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.interruptTimeLabel", "中断時間")}</label>
                      <div className="flex items-center gap-1">
                        <NumInput value={machInterruption} onChange={setMachInterruption} /><span className="text-xs text-slate-500">m</span>
                      </div>
                    </div>
                    <div />
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.machEndLabel", "加工終了")}</label>
                        <div id="dti-finished" data-dti="true">
                          <DateTimeInput value={finishedAt} label="加工終了"
                            hasError={!!(timeValidErr && timeValidErr.field === "finished")}
                            onChange={v => { setFinishedAt(v); setTimeValidErr(validateDateOrder(startedAt, checkedAt, v)); setSetupKadouMin(null); setMachKadouMin(null); }} />
                        </div>
                      </div>
                      <div />
                    </div>
                    {checkedAt && finishedAt && (() => {
                      // [v083] 独自の日付差分計算を廃止し、機械タイムカードの実稼働時間(machKadouMin)に一本化
                      const yStopMin = yStopH * 60 + yStopM;
                      if (machKadouMin === null) {
                        return <p className="text-xs text-slate-400">{tr("mcRecordPage.machTimeAggregating", "→ 加工時間: タイムカード集計中…")}</p>;
                      }
                      const mins = Math.max(0, machKadouMin - yStopMin);
                      return mins > 0 ? <p className="text-xs text-green-600 font-bold">{fillKadou(tr("mcRecordPage.machTimeResult", "→ 加工時間: {t}（実稼働ベース）"), mins)}</p> : null;
                    })()}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.prodInterruptLabel", "量産時の中断")}</label>
                        <div className="flex items-center gap-1 flex-wrap">
                          <NumInput value={yStopH} onChange={setYStopH} /><span className="text-xs text-slate-500">h</span>
                          <NumInput value={yStopM} onChange={setYStopM} min={0} max={59} /><span className="text-xs text-slate-500">m</span>

                        </div>
                      </div>
                      <div />
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.prodOperatorsLabel", "量産作業者（複数可）")}</label>
                    <MultiUserSelect users={users} selected={prodOps} onChange={setProdOps} placeholder={tr("mcRecordPage.selectWorkerPlaceholder", "作業者を選択...")} />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.totalGoodQtyLabel", "全良品数（ワーク数）")}</label>
                    <div className="flex items-center gap-1">
                      <input type="number" min="0" value={quantity}
                        onChange={e => { setQuantity(e.target.value); console.log("[RECORD] 全良品数変更",{quantity:e.target.value}); }}
                        data-fi="true" onFocus={e => (e.target as HTMLInputElement).select()}
                        onKeyDown={e => { if(e.key!=="Enter")return; e.preventDefault(); const a=Array.from(document.querySelectorAll<HTMLElement>("[data-fi]:not([disabled])")); const i=a.indexOf(e.currentTarget); if(e.shiftKey){if(i>0)a[i-1].focus();}else{if(i<a.length-1)a[i+1].focus();} }}
                        className="w-24 border border-slate-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-teal-400" placeholder="0" />
                      <span className="text-xs text-slate-500">{tr("mcRecordPage.unitPiece2", "個")}</span>
                    </div>
                  </div>
                  <div />
                </div>
              </div>

              {/* 機械タイムカード参照バー（段取・量産共通） */}
              {machineId && (
                <div className="bg-white rounded-xl border border-slate-200 px-4 py-3 flex items-center gap-3">
                  <div className="flex-1 min-w-0 flex items-center gap-4 flex-wrap">
                    <span className="text-xs font-bold text-slate-600">{tr("mcRecordPage.tcRefBarTitle", "📅 機械タイムカード")}</span>
                    {setupKadouMin !== null && (() => {
                      const stop = timeMode === "datetime" ? dStopH * 60 + dStopM : 0;
                      return (
                        <span className="text-xs text-blue-700 font-bold bg-blue-50 px-2 py-0.5 rounded">
                          {fillKadou(tr("mcRecordPage.setupKadouResult", "段取稼働: {t}"), setupKadouMin)}
                          {stop > 0 && <span className="font-normal">{tr("mcRecordPage.kadouAfterStop", " − 中断 {s} = {r}").replace("{s}", fmtKadouMinutes(stop)).replace("{r}", fmtKadouMinutes(Math.max(0, setupKadouMin - stop)))}</span>}
                        </span>
                      );
                    })()}
                    {machKadouMin !== null && (() => {
                      const stop = timeMode === "datetime" ? yStopH * 60 + yStopM : 0;
                      return (
                        <span className="text-xs text-green-700 font-bold bg-green-50 px-2 py-0.5 rounded">
                          {fillKadou(tr("mcRecordPage.prodKadouResult", "量産稼働: {t}"), machKadouMin)}
                          {stop > 0 && <span className="font-normal">{tr("mcRecordPage.kadouAfterStop", " − 中断 {s} = {r}").replace("{s}", fmtKadouMinutes(stop)).replace("{r}", fmtKadouMinutes(Math.max(0, machKadouMin - stop)))}</span>}
                        </span>
                      );
                    })()}
                    {setupKadouMin === null && machKadouMin === null && (
                      <span className="text-xs text-slate-400">{tr("mcRecordPage.tcRefHint", "機械のタイムカードを確認・編集して稼働時間を参照できます")}</span>
                    )}
                  </div>
                  <button type="button" onClick={() => setTcModalOpen(true)}
                    className="shrink-0 flex items-center gap-1.5 text-xs px-4 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded-lg font-bold transition-colors whitespace-nowrap shadow-sm">
                    {tr("mcRecordPage.tcRefButton", "タイムカード参照")}
                  </button>
                </div>
              )}

              {/* プログラム */}
              <div className="bg-purple-50 rounded-xl border border-purple-200 p-4 space-y-3">
                <h3 className="text-xs font-bold text-purple-700 border-b border-purple-200 pb-2">{tr("mcRecordPage.programGroupTitle", "💾 プログラム")}</h3>
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.programManagerLabel", "プログラム担当")}</label>
                    <SingleUserSelect users={users} selected={prgMan} onChange={setPrgMan} placeholder={tr("mcRecordPage.selectPlaceholder", "— 選択 —")} />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">PrgTime</label>
                    <div className="flex items-center gap-1">
                      <NumInput value={prgTimeH} onChange={setPrgTimeH} /><span className="text-xs text-slate-500">h</span>
                      <NumInput value={prgTimeM} onChange={setPrgTimeM} min={0} max={59} /><span className="text-xs text-slate-500">m</span>
                    </div>
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1.5">PrgPlas (ePL)</label>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => setPrgPlas("+")}
                        className={`flex-1 py-2 rounded-lg text-sm font-bold border transition-colors ${prgPlas === "+" ? "bg-teal-600 text-white border-teal-600" : "bg-white text-slate-600 border-slate-300 hover:border-teal-400"}`}>
                        ＋
                      </button>
                      <button type="button" onClick={() => setPrgPlas("-")}
                        className={`flex-1 py-2 rounded-lg text-sm font-bold border transition-colors ${prgPlas === "-" ? "bg-red-500 text-white border-red-500" : "bg-white text-slate-600 border-slate-300 hover:border-red-300"}`}>
                        ー
                      </button>
                      <button type="button" onClick={() => setPrgPlas("")}
                        className="px-2 py-2 rounded-lg text-xs border border-slate-200 text-slate-400 hover:bg-slate-50">
                        {tr("mcRecordPage.clearButton", "クリア")}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* 時間集計（自動計算・表示のみ）*/}
              {times && (
                <div className="bg-slate-50 rounded-xl border border-slate-200 p-4">
                  <h3 className="text-xs font-bold text-slate-500 mb-3">{tr("mcRecordPage.timeSummaryTitle", "時間集計（自動計算）")}</h3>
                  <div className="grid grid-cols-3 gap-2 text-center text-xs mb-2">
                    <div className="bg-white rounded-lg p-2 border border-slate-100">
                      <div className="text-slate-400 mb-0.5">{tr("mcRecordPage.setupTimeLabel", "段取時間")}</div>
                      <div className="font-bold text-blue-700 text-sm">{fmtMin(times.setupMin)}</div>
                    </div>
                    <div className="bg-white rounded-lg p-2 border border-slate-100">
                      <div className="text-slate-400 mb-0.5">{tr("mcRecordPage.machTimeLabel", "加工時間")}</div>
                      <div className="font-bold text-teal-700 text-sm">{fmtMin(times.machMin)}</div>
                    </div>
                    <div className="bg-white rounded-lg p-2 border border-slate-100">
                      <div className="text-slate-400 mb-0.5">{tr("mcRecordPage.totalTimeLabel2", "総時間")}</div>
                      <div className="font-bold text-slate-700 text-sm">{fmtMin(times.totalMin)}</div>
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center text-xs">
                    {times.cyclePerPSec != null && (
                      <div className="bg-white rounded-lg p-2 border border-slate-100">
                        <div className="text-slate-400 mb-0.5">{tr("mcRecordPage.cycleTimePerP", "サイクルタイム/1P")}</div>
                        <div className="font-bold text-purple-700 text-sm">{fmtSec(times.cyclePerPSec)}</div>
                      </div>
                    )}
                    {times.machPerPSec != null && (
                      <div className="bg-white rounded-lg p-2 border border-slate-100">
                        <div className="text-slate-400 mb-0.5">{tr("mcRecordPage.machTimePerP", "加工時間/1P")}</div>
                        <div className="font-bold text-teal-600 text-sm">{fmtSec(times.machPerPSec)}</div>
                        {/* [No.49] 計算式(分母)を表示: 加工時間 ÷ (全良品数 − 段取良品数)。同数のときは全良品数で割る */}
                        {(() => {
                          const q = parseInt(quantity) || 0, sq = parseInt(setupQty) || 0;
                          const base = q > 0 && q !== sq ? Math.max(1, q - sq) : Math.max(1, q);
                          return <div className="text-[10px] text-slate-400 mt-0.5">{tr("mcRecordPage.machPerPFormula", "÷ {n}個（全良品数{q} − 段取良品数{s}）").replace("{n}", String(base)).replace("{q}", String(q)).replace("{s}", setupQty.trim() === "" ? "未入力" : String(sq))}</div>;
                        })()}
                      </div>
                    )}
                    {times.totalPerPSec != null && (
                      <div className="bg-white rounded-lg p-2 border border-slate-100">
                        <div className="text-slate-400 mb-0.5">{tr("mcRecordPage.totalTimePerP", "総時間/1P")}</div>
                        <div className="font-bold text-slate-600 text-sm">{fmtSec(times.totalPerPSec)}</div>
                      </div>
                    )}
                  </div>
                </div>
              )}
              {/* 備考 */}
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <label className="text-xs font-bold text-slate-500 block mb-1.5">{tr("mcRecordPage.noteLabel3", "備考")}</label>
                <textarea value={note} onChange={e => { setNote(e.target.value); console.log("[RECORD] 備考変更",{len:e.target.value.length,preview:e.target.value.slice(0,30)}); }} rows={3}
                  placeholder={tr("mcRecordPage.notePlaceholder", "問題点・注意事項・特記事項")}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400 resize-none" />
                <div className="text-right text-xs text-slate-400 mt-1">{note.length} / 1000</div>
              </div>

              {saveError && (
                <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-2 text-sm text-red-600">{saveError}</div>
              )}

              {/* 登録・キャンセルボタン */}
              <div className="flex gap-3 pb-4">
                <button onClick={handleSubmit} disabled={saving || (!isAuthenticated && !sbMode)}
                  className="flex-1 bg-teal-600 hover:bg-teal-700 disabled:bg-teal-300 text-white font-bold py-3 rounded-xl text-sm transition-colors">
                  {saving ? tr("mcRecordPage.registeringLabel", "登録中...") : editRecordId ? tr("mcRecordPage.updateSaveButton", "✓ 更新（保存）") : tr("mcRecordPage.completeRegisterButton", "✓ 作業完了（登録）")}
                </button>
                <button onClick={() => {
                    resetForm();
                    if (!editRecordId) {
                      if (sbMode) { router.push("/mc"); }
                      else { logout(); router.push(`/mc/${mcId}`); }
                    }
                  }}
                  className="px-5 py-3 border border-slate-300 rounded-xl text-sm text-slate-600 hover:bg-slate-100 transition-colors">
                  {tr("mcRecordPage.cancelButton2", "✗ キャンセル")}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {tcModalOpen && machineId && (
        <TimecardModal
          open={tcModalOpen}
          onClose={() => setTcModalOpen(false)}
          machineCode={machines.find(m => String(m.id) === machineId)?.machineCode ?? ""}
          machineId={parseInt(machineId) || 0}
          startedAt={startedAt}
          checkedAt={checkedAt}
          finishedAt={finishedAt}
          token={token}
          onKadouChange={(s, m) => { setSetupKadouMin(s); setMachKadouMin(m); }}
        />
      )}

      {/* 認証モーダル */}
      {authOpen && (
        <AuthModal isOpen={true} sessionType="work_record" mcProgramId={mcId}
          onSuccess={() => setAuthOpen(false)}
          onCancel={() => setAuthOpen(false)} />
      )}

      {/* Toast */}
      {toast && (
        <div className="fixed bottom-6 right-6 bg-slate-800 text-white px-5 py-3 rounded-lg shadow-lg text-sm z-50">
          {toast}
        </div>
      )}
    </div>
  );
}

export default function McRecordPage() {
  const { t: tr } = useLanguage();
  return (
    <Suspense fallback={<div className="flex items-center justify-center h-screen text-slate-400">{tr("mcRecordPage.loadingEllipsis2","読み込み中…")}</div>}>
      <McRecordPageInner />
    </Suspense>
  );
}
