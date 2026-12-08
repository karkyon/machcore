"use client";
// MC 変更・登録: 「NT-ID / J-ID を選択」(追加機能)。検索条件は NAMA-TUME 画面と同じ(CHUCK 一致 + IO 一致 + 径 ± 許容)
import { useEffect, useMemo, useState } from "react";
import { jawsApi, JawKind } from "@/lib/api";
import { CH_DIA, IDL, IDL_SEARCH, JawData, buildJawData, raw, searchJaws } from "@/lib/jaws";

export type JawPick = { kind: JawKind; no: number; jaw_id: number | null; chuck: string | null; address: number | null; dia: number | null; depth: number | null; remarks: string | null };
const inp = "border border-slate-300 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400";

export default function JawPickModal({ machiningId, onPick, onCancel }: { machiningId: number; onPick: (p: JawPick) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<JawKind>("NT");
  const [cache, setCache] = useState<Partial<Record<JawKind, JawData>>>({});
  const [f, setF] = useState({ ch: "", io: "", dia: "", tol: "2", no: "" });
  const [applied, setApplied] = useState(f);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => { if (!cache[kind]) jawsApi.list(kind).then(r => setCache(c => ({ ...c, [kind]: buildJawData(r.data) }))).catch(() => {}); }, [kind, cache]);
  const data = cache[kind];
  const hasCrit = !!(applied.ch || applied.io || applied.dia || applied.no);
  const rows = useMemo(() => {
    if (!data || !hasCrit) return [];
    const c = { no: Number(applied.no) || null, k: null, ch: applied.ch, io: applied.io, dia: applied.dia === "" ? null : Number(applied.dia), tol: Number(applied.tol), txt: "", all: false };
    const hits = searchJaws(data, c, "near");
    const out: { key: string; p: JawPick; d: number | null }[] = [];
    for (const h of hits) {
      if (kind === "J") {
        const t = h.s.steps[0];
        out.push({ key: `J-${h.s.no}`, p: { kind, no: h.s.no, jaw_id: null, chuck: h.s.chuck, address: null, dia: null, depth: null, remarks: t?.rem ?? null }, d: null });
        continue;
      }
      for (const t of h.s.steps) {
        if (h.hit.size && !h.hit.has(t.id)) continue;
        out.push({ key: `NT-${t.id}`, p: { kind, no: h.s.no, jaw_id: t.id, chuck: h.s.chuck, address: h.s.addr, dia: t.dia, depth: t.dep, remarks: t.rem }, d: c.dia != null && t.dia != null ? Math.abs(t.dia - c.dia) : null });
      }
    }
    if (applied.dia !== "") out.sort((a, b) => (a.d ?? 1e9) - (b.d ?? 1e9));
    return out.slice(0, 100);
  }, [data, applied, kind, hasCrit]);
  const sel = rows.find(r => r.key === picked);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="bg-slate-800 px-6 py-4 shrink-0">
          <h2 className="text-white font-bold text-lg">NT-ID / J-ID を選択</h2>
          <p className="text-slate-400 text-xs mt-1">加工ID {machiningId} で使う NT_ID と JAW_ID を選びます</p>
        </div>
        <div className="overflow-y-auto flex-1 p-6">
          <form className="flex flex-wrap items-end gap-3 mb-4" onSubmit={e => { e.preventDefault(); setApplied(f); setPicked(null); }}>
            <div><label className="text-xs font-bold text-slate-500 block mb-1">&nbsp;</label>
              <select value={kind} onChange={e => { const k = e.target.value as JawKind; setKind(k); const nf = { ...f, ch: "", tol: k === "NT" ? "2" : "5" }; setF(nf); setApplied(nf); setPicked(null); }} className={`${inp} bg-white`}>
                <option value="NT">NT-ID</option><option value="J">J-ID</option></select></div>
            <div><label className="text-xs font-bold text-slate-500 block mb-1">CHUCK</label>
              <select value={f.ch} onChange={e => setF({ ...f, ch: e.target.value })} className={`${inp} bg-white`}><option value="" />{CH_DIA[kind].map(c => <option key={c} value={String(c)}>{c}</option>)}</select></div>
            <div><label className="text-xs font-bold text-slate-500 block mb-1">I/O <span className="font-normal text-[10px]">（内ﾊﾞﾘはONにして下さい）</span></label>
              <select value={f.io} onChange={e => setF({ ...f, io: e.target.value })} className={`${inp} bg-white`}><option value="">すべて</option><option value="0">OFF</option><option value="1">ON</option></select></div>
            <div><label className="text-xs font-bold text-slate-500 block mb-1">径</label>
              <div className="flex gap-1"><input type="number" step="0.01" value={f.dia} onChange={e => setF({ ...f, dia: e.target.value })} className={`${inp} w-[90px] font-mono`} />
                <select value={f.tol} onChange={e => setF({ ...f, tol: e.target.value })} className={`${inp} bg-white`}>{["1", "2", "3", "5", "10"].map(v => <option key={v} value={v}>±{v}</option>)}</select></div></div>
            <div><label className="text-xs font-bold text-slate-500 block mb-1">{IDL_SEARCH(kind)}で検索する</label>
              <input type="number" value={f.no} onChange={e => setF({ ...f, no: e.target.value })} className={`${inp} w-[90px] font-mono`} /></div>
            <button className="px-4 py-2 bg-teal-600 text-white text-sm font-bold rounded-lg">検索</button>
          </form>
          {!data ? <div className="text-sm text-slate-400">読み込み中…</div>
            : !hasCrit ? <div className="text-sm text-slate-400">条件を入れて「検索」を押してください</div>
            : rows.length === 0 ? <div className="text-sm text-slate-400">0 件</div>
            : <div className="space-y-2">{rows.map(r => {
                const on = picked === r.key;
                return (
                  <button key={r.key} type="button" onClick={() => setPicked(r.key)} className={`w-full text-left rounded-xl border-2 px-4 py-2.5 flex items-center gap-3 ${on ? "border-teal-500 bg-teal-50" : "border-slate-200 bg-white hover:border-teal-300"}`}>
                    <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${on ? "border-teal-500 bg-teal-500" : "border-slate-300"}`}>{on && <span className="text-white text-xs font-bold">✓</span>}</div>
                    <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-violet-100 text-violet-700 font-mono">{IDL(kind)} {r.p.no}</span>
                    {kind === "NT" ? <>
                      <span className="font-mono text-sm"><span className="text-[10px] text-slate-400">DIA</span> <b>{raw(r.p.dia)}</b></span>
                      <span className="font-mono text-xs text-slate-500">DEPTH {raw(r.p.depth)}</span>
                      <span className="font-mono text-[10px] text-slate-400">JAW_ID: {r.p.jaw_id}</span>
                      <span className="font-mono text-xs text-slate-400">ADDRESS: @{raw(r.p.address)}</span>
                    </> : (r.p.chuck ? <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-teal-100 text-teal-700">CHUCK {raw(r.p.chuck)}</span> : null)}
                    <span className="text-xs text-slate-500 truncate min-w-0 flex-1">{r.p.remarks}</span>
                    {r.d != null && <span className="font-mono text-[10px] text-amber-600">Δ{r.d.toFixed(2)}</span>}
                  </button>);
              })}</div>}
        </div>
        <div className="px-6 py-3 border-t border-slate-100 flex justify-end gap-2 shrink-0">
          <button type="button" onClick={onCancel} className="px-5 py-2 rounded-lg border border-slate-300 text-slate-600 text-sm font-medium hover:bg-slate-50">キャンセル</button>
          <button type="button" disabled={!sel} onClick={() => sel && onPick(sel.p)} className="px-5 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-sm font-bold disabled:bg-slate-300">✅ この JAW_ID を使う</button>
        </div>
      </div>
    </div>
  );
}
