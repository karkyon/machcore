"use client";
// MC NAMA-TUME(生爪・治具)
// 旧 F-TOP / F1-DIA / F-J_DIA(条件入力) + F-RESULT / F-J-RESULT(結果) + F-NT_ID-3 / F-J_ID-3(ID検索)
//  + F-CHUCK / F-J_CHUCK(チャック検索) + F-NT_ID-2(加工ID) を1画面に統合。左=条件、中=結果、右=詳細。
import { CompanyBrandTag } from "@/components/CompanyBrandTag";
import AuthModal from "@/components/auth/AuthModal";
import JawEditor from "@/components/jaws/JawEditor";
import JawSvg, { JawSvgLegend } from "@/components/jaws/JawSvg";
import { useAuth } from "@/contexts/AuthContext";
import { jawsApi, JawKind, JawMcInfo } from "@/lib/api";
import { CH_DIA, IDL, IDL_SEARCH, JW, ST, JawData, JawSet, buildJawData, raw, searchJaws } from "@/lib/jaws";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useJawsEnabled } from "@/lib/hooks/useJawsEnabled";

const field = "w-full border border-slate-300 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400";
const segBtn = (on: boolean) => `flex-1 px-1 py-1 rounded text-xs font-bold ${on ? "bg-slate-700 text-white" : "text-slate-500 hover:bg-slate-100"}`;
const Cb = ({ on }: { on: boolean | number }) => <input type="checkbox" disabled checked={!!on} readOnly className="accent-slate-700 align-middle" />;

type Form = { no: string; k: string; ch: string; dia: string; tol: string; txt: string; oth: boolean; all: boolean };
const emptyForm = (kind: JawKind): Form => ({ no: "", k: "", ch: "", dia: "", tol: kind === "NT" ? "2" : "5", txt: "", oth: false, all: false });

export default function JawsPage() {
  const enabled = useJawsEnabled();
  if (enabled === false) return <JawsDisabled />;
  if (enabled == null) return null;
  return <JawsPageBody />;
}

function JawsDisabled() {
  const router = useRouter();
  return (
    <div className="h-screen flex flex-col items-center justify-center gap-4 bg-slate-50">
      <p className="text-sm text-slate-500">ページが見つかりません</p>
      <button onClick={() => router.push("/mc")} className="text-xs bg-slate-700 hover:bg-slate-600 text-white font-bold px-3 py-1.5 rounded-lg">← ダッシュボードへ</button>
    </div>
  );
}

function JawsPageBody() {
  const router = useRouter();
  const { token, operator, isAuthenticated, logout } = useAuth();
  const [kind, setKind] = useState<JawKind>("NT");
  const [cache, setCache] = useState<Partial<Record<JawKind, JawData>>>({});
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(emptyForm("NT"));
  const [io, setIo] = useState("");
  const [applied, setApplied] = useState<{ form: Form; io: string }>({ form: emptyForm("NT"), io: "" });
  const [sort, setSort] = useState<"near" | "no" | "addr">("near");
  const [shown, setShown] = useState(120);
  const [selNo, setSelNo] = useState<number | null>(null);
  const [selStep, setSelStep] = useState<number | null>(null);
  const [mcInfo, setMcInfo] = useState<Record<number, JawMcInfo>>({});
  const [pending, setPending] = useState<null | { type: "edit" | "new" | "disc"; no?: number }>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [editor, setEditor] = useState<null | { set: JawSet | null }>(null);
  const [disc, setDisc] = useState<JawSet | null>(null);
  const [discReason, setDiscReason] = useState("摩耗・再加工不可");
  const [discNote, setDiscNote] = useState("");
  const [toast, setToast] = useState<string | null>(null);

  const data = cache[kind];
  const load = useCallback(async (k: JawKind) => {
    try {
      const r = await jawsApi.list(k);
      setCache(c => ({ ...c, [k]: buildJawData(r.data) }));
      setLoadErr(null);
    } catch { setLoadErr("データを読み込めませんでした"); }
  }, []);
  useEffect(() => { if (!cache[kind]) load(kind); }, [kind, cache, load]);

  // MC詳細「開く →」からの遷移: /mc/jaws?kind=NT&no=123
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const k = (p.get("kind") || "").toUpperCase();
    const no = p.get("no");
    if ((k === "NT" || k === "J") && no) {
      const f = { ...emptyForm(k as JawKind), no, all: true };
      setKind(k as JawKind); setForm(f); setApplied({ form: f, io: "" }); setSelNo(Number(no));
    }
  }, []);

  const crit = useMemo(() => ({
    no: Number(applied.form.no) || null, k: Number(applied.form.k) || null, ch: applied.form.ch,
    io: applied.io, dia: applied.form.dia === "" ? null : Number(applied.form.dia), tol: Number(applied.form.tol),
    txt: applied.form.txt.trim(), all: applied.form.all,
  }), [applied]);
  const out = useMemo(() => (data ? searchJaws(data, crit, sort) : []), [data, crit, sort]);
  const hitMap = useMemo(() => new Map(out.map(r => [r.s.no, r.hit])), [out]);
  const sel = data && selNo != null ? data.map.get(selNo) ?? null : null;

  useEffect(() => {
    if (!data) return;
    if (selNo == null || !out.some(r => r.s.no === selNo)) { setSelNo(out[0]?.s.no ?? null); setSelStep(null); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [out]);

  // 加工ID(K_ID) → 図番・部品名・工程・機械
  useEffect(() => {
    if (!sel) return;
    const need = [...new Set(sel.uses.map(u => u.k))].filter(k => !(k in mcInfo));
    if (!need.length) return;
    jawsApi.machiningInfo(need).then(r => setMcInfo(m => { const n = { ...m }; for (const k of need) n[k] = r.data[k] ?? (null as any); return n; })).catch(() => {});
  }, [sel, mcInfo]);

  const apply = (f = form, i = io) => { setApplied({ form: f, io: i }); setShown(120); };
  const setF = (p: Partial<Form>, now = false) => { const f = { ...form, ...p }; setForm(f); if (now) apply(f); };
  const switchKind = (k: JawKind) => {
    if (k === kind) return;
    const ch = CH_DIA[k].includes(Number(form.ch)) ? form.ch : "";
    const f = { ...form, ch, tol: k === "NT" ? "2" : "5" };
    setKind(k); setForm(f); setSelNo(null); setSelStep(null); apply(f);
  };
  const clear = () => { const f = { ...emptyForm(kind), tol: form.tol }; setForm(f); setIo(""); apply(f, ""); };

  const showToast = (m: string) => { setToast(m); setTimeout(() => setToast(null), 3500); };
  const runPending = (p: NonNullable<typeof pending>) => {
    if (!data) return;
    if (p.type === "new") setEditor({ set: null });
    if (p.type === "edit") setEditor({ set: data.map.get(p.no!) ?? null });
    if (p.type === "disc") { setDiscReason("摩耗・再加工不可"); setDiscNote(""); setDisc(data.map.get(p.no!) ?? null); }
  };
  const needAuth = (p: NonNullable<typeof pending>) => {
    if (isAuthenticated && token) runPending(p);
    else { setPending(p); setAuthOpen(true); }
  };
  const onAuthError = () => { logout(); setEditor(null); setDisc(null); showToast("認証の有効期限が切れました。もう一度担当者を選んでください"); };

  const saveDisc = async () => {
    if (!disc) return;
    try {
      await jawsApi.setStatus(kind, disc.no, { status: discReason === "所在不明" ? "M" : "D", reason: discReason, note: discNote || undefined }, token);
      setDisc(null); showToast(`${IDL(kind)} ${disc.no} を${discReason === "所在不明" ? "所在不明" : "廃棄"}にしました`);
      await load(kind);
    } catch (e: any) {
      if (e?.response?.status === 401) { onAuthError(); return; }
      showToast("保存できませんでした");
    }
  };

  const nSteps = out.reduce((a, r) => a + r.hit.size, 0);
  const lh = sel ? hitMap.get(sel.no) : undefined;
  const t = sel ? (sel.steps.find(x => x.id === selStep) || (lh && lh.size ? sel.steps.find(x => lh.has(x.id)) : null) || sel.steps.find(x => x.dia) || sel.steps[0]) : null;

  return (
    <div className="h-screen flex flex-col bg-slate-50">
      <header className="bg-slate-800 text-white px-5 py-3 flex items-center gap-3 shrink-0">
        <span className="font-mono text-teal-400 font-bold text-base">MachCore</span>
        <CompanyBrandTag />
        <span className="text-slate-400 text-xs">|</span>
        <span className="text-sm font-medium">MC NAMA-TUME</span>
        <span className="ml-auto flex items-center gap-2">
          {isAuthenticated && operator && <span className="text-xs text-slate-300">担当者: {operator.name}</span>}
          <button onClick={() => router.push("/mc")} className="text-xs bg-slate-600 hover:bg-slate-500 text-white font-bold px-3 py-1.5 rounded-lg">← ダッシュボードへ</button>
          <button onClick={() => needAuth({ type: "new" })} disabled={!data} className="text-xs bg-teal-500 hover:bg-teal-400 text-white font-bold px-3 py-1.5 rounded-lg disabled:opacity-50">登録する</button>
        </span>
      </header>

      <div className="flex flex-1 min-h-0">
        <aside className="w-[250px] shrink-0 bg-white border-r border-slate-200 flex flex-col overflow-y-auto">
          <form className="p-4 space-y-2" autoComplete="off" onSubmit={e => { e.preventDefault(); apply(); }}>
            <div className="flex items-center gap-0.5 bg-white border border-slate-200 rounded-lg p-0.5">
              {(["NT", "J"] as JawKind[]).map(k => <button key={k} type="button" onClick={() => switchKind(k)} className={segBtn(kind === k)}>{IDL_SEARCH(k)}</button>)}
            </div>
            <div><label htmlFor="qNo" className="text-sm font-bold text-slate-700 block mb-1">{IDL_SEARCH(kind)}で検索する</label>
              <input id="qNo" type="number" value={form.no} onChange={e => setF({ no: e.target.value })} className={field} /></div>
            <div><label htmlFor="qK" className="text-sm font-bold text-slate-700 block mb-1">加工ID(K_ID)で検索する</label>
              <input id="qK" type="number" value={form.k} onChange={e => setF({ k: e.target.value })} className={field} /></div>
            <div className="border-t border-slate-100 pt-2">
              <div className="text-sm font-bold text-slate-700 mb-2">生爪を検索する</div>
              <div className="space-y-2">
                <div><label htmlFor="qChuck" className="text-sm font-bold text-slate-700 block mb-1">CHUCK</label>
                  <select id="qChuck" value={form.ch} onChange={e => setF({ ch: e.target.value }, true)} className={`${field} bg-white`}>
                    <option value="" />{CH_DIA[kind].map(c => <option key={c} value={String(c)}>{c}</option>)}
                  </select></div>
                <div><span className="text-sm font-bold text-slate-700 block mb-1">I/O <span className="text-[10px] text-slate-500 font-normal">（内ﾊﾞﾘはONにして下さい）</span></span>
                  <div className="flex items-center gap-0.5 bg-white border border-slate-200 rounded-lg p-0.5">
                    {[["", "すべて"], ["0", "OFF"], ["1", "ON"]].map(([v, l]) => <button key={v} type="button" onClick={() => { setIo(v); apply(form, v); }} className={segBtn(io === v)}>{l}</button>)}
                  </div></div>
                <div><label htmlFor="qDia" className="text-sm font-bold text-slate-700 block mb-1">径</label>
                  <div className="flex gap-1.5">
                    <input id="qDia" type="number" step="0.01" value={form.dia} onChange={e => setF({ dia: e.target.value })} className={field} />
                    <select value={form.tol} onChange={e => setF({ tol: e.target.value }, true)} className="w-[74px] shrink-0 border border-slate-300 rounded-lg px-1 py-1.5 text-sm bg-white">
                      {["1", "2", "3", "5", "10"].map(v => <option key={v} value={v}>±{v}</option>)}
                    </select></div></div>
                <div><label htmlFor="qTxt" className="text-sm font-bold text-slate-700 block mb-1">REMARKS</label>
                  <input id="qTxt" type="text" value={form.txt} onChange={e => setF({ txt: e.target.value })} className={field} /></div>
                <label className="flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" checked={form.oth} onChange={e => setF({ oth: e.target.checked }, true)} className="accent-teal-600" />条件に合わない JAW_ID も表示</label>
                <label className="flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" checked={form.all} onChange={e => setF({ all: e.target.checked }, true)} className="accent-teal-600" />廃棄・所在不明も表示</label>
              </div>
            </div>
            <button className="w-full bg-teal-600 hover:bg-teal-700 text-white py-2 rounded-lg text-sm font-bold mt-1">検索</button>
            <button type="button" onClick={clear} className="w-full border border-slate-200 text-slate-500 hover:bg-slate-50 py-1.5 rounded-lg text-xs">クリア</button>
            <div className="text-xs text-slate-500 bg-slate-50 rounded p-2">{loadErr ?? (data ? `${IDL(kind)} ${out.length} 件 / ${JW(kind)} ${nSteps} 件` : "読み込み中…")}</div>
          </form>
        </aside>

        <main className="w-[500px] shrink-0 border-r border-slate-200 flex flex-col overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-100 bg-white shrink-0 flex items-center gap-3">
            <span className="text-sm font-bold text-slate-700">検索結果</span><span className="text-xs text-slate-400">{data ? `${out.length}件` : ""}</span>
            <select value={sort} onChange={e => setSort(e.target.value as any)} className="ml-auto border border-slate-200 rounded-lg px-2 py-1 text-xs bg-white">
              <option value="near">径の近い順</option><option value="no">{IDL(kind)}順</option><option value="addr">ADDRESS順</option>
            </select>
          </div>
          <div className="flex-1 overflow-y-auto" data-testid="jaw-list">
            {out.slice(0, shown).map(({ s, hit }) => {
              const st = ST[s.st] ?? ST.A;
              return (
                <div key={s.no} className="border-b-2 border-slate-300 cursor-pointer" data-no={s.no} onClick={() => { setSelNo(s.no); setSelStep(null); }}>
                  <div className={`px-4 py-2 ${selNo === s.no ? "bg-teal-50" : "bg-green-50"} flex items-center gap-2.5 border-b border-slate-200`}>
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-violet-100 text-violet-700 font-mono shrink-0">{IDL(kind)} {s.no}</span>
                    {s.chuck != null && s.chuck !== "" && <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-teal-100 text-teal-700 shrink-0">CHUCK {raw(s.chuck)}</span>}
                    {kind === "NT" && <span className="font-mono text-xs text-slate-500 shrink-0">ADDRESS: @{raw(s.addr)}</span>}
                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${st[1]}`}>{st[0]}</span>
                    <span className="ml-auto text-[11px] text-slate-500 shrink-0">加工ID <b className="text-slate-700">{s.uses.length}</b></span>
                    <button type="button" onClick={e => { e.stopPropagation(); needAuth({ type: "edit", no: s.no }); }} className="shrink-0 text-[11px] font-bold px-2.5 py-0.5 rounded bg-amber-500 hover:bg-amber-600 text-white">編集</button>
                  </div>
                  {s.steps.filter(x => applied.form.oth || !hit.size || hit.has(x.id)).map(x => {
                    const h = hit.has(x.id) || !hit.size;
                    const d = crit.dia != null && x.dia ? x.dia - crit.dia : null;
                    return (
                      <div key={x.id} className={`px-4 py-1.5 flex items-center gap-2.5 border-b border-dashed border-slate-200 ${h ? "hover:bg-slate-50" : "bg-slate-50 text-slate-400"}`}>
                        <span className={`min-w-[52px] h-6 px-1 rounded ${h ? "bg-emerald-600" : "bg-slate-400"} text-white flex items-center justify-center text-[11px] font-bold font-mono shrink-0`} title={JW(kind)}>{x.id}</span>
                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded shrink-0 ${x.io ? "bg-sky-100 text-sky-700" : "bg-slate-100 text-slate-600"}`}>IO <Cb on={x.io} /></span>
                        {!h && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded shrink-0 bg-slate-200 text-slate-600">条件外</span>}
                        <span className="font-mono text-sm text-slate-800 w-[84px] shrink-0"><span className="text-[10px] text-slate-400">DIA</span> <b>{raw(x.dia)}</b></span>
                        <span className="font-mono text-xs text-slate-500 w-[78px] shrink-0">DEPTH {raw(x.dep)}</span>
                        {d != null && h && hit.size > 0 && <span className={`font-mono text-[10px] ${Math.abs(d) < 0.5 ? "text-emerald-600" : "text-amber-600"} w-[44px] shrink-0`}>{d >= 0 ? "+" : ""}{d.toFixed(2)}</span>}
                        <span className="text-xs text-slate-500 truncate min-w-0">{x.rem}</span>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {out.length > shown && <button onClick={() => setShown(shown + 200)} className="w-full py-3 text-xs font-bold text-teal-700 hover:bg-teal-50">さらに表示（残り {out.length - shown} 件）</button>}
            {data && !out.length && <div className="p-4 text-sm text-slate-400">0 件</div>}
          </div>
        </main>

        <section className="flex-1 min-w-0 overflow-y-auto p-5" data-testid="jaw-detail">
          {sel && (
            <div className="space-y-4 max-w-[760px]">
              <div className="flex items-center gap-3 flex-wrap">
                <span className="font-mono font-bold text-teal-700 text-xl">{IDL(kind)} {sel.no}</span>
                {sel.chuck != null && sel.chuck !== "" && <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-teal-100 text-teal-700">CHUCK {raw(sel.chuck)}</span>}
                <span className={`text-[11px] font-bold px-2 py-0.5 rounded ${(ST[sel.st] ?? ST.A)[1]}`}>{(ST[sel.st] ?? ST.A)[0]}</span>
                <span className="ml-auto flex gap-2">
                  <button onClick={() => needAuth({ type: "edit", no: sel.no })} className="text-xs font-bold px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white">編集</button>
                  {sel.st === "A" && <button onClick={() => needAuth({ type: "disc", no: sel.no })} className="text-xs font-bold px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 border border-red-200">廃棄にする</button>}
                </span>
              </div>
              <div className="grid grid-cols-[220px_minmax(0,1fr)] gap-4">
                <div className="bg-white rounded-xl border border-slate-200 p-2"><div className="h-[200px]"><JawSvg s={sel} t={t} /></div><JawSvgLegend /></div>
                <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                  <div className="bg-slate-50 px-4 py-2 border-b border-slate-200"><span className="text-xs font-bold text-slate-600">基本情報</span></div>
                  <div className="grid grid-cols-3 divide-x divide-slate-100">
                    <div className="px-4 py-3 bg-slate-50"><div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{IDL(kind)}</div><div className="font-mono font-bold text-teal-700 text-xl">{sel.no}</div></div>
                    <div className="px-4 py-3"><div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">CHUCK</div><div className="font-mono font-bold text-slate-800">{raw(sel.chuck)}</div></div>
                    <div className="px-4 py-3"><div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">ADDRESS: @</div><div className="font-mono font-bold text-slate-800">{kind === "NT" ? raw(sel.addr) : ""}</div></div>
                  </div>
                  <div className="grid grid-cols-3 divide-x divide-slate-100 border-t border-slate-100">
                    <div className="px-4 py-3"><div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">{JW(kind)}</div><div className="font-semibold text-slate-800">{sel.steps.length} 件</div></div>
                    <div className="px-4 py-3"><div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">加工ID</div><div className="font-semibold text-slate-800">{sel.uses.length} 件</div></div>
                    <div className="px-4 py-3"><div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">図の表示</div><div className="text-xs text-slate-500">{t ? `${JW(kind)} ${t.id}（IO ${t.io ? "ON" : "OFF"}）` : ""}</div></div>
                  </div>
                </div>
              </div>
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="bg-slate-50 px-4 py-2 border-b border-slate-200 flex"><span className="text-xs font-bold text-slate-600 font-mono">F-{kind === "NT" ? "" : "J-"}JAW_ID SUB</span><span className="ml-auto text-[10px] text-slate-400">行をクリックで左の図に反映</span></div>
                <div className="overflow-x-auto"><table className="w-full text-xs border-collapse">
                  <thead className="bg-[#1b2a41] text-white"><tr>{[kind === "NT" ? "JAW_ID:" : "J_JAW_ID", "DIA", "DEPTH", "IO", "REMARKS"].map(x => <th key={x} className="px-3 py-2 text-left font-bold whitespace-nowrap">{x}</th>)}</tr></thead>
                  <tbody>{sel.steps.map((x, i) => (
                    <tr key={x.id} onClick={() => setSelStep(x.id)} className={`cursor-pointer hover:bg-teal-50 ${x.id === t?.id ? "bg-teal-50" : i % 2 ? "bg-slate-50" : "bg-white"}`}>
                      <td className="px-3 py-2 font-bold font-mono">{x.id}</td><td className="px-3 py-2 font-mono font-bold whitespace-nowrap">{raw(x.dia)}</td>
                      <td className="px-3 py-2 font-mono whitespace-nowrap">{raw(x.dep)}</td><td className="px-3 py-2"><Cb on={x.io} /></td><td className="px-3 py-2 text-slate-600">{x.rem}</td>
                    </tr>))}</tbody>
                </table></div>
              </div>
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="bg-slate-50 px-4 py-2 border-b border-slate-200 flex"><span className="text-xs font-bold text-slate-600">加工ID <span className="font-normal text-slate-400 font-mono">T-USE_ID SUB</span></span><span className="ml-auto text-[10px] text-slate-400">図番・部品名・工程は MachCore の加工データから結合して表示</span></div>
                <div className="overflow-x-auto"><table className="w-full text-xs border-collapse">
                  <thead className="bg-[#1b2a41] text-white"><tr>{["K_ID", kind === "NT" ? "JAW_ID" : "", "図番 / 部品名", "工程", "機械", ""].map((x, i) => <th key={i} className="px-3 py-2 text-left font-bold whitespace-nowrap">{x}</th>)}</tr></thead>
                  <tbody>{sel.uses.map((u, i) => {
                    const m = mcInfo[u.k];
                    return (
                      <tr key={`${u.k}-${u.step}-${i}`} className={`${i % 2 ? "bg-slate-50" : "bg-white"} hover:bg-teal-50`}>
                        <td className="px-3 py-2 font-mono font-bold text-slate-700">{u.k}</td>
                        <td className="px-3 py-2">{kind === "NT" ? (u.step != null && sel.steps.some(x => x.id === u.step) ? <span className="font-mono">{u.step}</span> : <span className="text-slate-300">—</span>) : ""}</td>
                        <td className="px-3 py-2">{m ? <><span className="font-mono">{m.drawing_no}</span> <span className="text-slate-500">{m.part_name}</span></> : <span className="text-slate-300">{u.k in mcInfo ? "MachCore に加工データなし" : "…"}</span>}</td>
                        <td className="px-3 py-2">{m?.process_no ?? <span className="text-slate-300">—</span>}</td>
                        <td className="px-3 py-2">{m?.machine_code ? `${m.machine_code} <${m.machine_name ?? ""}>` : <span className="text-slate-300">—</span>}</td>
                        <td className="px-3 py-2">{m && <button onClick={() => router.push(`/mc/${m.mc_id}`)} className="px-2 py-1 bg-teal-600 text-white text-[10px] font-bold rounded hover:bg-teal-700">MC詳細</button>}</td>
                      </tr>);
                  })}</tbody>
                </table></div>
              </div>
            </div>
          )}
        </section>
      </div>

      <AuthModal isOpen={authOpen} sessionType="edit" system="MC"
        onSuccess={() => { setAuthOpen(false); const p = pending; setPending(null); if (p) setTimeout(() => runPending(p), 0); }}
        onCancel={() => { setAuthOpen(false); setPending(null); }} />

      {editor && data && (
        <JawEditor kind={kind} data={data} set={editor.set} operatorName={operator?.name ?? null} token={token}
          onClose={() => setEditor(null)} onAuthError={onAuthError}
          onSaved={async (msg, no) => {
            const wasNew = !editor.set;
            setEditor(null); showToast(msg); await load(kind);
            // 新規登録した NT_ID / J_ID が今の検索条件に合わなくても見えるように、その番号で検索し直す
            if (wasNew) { const f = { ...emptyForm(kind), no: String(no), all: true, tol: form.tol }; setForm(f); setIo(""); apply(f, ""); }
            setSelNo(no);
          }} />
      )}

      {disc && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6">
            <h3 className="text-base font-bold text-red-700 mb-1">⚠ {IDL(kind)} {disc.no} を廃棄にする</h3>
            <p className="text-xs text-slate-500 mb-4">データは消さずに「廃棄」状態にします。検索には出なくなり{kind === "NT" ? `、ADDRESS: @${raw(disc.addr)} は空き番地の候補になります` : ""}。</p>
            <label className="block text-xs font-bold text-slate-600 mb-1">理由</label>
            <select value={discReason} onChange={e => setDiscReason(e.target.value)} className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm mb-3">
              <option>摩耗・再加工不可</option><option>所在不明</option><option>その他</option>
            </select>
            <label className="block text-xs font-bold text-slate-600 mb-1">詳細(任意)</label>
            <textarea rows={2} value={discNote} onChange={e => setDiscNote(e.target.value)} className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm mb-4" />
            <div className="flex gap-2 justify-end">
              <button onClick={() => setDisc(null)} className="px-4 py-2 bg-slate-100 text-slate-600 text-sm font-bold rounded-lg">キャンセル</button>
              <button onClick={saveDisc} className="px-4 py-2 bg-red-600 text-white text-sm font-bold rounded-lg">廃棄として記録</button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="fixed z-[70] left-1/2 -translate-x-1/2 top-4 bg-emerald-600 text-white text-sm font-bold px-4 py-2 rounded-lg shadow-lg">✓ {toast}</div>}
    </div>
  );
}
