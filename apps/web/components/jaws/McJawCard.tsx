"use client";
// MC 詳細「マシニングデータ」タブ: この加工ID(K_ID)を登録している NT_ID / J_ID(追加機能)
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { jawsApi, JawByK } from "@/lib/api";
import { IDL, raw } from "@/lib/jaws";
import { useJawsEnabled } from "@/lib/hooks/useJawsEnabled";

export default function McJawCard({ machiningId }: { machiningId: number }) {
  const router = useRouter();
  const enabled = useJawsEnabled();
  const [rows, setRows] = useState<JawByK[] | null>(null);
  useEffect(() => { if (enabled) jawsApi.byK(machiningId).then(r => setRows(r.data)).catch(() => setRows([])); }, [machiningId, enabled]);
  if (!enabled) return null;
  return (
    <div className="bg-white rounded-xl border border-slate-200 overflow-hidden" data-testid="mc-jaw-card">
      <div className="bg-slate-50 px-4 py-2 border-b border-slate-200 flex items-center gap-2">
        <span className="text-xs font-bold text-slate-600">NT-ID / J-ID</span>
        <span className="text-[10px] text-slate-400 ml-auto">この加工ID(K_ID)を登録している NT_ID / J_ID</span>
      </div>
      <div className="divide-y divide-slate-100">
        {rows == null ? <div className="px-4 py-3 text-xs text-slate-400">読み込み中…</div>
          : rows.length === 0 ? <div className="px-4 py-3 text-xs text-slate-400">登録なし</div>
          : rows.map((r, i) => (
            <div key={i} className="px-4 py-3 flex items-center gap-3 flex-wrap">
              <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-violet-100 text-violet-700 font-mono">{IDL(r.kind)} {r.no}</span>
              {r.chuck != null && r.chuck !== "" && <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-teal-100 text-teal-700">CHUCK {raw(r.chuck)}</span>}
              {r.kind === "NT" && <span className="font-mono text-xs text-slate-500">ADDRESS: @{raw(r.address)}</span>}
              {r.status !== "A" && <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${r.status === "D" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-700"}`}>{r.status === "D" ? "廃棄" : "所在不明"}</span>}
              {r.jaw_id != null && <span className="text-xs text-slate-700"><b className="font-mono">JAW_ID: {r.jaw_id}</b> DIA <span className="font-mono font-bold">{raw(r.dia)}</span> DEPTH <span className="font-mono">{raw(r.depth)}</span> IO <input type="checkbox" disabled checked={!!r.io} readOnly className="accent-slate-700 align-middle" /></span>}
              <span className="text-xs text-slate-400 truncate min-w-0 flex-1">{r.remarks ?? ""}</span>
              <button onClick={() => router.push(`/mc/jaws?kind=${r.kind}&no=${r.no}`)} className="text-[10px] font-bold px-2 py-1 rounded border border-teal-300 bg-teal-50 text-teal-700 hover:bg-teal-100">開く →</button>
            </div>
          ))}
      </div>
    </div>
  );
}
