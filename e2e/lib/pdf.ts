// PDF の文字と位置を取り出す(pdfjs-dist)。y は下からの座標(pt)
export type PdfText = { page: number; str: string; x: number; y: number; w: number; h: number };
export async function pdfTexts(buf: Buffer): Promise<{ pages: number; items: PdfText[]; pageHeight: number }> {
  const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false }).promise;
  const items: PdfText[] = [];
  let pageHeight = 0;
  for (let p = 1; p <= doc.numPages; p++) {
    const pg = await doc.getPage(p);
    pageHeight = pg.getViewport({ scale: 1 }).height;
    const tc = await pg.getTextContent();
    for (const it of tc.items as any[]) {
      if (!it.str || !it.str.trim()) continue;
      items.push({ page: p, str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: it.height });
    }
  }
  return { pages: doc.numPages, items, pageHeight };
}
/** 同じ行(y がほぼ同じ)の文字をつなげた行テキスト */
export function lines(items: PdfText[], page?: number): { page: number; y: number; text: string }[] {
  const rows = new Map<string, { page: number; y: number; parts: PdfText[] }>();
  for (const it of items) {
    if (page && it.page !== page) continue;
    const key = `${it.page}:${Math.round(it.y)}`;
    const r = rows.get(key) ?? { page: it.page, y: it.y, parts: [] };
    r.parts.push(it); rows.set(key, r);
  }
  return [...rows.values()].sort((a, b) => a.page - b.page || b.y - a.y)
    .map(r => ({ page: r.page, y: r.y, text: r.parts.sort((a, b) => a.x - b.x).map(p => p.str).join(' ') }));
}
