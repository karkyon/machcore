// NAMA-TUME(生爪・治具) の画面共通処理
// 項目名・値の表記は旧ACCESS(NAMA-TUME.mdb)のまま使う(NT_ID, CHUCK, ADDRESS, JAW_ID, DIA, DEPTH, IO, REMARKS, K_ID)。
import type { JawKind, JawListResponse } from "./api";

export type JawStep = { id: number; dia: number | null; dep: number | null; io: number; rem: string };
export type JawUse = { k: number; step: number | null };
export type JawSet = { no: number; chuck: string | null; addr: number | null; st: string; steps: JawStep[]; uses: JawUse[] };
export type JawData = { kind: JawKind; map: Map<number, JawSet>; maxJawId: number };

// F1-DIA / F-J_DIA の CHUCK コンボ(検索)
export const CH_DIA: Record<JawKind, number[]> = { NT: [4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20], J: [7, 8, 9, 10, 12, 14, 16, 18, 20] };
// F-NT_ID / F-J_ID の CHUCK コンボ(登録)
export const CH_REG = ["3", "4", "5", "6", "7", "8", "9", "10", "12", "18", "治具"];
// 状態(追加機能)
export const ST: Record<string, [string, string]> = {
  A: ["使用中", "bg-emerald-100 text-emerald-700"],
  D: ["廃棄", "bg-red-100 text-red-700"],
  M: ["所在不明", "bg-amber-100 text-amber-700"],
};
export const IDL = (k: JawKind) => (k === "NT" ? "NT_ID" : "J_ID");
export const IDL_SEARCH = (k: JawKind) => (k === "NT" ? "NT-ID" : "J-ID");
export const JW = (k: JawKind) => (k === "NT" ? "JAW_ID" : "J_JAW_ID");
export const raw = (v: unknown) => (v == null ? "" : String(v));

export function buildJawData(r: JawListResponse): JawData {
  const map = new Map<number, JawSet>();
  for (const s of r.sets) map.set(s[0], { no: s[0], chuck: s[1], addr: s[2], st: s[3], steps: [], uses: [] });
  for (const t of r.steps) { const s = t[1] == null ? undefined : map.get(t[1]); if (s) s.steps.push({ id: t[0], dia: t[2], dep: t[3], io: t[4], rem: t[5] ?? "" }); }
  for (const u of r.uses) { const s = u[0] == null ? undefined : map.get(u[0]); if (s) s.uses.push({ k: u[1], step: u[2] }); }
  return { kind: r.kind, map, maxJawId: r.maxJawId };
}

export type JawCrit = { no: number | null; k: number | null; ch: string; io: string; dia: number | null; tol: number; txt: string; all: boolean };
export type JawHit = { s: JawSet; hit: Set<number>; near: number };

/** 旧 F-RESULT の検索(CHUCK 一致 + IO 一致 + 径 ± 許容)に、NT_ID・K_ID・REMARKS の条件を足したもの */
export function searchJaws(d: JawData, c: JawCrit, sort: "near" | "no" | "addr"): JawHit[] {
  const out: JawHit[] = [];
  for (const s of d.map.values()) {
    if (c.no && s.no !== c.no) continue;
    if (!c.all && !c.no && s.st !== "A") continue;
    if (c.k && !s.uses.some(u => u.k === c.k)) continue;
    if (c.ch !== "" && String(s.chuck ?? "") !== c.ch) continue;
    const txt = c.txt.toLowerCase();
    const stepCrit = c.io !== "" || c.dia != null || !!txt;
    const hit = s.steps.filter(t =>
      (c.io === "" || String(t.io) === c.io) &&
      (c.dia == null || (!!t.dia && Math.abs(t.dia - c.dia) <= c.tol)) &&
      (!txt || (t.rem ?? "").toLowerCase().includes(txt)));
    if (stepCrit && !hit.length) continue;
    const near = c.dia == null ? 0 : Math.min(...hit.map(t => Math.abs((t.dia ?? 0) - c.dia!)));
    out.push({ s, hit: new Set(hit.map(t => t.id)), near });
  }
  out.sort((a, b) =>
    sort === "near" && c.dia != null ? a.near - b.near || a.s.no - b.s.no
    : sort === "addr" ? (a.s.addr ?? 1e9) - (b.s.addr ?? 1e9) || a.s.no - b.s.no
    : a.s.no - b.s.no);
  return out;
}

/** 新規登録の候補: NT_ID は最大+1、ADDRESS は廃棄・所在不明の NT_ID が空けた番地(追加機能) */
export function nextNo(d: JawData) { return Math.max(0, ...d.map.keys()) + 1; }
export function freeAddresses(d: JawData) {
  const sets = [...d.map.values()];
  const used = new Set(sets.filter(x => x.st === "A").map(x => x.addr));
  return [...new Set(sets.filter(x => x.st !== "A" && !!x.addr && !used.has(x.addr)).map(x => x.addr as number))].sort((a, b) => a - b);
}
