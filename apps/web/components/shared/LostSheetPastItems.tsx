"use client";
// [No.50] 作業記録なしで回収済みにした段取シートを、作業記録画面の「過去記録」に表示する。
// 作業記録は無いので開いて修正はできない(表示のみ)。いつ誰が出力し、いつ誰が・どの理由で回収したかを残す。
import { useLanguage } from "@/lib/i18n/LanguageContext";
import { toJstYearMonthDayTimeString } from "@/lib/dateUtils";

export type LostSheet = {
  id: number;
  printed_at: string;
  version?: string | null;
  operator_name?: string | null;
  lost_reason?: string | null;
  lost_detail?: string | null;
  lost_at?: string | null;
  lost_by_name?: string | null;
};

export function LostSheetPastItems({ sheets }: { sheets: LostSheet[] }) {
  const { t } = useLanguage();
  if (sheets.length === 0) return null;
  return (
    <div className="divide-y divide-slate-100 border-t border-slate-100" data-testid="lost-sheet-past-items">
      {[...sheets]
        .sort((a, b) => new Date(b.printed_at).getTime() - new Date(a.printed_at).getTime())
        .map(s => (
          <div key={s.id} className="px-3 py-2 text-xs bg-slate-50/60" data-testid="lost-sheet-past-item">
            <div className="font-bold text-slate-500">{toJstYearMonthDayTimeString(s.printed_at)}</div>
            <div className="text-slate-400">
              {t("lostSheetPast.printedBy", "出力")}: {s.operator_name ?? "—"}{s.version ? ` / Ver${s.version}` : ""}
            </div>
            <div className="mt-0.5 inline-block rounded bg-amber-100 text-amber-800 px-1.5 py-0.5 font-bold">
              {t("lostSheetPast.collectedWithoutRecord", "作業記録なしで回収")}: {s.lost_reason ?? t("lostSheetPast.reasonUnrecorded", "理由未記載")}
            </div>
            {s.lost_detail && <div className="text-slate-500 mt-0.5 break-all">{s.lost_detail}</div>}
            <div className="text-slate-400 mt-0.5">
              {t("lostSheetPast.collectedAt", "回収")}: {toJstYearMonthDayTimeString(s.lost_at) ?? "—"} {s.lost_by_name ?? ""}
            </div>
          </div>
        ))}
    </div>
  );
}
