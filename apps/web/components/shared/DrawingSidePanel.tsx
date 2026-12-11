"use client";
// フィードバック No.36: Ridoc図面はヘッダの部品情報と同じ階層の情報のため、
// 「写真・図」タブではなく詳細画面の右半分に常に表示する（MC詳細・NC詳細で共用）。
// 画像をクリックすると従来の拡大表示（全画面モーダル）を開く。
import { useEffect, useState } from "react";
import { useLanguage } from "@/lib/i18n/LanguageContext";

type Doc = { index: number; name: string };

export default function DrawingSidePanel({
  apiBase,        // 例: /api/mc/123 , /api/nc/456
  drawingNo,
  docs,
  onOpen,         // 拡大表示（index を渡す）
}: {
  apiBase: string;
  drawingNo: string | null | undefined;
  docs: Doc[];
  onOpen: (index: number) => void;
}) {
  const { t: tr } = useLanguage();
  const list: Doc[] = docs.length > 0 ? docs : drawingNo ? [{ index: 0, name: drawingNo }] : [];
  const [pos, setPos] = useState(0);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  useEffect(() => { setPos(0); }, [apiBase, drawingNo, docs.length]);
  const cur = list[Math.min(pos, Math.max(0, list.length - 1))];
  useEffect(() => { setState("loading"); }, [cur?.index, apiBase]);

  return (
    <aside data-testid="drawing-side-panel"
      className="w-1/2 min-w-[420px] shrink-0 border-l border-slate-200 bg-white flex flex-col min-h-0">
      <div className="px-4 py-2 border-b border-slate-200 bg-slate-50 flex items-center gap-2 shrink-0">
        <span className="text-xs font-bold text-white bg-indigo-600 px-2.5 py-0.5 rounded-full">{tr("mcDetailPage.drawingBadge", "📋 図面")}</span>
        <span className="text-xs text-slate-500 font-mono truncate">{cur?.name || drawingNo || ""}</span>
        {list.length > 1 && (
          <span className="ml-auto flex items-center gap-1.5 shrink-0">
            <button onClick={() => setPos(p => Math.max(0, p - 1))} disabled={pos <= 0}
              className="px-2 py-0.5 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50 disabled:opacity-30">◀</button>
            <span className="text-xs font-mono text-slate-600 whitespace-nowrap">{pos + 1} / {list.length}</span>
            <button onClick={() => setPos(p => Math.min(list.length - 1, p + 1))} disabled={pos >= list.length - 1}
              className="px-2 py-0.5 text-xs font-bold rounded border bg-white text-slate-600 border-slate-300 hover:bg-slate-50 disabled:opacity-30">▶</button>
          </span>
        )}
      </div>
      <div className="flex-1 min-h-0 relative bg-slate-100 flex items-center justify-center">
        {!cur ? (
          <p className="text-sm text-slate-400">{tr("drawingPanel.noDrawingNo", "図面番号が登録されていません")}</p>
        ) : (
          <>
            {state === "loading" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-slate-400 pointer-events-none">
                <div className="w-8 h-8 border-2 border-slate-300 border-t-indigo-500 rounded-full animate-spin" />
                <span className="text-sm">{tr("mcDetailPage.fetchingDrawing", "図面を取得中…")}</span>
              </div>
            )}
            {state === "error" && (
              <p className="absolute text-sm text-slate-400">{tr("mcDetailPage.drawingUnavailable", "図面取得不可")}</p>
            )}
            <img
              key={`${apiBase}-${cur.index}`}
              src={`${apiBase}/drawing-image?imgType=ORG&index=${cur.index}`}
              alt={tr("mcDetailPage.drawingAlt", "図面 {no}").replace("{no}", drawingNo ?? "")}
              title={tr("mcDetailPage.clickToEnlarge", "クリックで拡大表示")}
              onLoad={() => setState("ok")}
              onError={() => setState("error")}
              onClick={() => onOpen(cur.index)}
              className={`max-w-full max-h-full object-contain cursor-zoom-in ${state === "ok" ? "" : "invisible"}`}
            />
          </>
        )}
      </div>
    </aside>
  );
}
