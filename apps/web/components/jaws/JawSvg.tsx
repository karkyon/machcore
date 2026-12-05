"use client";
import type { JawSet, JawStep } from "@/lib/jaws";

/** チャックを上から見た図(イメージ)。CHUCK(インチ)の外周・爪3つ・選んだ JAW_ID の DIA */
export default function JawSvg({ s, t }: { s: JawSet; t: JawStep | null | undefined }) {
  const W = 220, H = 220, cx = 110, cy = 110;
  const chNum = Number(s.chuck);
  const chMm = Number.isFinite(chNum) && chNum > 0 ? chNum * 25.4 : Math.max((t?.dia || 100) * 1.5, 150);
  const k = 96 / (chMm / 2), R = (chMm / 2) * k;
  const d = t && t.dia ? t.dia : null;
  const r = d ? Math.min((d / 2) * k, R - 6) : null;
  const io = !!t?.io;
  const jaws = [-90, 30, 150].map(a => {
    const rad = (a * Math.PI) / 180, len = 26;
    const inner = r == null ? R * 0.35 : io ? Math.max(r - len, 6) : r;
    const x = cx + Math.cos(rad) * (inner + len / 2), y = cy + Math.sin(rad) * (inner + len / 2);
    return (
      <g key={a} transform={`translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${a + 90})`}>
        <rect x={-11} y={-len / 2} width={22} height={len} rx={2} fill="#0f766e" stroke="#134e4a" />
        <rect x={-11} y={io ? len / 2 - 5 : -len / 2} width={22} height={5} fill="#5eead4" />
      </g>
    );
  });
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-full">
      <defs>
        <marker id="jaw-ar" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" fill="#334155" />
        </marker>
      </defs>
      <circle cx={cx} cy={cy} r={R} fill="#f1f5f9" stroke="#94a3b8" strokeWidth={1.5} />
      <circle cx={cx} cy={cy} r={R * 0.18} fill="#e2e8f0" stroke="#cbd5e1" />
      {r != null && <circle cx={cx} cy={cy} r={r} fill={io ? "none" : "#ccfbf1"} stroke="#0d9488" strokeWidth={2} strokeDasharray={io ? "5 3" : "0"} />}
      {jaws}
      {r != null && (
        <>
          <line x1={cx - r} y1={cy + R * 0.62} x2={cx + r} y2={cy + R * 0.62} stroke="#334155" strokeWidth={1} markerStart="url(#jaw-ar)" markerEnd="url(#jaw-ar)" />
          <text x={cx} y={cy + R * 0.62 - 5} textAnchor="middle" fontSize={12} fontWeight={700} fill="#0f172a" style={{ paintOrder: "stroke", stroke: "#fff", strokeWidth: 4 }}>DIA {d}</text>
        </>
      )}
    </svg>
  );
}

export function JawSvgLegend() {
  return (
    <div className="text-[10px] leading-snug text-slate-500 px-1 pb-1 space-y-0.5">
      <div><span className="inline-block w-2.5 h-2.5 align-middle mr-1 rounded-sm bg-[#0f766e]" />爪の本体</div>
      <div><span className="inline-block w-2.5 h-2.5 align-middle mr-1 rounded-sm bg-[#5eead4]" />ワークに当たる面（IO OFF は中心側、ON は外側）</div>
      <div><span className="inline-block w-2.5 h-2.5 align-middle mr-1 rounded-full bg-[#ccfbf1] border border-teal-600" />選んだ JAW_ID の DIA</div>
      <div className="text-slate-400">形・大きさは実寸ではないイメージです</div>
    </div>
  );
}
