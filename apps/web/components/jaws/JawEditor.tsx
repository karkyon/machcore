"use client";
// 編集画面 / 新規登録(旧 F-NT_ID / F-J_ID + サブフォーム F-JAW_ID SUB / F-J-JAW_ID SUB + F-USE_ID SUB)
// 上の段 = NT_ID の情報、下 = JAW_ID の表(行ごとに削除・加工ID)、行追加、最後にまとめて「更新」/「登録する」。
import { useMemo, useState } from "react";
import { jawsApi, JawKind } from "@/lib/api";
import { CH_REG, ST, IDL, JawData, JawSet, freeAddresses, nextNo, raw } from "@/lib/jaws";

type Row = {
  key: number; id: number | null;
  o: { dia: number | null; dep: number | null; io: number; rem: string };
  io: number; dia: string; dep: string; rem: string;
  del: boolean; isNew: boolean; uses: number[]; uses0: number[];
};
const numOf = (v: string) => (v === "" || v == null ? null : Number(v));
const inp = "border border-slate-300 rounded-lg px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400";

export default function JawEditor({ kind, data, set, operatorName, token, onClose, onSaved, onAuthError }: {
  kind: JawKind; data: JawData; set: JawSet | null; operatorName: string | null; token: string | null;
  onClose: () => void; onSaved: (msg: string, no: number) => void; onAuthError: () => void;
}) {
  const NT = kind === "NT", isNew = !set;
  const free = useMemo(() => (NT ? freeAddresses(data) : []), [data, NT]);
  const [tmp, setTmp] = useState(-2);
  const [rows, setRows] = useState<Row[]>(() => {
    const r: Row[] = (set?.steps ?? []).map(t => {
      const u = NT ? set!.uses.filter(x => x.step === t.id).map(x => x.k) : [];
      return { key: t.id, id: t.id, o: { dia: t.dia, dep: t.dep, io: t.io, rem: t.rem ?? "" }, io: t.io, dia: raw(t.dia), dep: raw(t.dep), rem: t.rem ?? "", del: false, isNew: false, uses: [...u], uses0: [...u] };
    });
    if (isNew) r.push({ key: -1, id: null, o: { dia: null, dep: null, io: 0, rem: "" }, io: 0, dia: "", dep: "", rem: "", del: false, isNew: true, uses: [], uses0: [] });
    return r;
  });
  const h0 = { chuck: isNew ? "" : String(set!.chuck ?? ""), addr: isNew ? "" : raw(set!.addr), st: isNew ? "A" : set!.st };
  const [h, setH] = useState({ no: isNew ? String(nextNo(data)) : String(set!.no), chuck: h0.chuck, addr: isNew ? (NT ? raw(free[0] ?? "") : "") : h0.addr, st: h0.st });
  const juses0 = !NT && set ? set.uses.map(u => u.k) : [];
  const [juses, setJuses] = useState<number[]>([...juses0]);
  const [open, setOpen] = useState<number | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [kInput, setKInput] = useState<Record<string, string>>({});

  const dirty = (r: Row) => r.isNew || r.del || numOf(r.dia) !== r.o.dia || numOf(r.dep) !== r.o.dep || !!r.io !== !!r.o.io || (r.rem || "") !== (r.o.rem || "") || r.uses.join() !== r.uses0.join();
  // 必須: NT の新規行と元々 DIA があった行だけ(旧データは J の DIA・CHUCK がほぼ空欄のため J は必須なし)
  const missingDia = (r: Row) => NT && !r.del && (r.isNew || r.o.dia != null) && (r.dia === "" || isNaN(Number(r.dia)));
  const chuckRequired = NT && (isNew || h0.chuck !== "");
  const summary = (() => {
    const c = { add: 0, del: 0, mod: 0 };
    rows.forEach(r => { if (r.isNew && !r.del) c.add++; else if (r.del && !r.isNew) c.del++; else if (!r.isNew && dirty(r)) c.mod++; });
    const hd = h.chuck !== h0.chuck || h.addr !== h0.addr || h.st !== h0.st;
    const jd = juses.join() !== juses0.join();
    const badDia = rows.some(missingDia), badCh = chuckRequired && h.chuck === "", badNo = isNew && !Number(h.no);
    const parts: string[] = [];
    if (hd) parts.push(`${IDL(kind)}の情報`); if (c.mod) parts.push(`修正 ${c.mod}行`); if (c.add) parts.push(`追加 ${c.add}行`); if (c.del) parts.push(`削除 ${c.del}行`); if (jd) parts.push("K_ID");
    return { parts, bad: badDia || badCh || badNo, badDia, badCh, any: parts.length > 0 || isNew };
  })();

  const upd = (key: number, p: Partial<Row>) => setRows(rs => rs.map(r => (r.key === key ? { ...r, ...p } : r)));
  const addRow = () => {
    const key = tmp; setTmp(tmp - 1);
    setRows(rs => [...rs, { key, id: null, o: { dia: null, dep: null, io: 0, rem: "" }, io: 0, dia: "", dep: "", rem: "", del: false, isNew: true, uses: [], uses0: [] }]);
    setTimeout(() => { const ins = document.querySelectorAll<HTMLInputElement>("[data-jaw-editor] input[data-f=dia]"); ins[ins.length - 1]?.focus(); }, 0);
  };
  const delRow = (r: Row) => { if (r.isNew) setRows(rs => rs.filter(x => x.key !== r.key)); else { upd(r.key, { del: true }); if (open === r.key) setOpen(null); } };
  const addK = (target: "J" | number) => {
    const id = String(target), k = Number(kInput[id]);
    if (!Number.isInteger(k) || k <= 0) return;
    if (target === "J") setJuses(l => (l.includes(k) ? l : [...l, k]));
    else setRows(rs => rs.map(r => (r.key === target && !r.uses.includes(k) ? { ...r, uses: [...r.uses, k] } : r)));
    setKInput(s => ({ ...s, [id]: "" }));
  };
  const rmK = (target: "J" | number, i: number) => {
    if (target === "J") setJuses(l => l.filter((_, j) => j !== i));
    else setRows(rs => rs.map(r => (r.key === target ? { ...r, uses: r.uses.filter((_, j) => j !== i) } : r)));
  };
  const cancel = () => {
    if ((!isNew && summary.parts.length) || (isNew && rows.some(r => r.dia !== ""))) setConfirm(true);
    else onClose();
  };
  const save = async () => {
    setSaving(true); setErr(null);
    const body = {
      ...(isNew ? { no: Number(h.no) } : {}),
      chuck: h.chuck, address: NT && h.addr !== "" ? Number(h.addr) : null, status: h.st,
      rows: rows.filter(r => !(r.isNew && r.del)).map(r => ({ jawId: r.id, del: r.del, dia: numOf(r.dia), depth: numOf(r.dep), io: !!r.io, remarks: r.rem, uses: NT ? r.uses : [] })),
      ...(!NT ? { juses } : {}),
    };
    try {
      const res = isNew ? await jawsApi.create(kind, body, token) : await jawsApi.update(kind, set!.no, body, token);
      onSaved(res.data.message, isNew ? Number(h.no) : set!.no);
    } catch (e: any) {
      if (e?.response?.status === 401) { onAuthError(); return; }
      const m = e?.response?.data?.message ?? "保存できませんでした";
      setErr(Array.isArray(m) ? m.join(", ") : String(m));
    } finally { setSaving(false); }
  };

  const lab = "text-xs font-bold text-slate-500 block mb-1";
  const chg = (on: boolean) => (on ? "!border-amber-400 bg-amber-50" : "");
  const tag = (r: Row) => r.del ? <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-red-100 text-red-700">削除予定</span>
    : r.isNew ? <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">新規</span>
    : dirty(r) ? <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">変更あり</span> : null;
  const usesBox = (list: number[], title: string, target: "J" | number) => (
    <div className="border border-teal-200 bg-white rounded-lg p-3">
      <div className="text-xs font-bold text-slate-600 mb-2">{title} <span className="font-normal text-slate-400 font-mono">T-USE_ID SUB</span></div>
      <div className="flex flex-wrap gap-1.5 mb-2">
        {list.length ? list.map((k, i) => (
          <span key={`${k}-${i}`} className="inline-flex items-center gap-1 text-xs font-mono bg-slate-100 border border-slate-200 rounded px-2 py-0.5">{k}
            <button type="button" onClick={() => rmK(target, i)} title="この K_ID を外す" className="text-slate-400 hover:text-red-600">✕</button></span>
        )) : <span className="text-xs text-slate-400">まだありません</span>}
      </div>
      <form onSubmit={e => { e.preventDefault(); addK(target); }} className="flex gap-2 items-center">
        <input type="number" value={kInput[String(target)] ?? ""} onChange={e => setKInput(s => ({ ...s, [String(target)]: e.target.value }))} placeholder="K_ID を入力" className={`${inp} w-[140px] font-mono`} />
        <button className="text-xs px-3 py-1.5 bg-teal-600 text-white rounded-lg font-bold">追加</button>
        <span className="text-[10px] text-slate-400">入力して Enter でも追加できます</span>
      </form>
    </div>
  );
  const step = (n: number, t: string) => (
    <div className="flex items-center gap-2"><span className="w-6 h-6 rounded-full bg-[#1b2a41] text-white text-xs font-bold flex items-center justify-center shrink-0">{n}</span><span className="text-xs text-slate-700">{t}</span></div>
  );
  const cols = NT ? 8 : 7;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" data-jaw-editor>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="bg-slate-800 px-6 py-4 shrink-0">
          <h2 className="text-white font-bold text-lg">{isNew ? `F-${NT ? "NT" : "J"}_ID — 新規レコード` : `F-${NT ? "NT" : "J"}_ID — ${IDL(kind)} ${set!.no} の編集`}</h2>
          <p className="text-slate-400 text-xs mt-1">担当者: {operatorName ?? "—"} ／ 保存すると変更履歴に残ります</p>
        </div>
        <div className="overflow-y-auto flex-1 p-6">
          <div className="grid grid-cols-3 gap-3 bg-slate-50 border border-slate-200 rounded-lg px-4 py-2.5 mb-5">
            {step(1, `上の段: ${IDL(kind)} の CHUCK・ADDRESS を直す`)}{step(2, "表: JAW_ID の行を直す・行追加・削除")}{step(3, `右下の「${isNew ? "登録する" : "更新"}」でまとめて保存`)}
          </div>
          <div className={`grid ${NT ? "grid-cols-4" : "grid-cols-3"} gap-4 mb-5`}>
            <div><label className={lab}>{IDL(kind)}</label>
              {isNew ? <><input type="number" value={h.no} onChange={e => setH({ ...h, no: e.target.value })} className={`${inp} w-full font-mono ${!Number(h.no) ? "!border-red-500" : ""}`} />
                <div className="text-[10px] text-slate-400 mt-1">空いている番号を入れています（手入力で変更可）</div></>
                : <div className="font-mono font-bold text-teal-700 text-2xl leading-9">{set!.no}</div>}
            </div>
            <div><label className={lab}>CHUCK</label>
              <select value={h.chuck} onChange={e => setH({ ...h, chuck: e.target.value })} className={`${inp} w-full bg-white ${chuckRequired && h.chuck === "" ? "!border-red-500" : ""} ${chg(!isNew && h.chuck !== h0.chuck)}`}>
                <option value="" />
                {(CH_REG.includes(h0.chuck) || h0.chuck === "" ? CH_REG : [h0.chuck, ...CH_REG]).map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            {NT && <div><label className={lab}>ADDRESS: @</label>
              <input type="number" value={h.addr} onChange={e => setH({ ...h, addr: e.target.value })} className={`${inp} w-full font-mono ${chg(!isNew && h.addr !== h0.addr)}`} />
              {isNew && free.length > 0 && <div className="flex flex-wrap gap-1 mt-1.5">
                {free.slice(0, 8).map(a => <button key={a} type="button" onClick={() => setH({ ...h, addr: String(a) })} className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-teal-300 bg-teal-50 text-teal-700 hover:bg-teal-100">@{a}</button>)}
                <span className="text-[10px] text-slate-400 self-center">空き番地 <span className="newtag">追加</span></span></div>}
            </div>}
            <div><label className={lab}>状態 <span className="newtag">追加</span></label>
              <select value={h.st} onChange={e => setH({ ...h, st: e.target.value })} className={`${inp} w-full bg-white ${chg(!isNew && h.st !== h0.st)}`}>
                {Object.entries(ST).map(([k, x]) => <option key={k} value={k}>{x[0]}</option>)}
              </select>
            </div>
          </div>
          <div className="flex items-center mb-1.5"><span className="text-xs font-bold text-slate-600 font-mono">F-{NT ? "" : "J-"}JAW_ID SUB</span><span className="text-[10px] text-slate-400 ml-2">セルをそのまま書き換えます。変えたセルは黄色になります</span></div>
          <div className="border border-slate-200 rounded-lg overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#1b2a41] text-white"><tr>{[NT ? "JAW_ID:" : "J_JAW_ID", "IO", "DIA", "DEPTH", "REMARKS", ...(NT ? ["加工ID"] : []), "", ""].map((x, i) => <th key={i} className="px-2 py-2 text-left font-bold whitespace-nowrap">{x}</th>)}</tr></thead>
              <tbody>
                {rows.map((r, i) => r.del ? (
                  <tr key={r.key} className="bg-red-50/60 text-slate-400">
                    <td className="px-2 py-2 font-mono line-through">{r.id ?? "(新規)"}</td>
                    <td colSpan={NT ? 5 : 4} className="px-2 py-2 line-through">IO {r.io ? "ON" : "OFF"} ／ DIA {r.dia} ／ DEPTH {r.dep} ／ {r.rem}</td>
                    <td className="px-2 py-2">{tag(r)}</td>
                    <td className="px-2 py-2 text-right"><button type="button" onClick={() => upd(r.key, { del: false })} className="text-xs font-bold px-2.5 py-1 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50">元に戻す</button></td>
                  </tr>
                ) : [
                  <tr key={r.key} className={`${open === r.key ? "bg-teal-50" : i % 2 ? "bg-slate-50" : "bg-white"} align-middle`}>
                    <td className="px-2 py-1.5 font-mono font-bold text-xs whitespace-nowrap">{r.id ?? <span className="text-slate-400 font-normal">登録時に採番</span>}</td>
                    <td className="px-2 py-1.5 text-center">
                      <label className={`inline-flex items-center gap-1 cursor-pointer ${!r.isNew && !!r.io !== !!r.o.io ? "bg-amber-50 rounded px-1 ring-1 ring-amber-400" : ""}`}>
                        <input type="checkbox" checked={!!r.io} onChange={e => upd(r.key, { io: e.target.checked ? 1 : 0 })} className="accent-slate-700 w-4 h-4" />
                        <span className="text-[10px] text-slate-500">{r.io ? "ON" : "OFF"}</span></label>
                    </td>
                    <td className="px-2 py-1.5"><input data-f="dia" type="number" step="0.01" value={r.dia} onChange={e => upd(r.key, { dia: e.target.value })} className={`${inp} font-mono w-[84px] ${chg(!r.isNew && numOf(r.dia) !== r.o.dia)} ${missingDia(r) ? "!border-red-500 bg-red-50" : ""}`} /></td>
                    <td className="px-2 py-1.5"><input type="number" step="0.01" value={r.dep} onChange={e => upd(r.key, { dep: e.target.value })} className={`${inp} font-mono w-[76px] ${chg(!r.isNew && numOf(r.dep) !== r.o.dep)}`} /></td>
                    <td className="px-2 py-1.5"><input value={r.rem} onChange={e => upd(r.key, { rem: e.target.value })} className={`${inp} w-full min-w-[160px] ${chg(!r.isNew && (r.rem || "") !== (r.o.rem || ""))}`} /></td>
                    {NT && <td className="px-2 py-1.5"><button type="button" onClick={() => setOpen(open === r.key ? null : r.key)} className={`whitespace-nowrap text-xs font-bold px-2.5 py-1 rounded border ${open === r.key ? "bg-[#1b2a41] text-white border-[#1b2a41]" : "bg-white text-slate-700 border-slate-300 hover:bg-slate-50"}`}>加工ID <span className="font-mono">{r.uses.length}</span> {open === r.key ? "▲" : "▼"}</button></td>}
                    <td className="px-2 py-1.5">{tag(r)}</td>
                    <td className="px-2 py-1.5 text-right"><button type="button" onClick={() => delRow(r)} className="whitespace-nowrap text-xs font-bold px-2.5 py-1 rounded border border-red-200 bg-red-50 text-red-600 hover:bg-red-100">削除</button></td>
                  </tr>,
                  open === r.key ? <tr key={`${r.key}-u`} className="bg-teal-50"><td /><td colSpan={cols - 1} className="px-2 pb-3">{usesBox(r.uses, `この JAW_ID: ${r.id ?? "(新規)"} を使う K_ID`, r.key)}</td></tr> : null,
                ])}
              </tbody>
            </table>
          </div>
          <button type="button" onClick={addRow} className="mt-2 text-xs font-bold px-3 py-1.5 rounded-lg border border-dashed border-teal-500 text-teal-700 hover:bg-teal-50">＋ 行追加</button>
          {!NT && <div className="mt-5">{usesBox(juses, "この J_ID を使う K_ID", "J")}</div>}
          {err && <p className="mt-4 text-red-600 text-sm bg-red-50 rounded-lg px-4 py-2">{err}</p>}
        </div>
        <div className="px-6 py-3 border-t border-slate-100 flex justify-end gap-2 shrink-0">
          <div className={`mr-auto self-center text-xs ${summary.bad ? "text-red-600 font-bold" : "text-slate-500"}`}>
            {summary.bad ? `未入力の必須項目があります（${summary.badCh ? "CHUCK " : ""}${summary.badDia ? "DIA" : ""}${isNew && !Number(h.no) ? ` ${IDL(kind)}` : ""}）`
              : summary.parts.length ? "保存前の変更: " + summary.parts.join("・") : "変更はまだありません"}
          </div>
          {confirm ? <>
            <span className="self-center text-xs font-bold text-red-600">変更を破棄して閉じますか？</span>
            <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg bg-red-600 text-white text-sm font-bold">破棄して閉じる</button>
            <button type="button" onClick={() => setConfirm(false)} className="px-4 py-2 rounded-lg border border-slate-300 text-slate-600 text-sm">編集に戻る</button>
          </> : <>
            <button type="button" onClick={cancel} className="px-5 py-2 rounded-lg border border-slate-300 text-slate-600 text-sm font-medium hover:bg-slate-50">キャンセル</button>
            <button type="button" onClick={save} disabled={summary.bad || !summary.any || saving} className="px-5 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-sm font-bold disabled:bg-slate-300 disabled:cursor-not-allowed">{saving ? "保存中..." : isNew ? "登録する" : "更新"}</button>
          </>}
        </div>
      </div>
    </div>
  );
}
