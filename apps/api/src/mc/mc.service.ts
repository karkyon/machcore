import { ConflictException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { AppLoggerService } from '../common/app-logger.service';
import { appendDrawingPages } from '../common/drawing-pages';
import * as fs from 'fs';
import { execSync } from 'child_process';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { CreateMcDto } from './dto/create-mc.dto';
import { UpdateMcDto } from './dto/update-mc.dto';
import { CreateMcWorkRecordDto } from './dto/create-mc-work-record.dto';
import { SaveToolingDto } from './dto/save-tooling.dto';
import { SaveWorkOffsetsDto } from './dto/save-work-offsets.dto';
import { SaveIndexProgramsDto } from './dto/save-index-programs.dto';
import { PrintMcDto } from './dto/print-mc.dto';
import { calcProgramFileName, calcProgramFolderName, normalizeWpdExt } from './program-file-naming.util';
import { INITIAL_VERSION, bumpVersion } from '../common/version.util';
import { getSheetLang, embedSheetFont, applyTemplateLabels, machineLabel, sheetText, toolLabels, SheetLang } from '../common/setup-sheet-i18n';
import { getPrintMode, logPrintOutput, manualPrintResult, MANUAL_PRINT_MESSAGE, PrintMethod } from '../common/print-output.util';

/**
 * 段取シートPDFの印字テキストキット。
 * ・safe   : 制御文字を除去し、フォントに無い文字はNFKC正規化(それでも無ければ'?')して、行ごと消えるのを防ぐ
 * ・width  : 実フォントで文字幅を計測(推定幅による欄外はみ出しを防ぐ)
 * ・wrap   : 指定幅で折返し(改行は保持)
 * ・fitFs  : 1行で指定幅に収まるフォントサイズ
 * ・fitCell: 欄(幅×高さ)に全文が入るフォントサイズと行。入らなければ ok=false
 */
export function makePdfTextKit(font: any) {
  const fk: any = font?.embedder?.font;
  const has = (cp: number): boolean => {
    try { return !fk || typeof fk.hasGlyphForCodePoint !== 'function' || fk.hasGlyphForCodePoint(cp); }
    catch { return true; }
  };
  const safe = (s: any): string => {
    if (s == null) return '';
    let out = '';
    for (const ch of String(s).replace(/\r\n?/g, '\n').replace(/\t/g, '  ')) {
      const cp = ch.codePointAt(0) ?? 0;
      if (ch === '\n') { out += ch; continue; }
      if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || cp === 0xfeff) continue;
      if (has(cp)) { out += ch; continue; }
      const nf = ch.normalize('NFKC');
      out += (nf && [...nf].every(c => has(c.codePointAt(0) ?? 0))) ? nf : '?';
    }
    return out;
  };
  const width = (s: string, fs: number): number => {
    try { return font.widthOfTextAtSize(s, fs); }
    catch { return [...s].reduce((a, c) => a + (c.charCodeAt(0) > 0xff ? fs * 0.95 : fs * 0.55), 0); }
  };
  const wrap = (text: any, maxW: number, fs: number): string[] => {
    const out: string[] = [];
    for (const raw of safe(text).split('\n')) {
      if (!raw) { out.push(''); continue; }
      let cur = '';
      for (const ch of [...raw]) {
        if (cur && width(cur + ch, fs) > maxW) { out.push(cur); cur = ch; } else { cur += ch; }
      }
      if (cur) out.push(cur);
    }
    return out;
  };
  const fitFs = (text: any, fs: number, maxW: number, minFs = 4): number => {
    const t = safe(text).replace(/\n/g, ' ');
    let f = fs;
    while (f > minFs && width(t, f) > maxW) f = Math.max(minFs, f - 0.25);
    return f;
  };
  const fitCell = (text: any, fs: number, maxW: number, maxH: number, minFs = 3.5) => {
    for (let f = fs; f >= minFs - 1e-9; f -= 0.25) {
      const lines = wrap(text, maxW, f);
      if (lines.length * f * 1.15 <= maxH + 1e-6) return { fs: f, lines, ok: true };
    }
    return { fs: minFs, lines: wrap(text, maxW, minFs), ok: false };
  };
  return { safe, width, wrap, fitFs, fitCell };
}

/** ツーリング解析: 行パース中間型 */
type McParsedLine = {
  raw:      string;
  body:     string | null;
  comment:  string | null;
  skip:     boolean;
};

/** ツーリング解析: 工具エントリ型 */
export type McToolEntry = {
  raw_program_line: string;
  tool_no:          string | null;
  t_no:             string | null;
  tool_name:        string | null;
  length_offset_no: string | null;
  dia_offset_no:    string | null;
  d_value_content:  string | null;
  sub_pg_no:        string | null;
  note:             string | null;
  sort_order:       number;
};

@Injectable()
export class McService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: AppLoggerService,
    private readonly authService: AuthService,
  ) {}

  private cronTimer: NodeJS.Timeout | null = null;

  async onModuleInit() {
    // DB設定でCronを動的登録
    await this.reloadCronTimecards();
    // [No.37] cronは同一プロセス内のタイマーのため、生成時刻(既定5:00)以降にサーバーが
    // 再起動されるとその日のタイムカードが作られず「営業日なのに休日表示」になっていた。
    // 起動時に直近31日の営業日で未作成の日を補完する(起動処理は止めない)。
    void this.backfillTimecards(31).catch(e =>
      this.logger.error('TIMECARD', '起動時のタイムカード補完に失敗', { error: e?.message ?? String(e) }));
  }

  async reloadCronTimecards() {
    // 既存タイマーをクリア
    if (this.cronTimer) { clearTimeout(this.cronTimer); this.cronTimer = null; }

    const settings = await this.getSystemSettings();
    const enabled  = settings['cron_timecard_enabled'] !== 'false';
    const hour     = parseInt(settings['cron_timecard_hour'] ?? '5');
    const minute   = parseInt(settings['cron_timecard_minute'] ?? '0');

    if (!enabled) {
      this.logger.info('CRON', 'タイムカードCron 無効化済み');
      return;
    }

    this.scheduleCronTimecards(hour, minute);
    this.logger.info('CRON', `タイムカードCron 登録: ${hour}:${String(minute).padStart(2,'0')} 毎日`);
  }

  private scheduleCronTimecards(hour: number, minute: number) {
    const now  = new Date();
    // JST基準で次回実行時刻を計算（サーバーがUTCでも正しく動作）
    const nowJstMs = now.getTime() + 9 * 60 * 60 * 1000;
    const nowJst   = new Date(nowJstMs);
    const todayJst = `${nowJst.getUTCFullYear()}-${String(nowJst.getUTCMonth()+1).padStart(2,'0')}-${String(nowJst.getUTCDate()).padStart(2,'0')}`;
    // JST指定時刻をUTCに変換
    const next = new Date(`${todayJst}T${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}:00+09:00`);
    if (next <= now) next.setDate(next.getDate() + 1); // 過去なら翌日
    const ms = next.getTime() - now.getTime();

    this.cronTimer = setTimeout(async () => {
      const workDate = this.jstDateString(0);
      this.logger.info('CRON', `機械タイムカード自動生成 開始: ${workDate}`);
      try {
        // [No.37] 当日分に加え、取りこぼした直近の営業日も補完する。
        // 登録者は固定ID(1)ではなく実在する管理者(ADMIN001等)にする(DBによってはID=1が存在せず失敗していた)。
        const result = await this.backfillTimecards(31);
        this.logger.info('CRON', `機械タイムカード自動生成 完了: ${workDate}`, { created: result.created });
      } catch (e: any) {
        this.logger.error('CRON', `機械タイムカード自動生成 失敗: ${workDate}`, { error: e?.message ?? String(e) });
      }
      // 翌日の同時刻に再スケジュール
      this.scheduleCronTimecards(hour, minute);
    }, ms);
  }

  /** JSTでの YYYY-MM-DD（offsetDays日ずらし） */
  private jstDateString(offsetDays = 0): string {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }

  /** タイムカード自動生成の登録者: ADMIN001 → 有効なADMIN → 先頭ユーザー */
  private async resolveTimecardOperatorId(): Promise<number | null> {
    const a = await this.prisma.user.findFirst({ where: { employeeCode: 'ADMIN001' }, select: { id: true } });
    if (a) return a.id;
    const b = await this.prisma.user.findFirst({ where: { role: 'ADMIN', isActive: true }, orderBy: { id: 'asc' }, select: { id: true } });
    if (b) return b.id;
    const c = await this.prisma.user.findFirst({ orderBy: { id: 'asc' }, select: { id: true } });
    return c?.id ?? null;
  }

  /**
   * [No.37] 直近 days 日(今日を含む、既定は1か月分の31日)のうち、営業日なのにタイムカードが1件も無い日を補完する。
   * 1件でもある日は利用者が個別に削除・調整した可能性があるため触らない(cronの取りこぼし日だけ埋める)。
   */
  async backfillTimecards(days = 14): Promise<{ created: number }> {
    const opId = await this.resolveTimecardOperatorId();
    if (!opId) {
      this.logger.warn('TIMECARD', 'タイムカード補完: 登録者にできるユーザーが無いためスキップ');
      return { created: 0 };
    }
    let created = 0;
    const filled: string[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const wd = this.jstDateString(-i);
      const cnt = await this.prisma.machineTimecard.count({ where: { workDate: new Date(wd + 'T12:00:00Z') } });
      if (cnt > 0) continue;
      const r = await this.initTimecards(wd, opId);
      if (r.created > 0) { created += r.created; filled.push(wd); }
    }
    if (created > 0) this.logger.info('TIMECARD', `未作成だったタイムカードを補完: ${created}件`, { dates: filled });
    return { created };
  }

  /** [No.37] 期間内の休日(営業カレンダーで休日登録された日)を YYYY-MM-DD の配列で返す */
  async getTimecardHolidays(from: string, to: string): Promise<string[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? '')) return [];
    const rows = await this.prisma.businessCalendar.findMany({
      where: { isHoliday: true, workDate: { gte: new Date(from + 'T12:00:00Z'), lte: new Date(to + 'T12:00:00Z') } },
      select: { workDate: true },
      orderBy: { workDate: 'asc' },
    });
    return rows.map(r => r.workDate.toISOString().slice(0, 10));
  }

  async getSystemSettings(): Promise<Record<string, string>> {
    const rows = await this.prisma.systemSetting.findMany();
    return Object.fromEntries(rows.map(r => [r.key, r.value]));
  }

  async updateSystemSetting(key: string, value: string): Promise<void> {
    await this.prisma.systemSetting.upsert({
      where: { key },
      update: { value },
      create: { key, value },
    });
  }

  // ══════════════════════════════════════════
  // MC-01: 部品検索
  // ══════════════════════════════════════════
  async search(
    key: string,
    q: string,
    limit = 50,
    offset = 0,
    clientName?: string,
    machineId?: number,
    machineCode?: string,
  ) {
    const where: any = {};
    if (q && q.trim()) {
      const kw = q.trim();
      if (key === 'mcid') {
        const n = parseInt(kw);
        if (!isNaN(n)) where.legacyMcid = n;
      } else if (key === 'machining_id') {
        const n = parseInt(kw);
        if (!isNaN(n)) where.machiningId = n;
      } else if (key === 'part_id') {
        where.part = { partId: kw };
      } else if (key === 'drawing_no') {
        where.part = { drawingNo: { contains: kw, mode: 'insensitive' } };
      } else if (key === 'part_name') {
        where.part = { name: { contains: kw, mode: 'insensitive' } };
      } else {
        where.OR = [
          { part: { drawingNo: { contains: kw, mode: 'insensitive' } } },
          { part: { name:      { contains: kw, mode: 'insensitive' } } },
        ];
      }
    }
    if (clientName) where.part = { ...where.part, clientName: { contains: clientName, mode: 'insensitive' } };
    if (machineId)  where.machining = { ...where.machining, machineId };
    if (machineCode) where.machining = { ...where.machining, machine: { machineCode: { contains: machineCode, mode: 'insensitive' } } };

    const [rows, total] = await Promise.all([
      this.prisma.mcProgram.findMany({
        where, skip: offset, take: limit,
        orderBy: { id: 'asc' },
        include: {
          part:     { select: { drawingNo: true, name: true, clientName: true, partId: true } },
          machining: { select: { version: true, oNumber: true, cycleTimeSec: true, commonPartCode: true, mcProcessNo: true, machine: { select: { machineCode: true, machineName: true } } } },
        },
      }),
      this.prisma.mcProgram.count({ where }),
    ]);

    return {
      total, limit, offset,
      rows: rows.map(r => ({
        mc_id:         r.id,
        legacy_mcid:   r.legacyMcid ?? null,
        part_id:       r.part.partId ?? null,
        part_db_id:    r.partId,
        machining_id:  r.machiningId,
        drawing_no:    r.part.drawingNo,
        part_name:     r.part.name,
        client_name:   r.part.clientName,
        machine_code:  r.machining?.machine?.machineCode ?? null,
        machine_name:  r.machining?.machine?.machineName ?? null,
        version:       r.machining?.version ?? '1.0001',
        status:        r.status,
        o_number:      r.machining?.oNumber ?? null,
        cycle_time_sec: r.machining?.cycleTimeSec ?? null,
        common_part_code: r.machining?.commonPartCode ?? null,
        mc_process_no: r.machining?.mcProcessNo ?? null,
      })),
    };
  }

  // ══════════════════════════════════════════
  // MC-01c: 部品マスタ検索（新規登録用）
  // [v098] mc_programsとのJOINを行わず、部品マスタ(Part)を直接検索する。
  // これにより、まだ一度もMC情報が登録されていない部品(新規登録の対象と
  // なる部品)も検索結果に含まれる。部品マスタは外部システム
  // (scripts/sync_parts.pyにより同期)からの参照専用であり、本メソッドも
  // 読み取り専用(findMany)のみで一切書き込みを行わない。
  // ══════════════════════════════════════════
  async searchParts(key: string, q: string, limit = 50, offset = 0) {
    const where: any = { isActive: true };
    const kw = (q ?? '').trim();
    if (kw) {
      if (key === 'part_id') {
        where.partId = { contains: kw, mode: 'insensitive' };
      } else if (key === 'part_name') {
        where.name = { contains: kw, mode: 'insensitive' };
      } else {
        // drawing_no（デフォルト）
        where.drawingNo = { contains: kw, mode: 'insensitive' };
      }
    }
    const [rows, total] = await Promise.all([
      this.prisma.part.findMany({
        where, skip: offset, take: limit,
        orderBy: { drawingNo: 'asc' },
        select: { id: true, partId: true, drawingNo: true, name: true, clientName: true },
      }),
      this.prisma.part.count({ where }),
    ]);
    return {
      total, limit, offset,
      rows: rows.map(r => ({
        id:          r.id,
        part_id:     r.partId,
        drawing_no:  r.drawingNo,
        name:        r.name,
        client_name: r.clientName,
      })),
    };
  }

  // ══════════════════════════════════════════
  // 内部ヘルパ: 次の採番値を取得
  // 旧システム準拠: MCIDが唯一の採番源
  //   MAX(legacy_mcid, machiningId) + 1 が次番
  // ══════════════════════════════════════════
  private async calcNextId(): Promise<number> {
    const [aggL, aggM] = await Promise.all([
      this.prisma.mcProgram.aggregate({ _max: { legacyMcid:  true } }),
      this.prisma.mcProgram.aggregate({ _max: { machiningId: true } }),
    ]);
    return Math.max(aggL._max.legacyMcid ?? 0, aggM._max.machiningId ?? 0) + 1;
  }
  // ══════════════════════════════════════════
  // MC-01b: 次の加工ID候補
  // 旧システム準拠: MAX(legacy_mcid, machiningId)+1
  // ══════════════════════════════════════════
  async nextMachiningId() {
    const next = await this.calcNextId();
    return { next_machining_id: next };
  }

  // ══════════════════════════════════════════
  // MC-02: 最近のアクセス
  // ══════════════════════════════════════════
  async recent() {
    const logs = await this.prisma.operationLog.findMany({
      where:   { mcProgramId: { not: null } },
      take:    10,
      orderBy: { createdAt: 'desc' },
      select: {
        createdAt: true,
        user:      { select: { name: true } },
        mcProgram: {
          select: {
            id: true, legacyMcid: true, machiningId: true, status: true,
            part:     { select: { id: true, partId: true, drawingNo: true, name: true } },
            machining: { select: { version: true, oNumber: true, machine: { select: { machineCode: true } } } },
          },
        },
      },
    });
    return logs.map(l => ({
      mc_id:         l.mcProgram?.id,
      legacy_mcid:   l.mcProgram?.legacyMcid ?? null,
      machining_id:  l.mcProgram?.machiningId ?? null,
      part_id:       l.mcProgram?.part.partId ?? null,
      drawing_no:    l.mcProgram?.part.drawingNo,
      part_name:     l.mcProgram?.part.name,
      machine_code:  l.mcProgram?.machining?.machine?.machineCode ?? null,
      version:       l.mcProgram?.machining?.version ?? '1.0001',
      status:       l.mcProgram?.status,
      operator_name: l.user?.name,
      accessed_at:  l.createdAt,
    }));
  }

  /** Ridoc図面プロキシ用: mc_id → {drawingNo} */
  async findPartDrawingNo(mcId: number): Promise<{ drawingNo: string | null } | null> {
    const r = await this.prisma.mcProgram.findUnique({
      where: { id: mcId },
      select: { part: { select: { drawingNo: true } } },
    });
    if (!r) return null;
    return { drawingNo: r.part.drawingNo || null };
  }

  // ══════════════════════════════════════════
  // MC-03: MC詳細取得
  // ══════════════════════════════════════════
  async findOne(id: number) {
    const r = await this.prisma.mcProgram.findUnique({
      where: { id },
      include: {
        part:      true,
        machining: { include: {
          machine:      true,
          pgCreator:    { select: { id: true, name: true } },
          creator:      { select: { id: true, name: true } },
          tooling:      { orderBy: { sortOrder: 'asc' } },
          workOffsets:  { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] },
          indexPrograms: { orderBy: { sortOrder: 'asc' } },
        } },
        registrar: { select: { id: true, name: true } },
        approver:  { select: { id: true, name: true } },
        files:     { where: { isDeleted: false }, orderBy: { uploadedAt: 'desc' },
                      include: { uploader: { select: { id: true, name: true } } } },
      },
    });
    if (!r) throw new NotFoundException(`MC_id ${id} が存在しません`);

    // 同一部品の全工程（フローティングパネル用）
    // part.partId（部品ID文字列）で絞ることで移行バグの影響を受けない
    const processes = await this.prisma.mcProgram.findMany({
      where:   { part: { partId: r.part.partId } },
      orderBy: { id: 'asc' },
      select: {
        id: true, legacyMcid: true, machiningId: true, status: true,
        // [No.109] 工程切り替えで「機械コード <機種名>」を出すため機種名も返す
        machining: { select: { version: true, mcProcessNo: true, machine: { select: { machineCode: true, machineName: true } } } },
      },
    });

    // 共通加工グループ（同一machiningId＝参照表示のみ）
    const commonGroup = await this.prisma.mcProgram.findMany({
      where:   { machiningId: r.machiningId },
      orderBy: { id: 'asc' },
      select: {
        id: true, legacyMcid: true, machiningId: true, status: true,
        part:     { select: { drawingNo: true, name: true, clientName: true, partId: true } },
        machining: { select: { version: true } },
      },
    });

    const mach = (r as any).machining ?? {};
    return {
      ...r,
      // machining フィールドを平坦化（フロント後方互換）
      version:        mach.version        ?? '1.0001',
      machine:        mach.machine        ?? null,
      oNumber:        mach.oNumber        ?? null,
      clampNote:      mach.clampNote      ?? null,
      cycleTimeSec:   mach.cycleTimeSec   ?? null,
      mcProcessNo:    mach.mcProcessNo    ?? null,
      fileName:       mach.fileName       ?? null,
      folder1:        mach.folder1        ?? null,
      folder2:        mach.folder2        ?? null,
      nt1:            mach.nt1            ?? null,
      nt2:            mach.nt2            ?? null,
      nt3:            mach.nt3            ?? null,
      nt4:            mach.nt4            ?? null,
      hasIndexProgram: mach.hasIndexProgram ?? false,
      hasWorkOffset:  mach.hasWorkOffset  ?? false,
      rc:             mach.rc             ?? 0,
      pgIsFolder:     mach.pgIsFolder     ?? false,
      pgFolderName:   mach.pgFolderName   ?? null,
      pgCreatedBy:    mach.pgCreatedBy    ?? null,
      pgUpdatedAt:    mach.pgUpdatedAt    ?? null,
      creatorId:      mach.creatorId      ?? null,
      sheetCreatedAt: mach.sheetCreatedAt ?? null,
      commonPartCode: mach.commonPartCode ?? null,
      pgCreator:      mach.pgCreator      ?? null,
      creator:        mach.creator        ?? null,
      tooling:        (r as any).machining?.tooling       ?? [],
      workOffsets:    (r as any).machining?.workOffsets ?? [],
      indexPrograms:  (r as any).machining?.indexPrograms ?? [],
      files: r.files.map((f: any) => ({
        ...f,
        file_type:      f.fileType,
        original_name:  f.originalName,
        stored_name:    f.storedName,
        mime_type:      f.mimeType,
        file_path:      f.filePath,
        thumbnail_path: f.thumbnailPath,
        file_size:      f.fileSize,
        uploaded_by:    f.uploader?.name ?? null,
        uploaded_at:    f.uploadedAt,
      })),
      processes: processes.map((p: any) => ({
        ...p,
        version:     p.machining?.version     ?? '1.0001',
        mcProcessNo: p.machining?.mcProcessNo ?? null,
        machine:     p.machining?.machine     ?? null,
      })),
      commonGroup: commonGroup.map((cg: any) => ({
        ...cg,
        version: cg.machining?.version ?? '1.0001',
      })),
    };
  }

  // ══════════════════════════════════════════
  // プログラムファイル名/フォルダ名の自動算出(唯一の実装)
  // 機械マスタ(Machine.pgIsFolder)に基づき、単体ファイルなら加工IDの下4桁を
  // fileNameに、フォルダ単位なら "{加工ID}.WPD" をpgFolderNameに設定する。
  // create()/previewNew()/createAndPrint()の3箇所で重複実装しないこと。
  // (フロント側の同等ロジックは apps/web/lib/programFileNaming.ts)
  // ══════════════════════════════════════════
  private async resolveProgramNaming(machineId: number | null | undefined, machiningId: number): Promise<{
    fileName: string | null;
    pgIsFolder: boolean;
    pgFolderName: string | null;
  }> {
    let pgIsFolder = false;
    if (machineId) {
      const machine = await this.prisma.machine.findUnique({ where: { id: machineId }, select: { pgIsFolder: true } });
      pgIsFolder = !!machine?.pgIsFolder;
    }
    if (pgIsFolder) {
      return { fileName: null, pgIsFolder: true, pgFolderName: calcProgramFolderName(machiningId) };
    }
    return { fileName: calcProgramFileName(machiningId), pgIsFolder: false, pgFolderName: null };
  }

  // ══════════════════════════════════════════
  // MC-04: 新規登録
  // ══════════════════════════════════════════
  async create(dto: CreateMcDto, operatorId: number) {
    const part = await this.prisma.part.findUnique({ where: { id: dto.part_id } });
    if (!part) throw new NotFoundException(`part_id ${dto.part_id} が存在しません`);
    const naming = await this.resolveProgramNaming(dto.machine_id, dto.machining_id);

    return this.prisma.$transaction(async (tx) => {
      // McMachiningDetail が既存かチェック（共通部品登録時は作らない）
      const existingMach = await tx.mcMachiningDetail.findUnique({ where: { machiningId: dto.machining_id } });
      if (!existingMach) {
        await tx.mcMachiningDetail.create({
          data: {
            machiningId:   dto.machining_id,
            version:       INITIAL_VERSION,
            machineId:     dto.machine_id      ?? null,
            oNumber:       dto.o_number        ?? null,
            clampNote:     dto.clamp_note      ?? null,
            cycleTimeSec:  dto.cycle_time_sec  ?? null,
            mcProcessNo:   dto.mc_process_no   ?? null,
            fileName:      normalizeWpdExt(dto.file_name) ?? naming.fileName,
            pgIsFolder:    naming.pgIsFolder,
            pgFolderName:  naming.pgFolderName,
            commonPartCode: dto.common_part_code ?? null,
            creatorId:     operatorId,
          },
        });
      }
      const mc = await tx.mcProgram.create({
        data: {
          partId:        dto.part_id,
          machiningId:   dto.machining_id,
          machiningQty:  dto.machining_qty  ?? 1,
          note:          dto.note           ?? null,
          legacyMcid:    dto.machining_id,
          registeredBy:  operatorId,
          status:        'NEW',
        },
      });
      const mVer = (await tx.mcMachiningDetail.findUnique({ where: { machiningId: mc.machiningId }, select: { version: true } }))?.version ?? '1.0001';
      await tx.mcChangeHistory.create({
        data: {
          mcProgramId:  mc.id,
          changeType:   'NEW_REGISTRATION',
          operatorId,
          versionAfter: mVer,
          content:      '新規登録',
        },
      });
      await tx.operationLog.create({
        data: { userId: operatorId, mcProgramId: mc.id, actionType: 'MC_EDIT_SAVE', metadata: { action: 'create' } },
      });
      return { mc_id: mc.id, message: 'MCプログラムを登録しました' };
    });
  }

  // ══════════════════════════════════════════
  // MC-05b: 終了確認（バージョンインクリ + 変更履歴登録）
  // ══════════════════════════════════════════
  async finalize(id: number, changeType: string, changeDetail: string | undefined, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({
      where: { id },
      include: { machining: true },
    });
    if (!mc) throw new NotFoundException(`MC_id ${id} が存在しません`);
    const mach = (mc as any).machining ?? {};

    // 規則は従来どおり(大変更/新規登録/試作登録=整数部+1・YYは00、それ以外=100分の1位+1)。
    // 浮動小数点計算でリビジョン(下2桁)が欠ける誤差があったため整数計算(common/version.util.ts)に変更。
    // [No.74] 「訂正」は入力ミスの訂正なのでバージョンを上げない(履歴には残す)
    const curVersion = (mc as any).machining?.version ?? '1.0001';
    const newVersion = changeType === '訂正' ? curVersion : bumpVersion(curVersion, changeType);
    const content    = `${changeType}${changeDetail ? ' ' + changeDetail : ''}`;

    return this.prisma.$transaction(async (tx) => {
      await tx.mcMachiningDetail.update({
        where: { machiningId: mc.machiningId },
        data:  { version: newVersion },
      });
      // [v093] 編集内容選択(終了確認)完了時は必ず承認待ちに戻す。
      // 旧承認情報は無効化し、再承認を必須とする(旧ACCESS「終了確認」仕様準拠)。
      // [v096] 「入力日」「オペレーター」も、この終了確認操作を行った
      // 認証済みユーザー・時刻を都度反映する。
      await tx.mcProgram.update({
        where: { id },
        data:  {
          status: 'PENDING_APPROVAL', approvedBy: null, approvedAt: null,
          preChangingStatus: null,
          registeredBy: operatorId, registeredAt: new Date(),
        },
      });
      await tx.mcChangeHistory.create({
        data: {
          mcProgramId:   id,
          changeType:    'CHANGE',
          operatorId,
          versionBefore: (mc as any).machining?.version ?? '1.0001',
          versionAfter:  newVersion,
          content,
        },
      });
      return { mc_id: id, version: newVersion, message: `${changeType}として登録しました(承認待ち)` };
    });
  }

  // ══════════════════════════════════════════
  // [No.76] プログラムファイル形式(単体ファイル/フォルダ単位)の切替
  //   登録済みのプログラムは形式が合わなくなるため未登録に戻す(mc_files を論理削除。実ファイルは消さない)。
  //   切替後に USB から登録し直す。切替えたことは変更履歴に残す。
  // ══════════════════════════════════════════
  async switchPgType(id: number, pgIsFolder: boolean, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id }, include: { machining: true } });
    if (!mc) throw new NotFoundException(`MC_id ${id} が存在しません`);
    const mach = (mc as any).machining ?? {};
    if (!!mach.pgIsFolder === pgIsFolder) return { pg_is_folder: pgIsFolder, removed_files: 0 };
    return this.prisma.$transaction(async (tx) => {
      const removed = await tx.mcFile.updateMany({
        where: { mcProgram: { machiningId: mc.machiningId }, fileType: 'PROGRAM', isDeleted: false },
        data:  { isDeleted: true },
      });
      await tx.mcMachiningDetail.update({
        where: { machiningId: mc.machiningId },
        data:  pgIsFolder
          ? { pgIsFolder: true,  pgFolderName: calcProgramFolderName(mc.machiningId), pgUpdatedAt: null }
          : { pgIsFolder: false, pgFolderName: null, fileName: calcProgramFileName(mc.machiningId), pgUpdatedAt: null },
      });
      await tx.mcChangeHistory.create({
        data: {
          mcProgramId: id, changeType: 'CHANGE', operatorId,
          versionBefore: mach.version ?? null, versionAfter: mach.version ?? null,
          content: `プログラムファイル形式を${pgIsFolder ? 'フォルダ単位' : '単体ファイル'}に変更(登録済みプログラム ${removed.count}件を未登録に戻した)`,
        },
      });
      return { pg_is_folder: pgIsFolder, removed_files: removed.count };
    });
  }

  // ══════════════════════════════════════════
  // MC-05: 更新
  // ══════════════════════════════════════════
  async update(id: number, dto: UpdateMcDto, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({
      where: { id },
      include: { machining: true },
    });
    if (!mc) throw new NotFoundException(`MC_id ${id} が存在しません`);
    const mach = (mc as any).machining ?? {};
    const verStr = mach.version ?? '1.0001';
    const verFloat = parseFloat(verStr) || 1.0001;
    const ver1 = Math.floor(verFloat);                           // 整数部
    const ver2 = Math.floor(verFloat * 100) - ver1 * 100;       // 100分の1
    const ver3 = Math.floor(verFloat * 10000) - ver1 * 10000 - ver2 * 100; // 10000分の1
    // update時はバージョンを変えない（finalizeで行う）
    const newVerFloat = verFloat; // 変更なし
    // フォーマット: "2.0000" 形式に
    const newVer1 = Math.floor(newVerFloat);
    const newVer2 = Math.round((newVerFloat - newVer1) * 10000);
    const newVersion = `${newVer1}.${String(newVer2).padStart(4, '0')}`;

    // [No.59] 単体ファイル/フォルダ単位は登録時の機械マスタで決めたままで、機械を変えても計算し直していなかった。
    //   機械を変えたときプログラムがまだ登録されていなければ(PG更新日時なし・プログラムファイルなし)、
    //   新しい機械のマスタ設定で形式とフォルダ名を決め直す(単体ファイル名は登録済みの値を残す)。
    let namingPatch: { pgIsFolder?: boolean; pgFolderName?: string | null; fileName?: string | null } = {};
    if (dto.machine_id !== undefined && dto.machine_id !== null && dto.machine_id !== mach.machineId && !mach.pgUpdatedAt) {
      const pgFiles = await this.prisma.mcFile.count({
        where: { mcProgram: { machiningId: mc.machiningId }, fileType: 'PROGRAM', isDeleted: false },
      });
      if (pgFiles === 0) {
        const naming = await this.resolveProgramNaming(dto.machine_id, mc.machiningId);
        if (naming.pgIsFolder !== !!mach.pgIsFolder) {
          namingPatch = naming.pgIsFolder
            ? { pgIsFolder: true,  pgFolderName: naming.pgFolderName }
            : { pgIsFolder: false, pgFolderName: null, fileName: mach.fileName ?? naming.fileName };
        }
      }
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.mcMachiningDetail.update({
        where: { machiningId: mc.machiningId },
        data: {
          ...namingPatch,
          machineId:      dto.machine_id      !== undefined ? dto.machine_id      : mach.machineId,
          mcProcessNo:    dto.mc_process_no   !== undefined ? dto.mc_process_no   : mach.mcProcessNo,
          oNumber:        dto.o_number        !== undefined ? dto.o_number        : mach.oNumber,
          clampNote:      dto.clamp_note      !== undefined ? dto.clamp_note      : mach.clampNote,
          cycleTimeSec:   dto.cycle_time_sec  !== undefined ? dto.cycle_time_sec  : mach.cycleTimeSec,
          commonPartCode: dto.common_part_code !== undefined ? dto.common_part_code : mach.commonPartCode,
          creatorId:      dto.creator_id      !== undefined ? dto.creator_id      : mach.creatorId,
          pgCreatedBy:    dto.pg_created_by   !== undefined ? dto.pg_created_by   : mach.pgCreatedBy,
          sheetCreatedAt: dto.sheet_created_at !== undefined
            ? (dto.sheet_created_at ? new Date(dto.sheet_created_at) : null)
            : mach.sheetCreatedAt,
          nt1: (dto as any).nt1 !== undefined ? (dto as any).nt1 : mach.nt1,
          nt2: (dto as any).nt2 !== undefined ? (dto as any).nt2 : mach.nt2,
          nt3: (dto as any).nt3 !== undefined ? (dto as any).nt3 : mach.nt3,
          nt4: (dto as any).nt4 !== undefined ? (dto as any).nt4 : mach.nt4,
        },
      });
      await tx.mcProgram.update({
        where: { id },
        data: {
          machiningQty: dto.machining_qty !== undefined ? dto.machining_qty : mc.machiningQty,
          note:         dto.note         !== undefined ? dto.note         : mc.note,
          status:       'CHANGING',
          // [BUGFIX 2026-09] 編集キャンセル(revert)時に正しい戻り先が分かるよう、
          // CHANGINGへ入る直前の実際のステータスをスナップショットしておく。
          // 既にCHANGING中の再保存(同一編集セッション内の複数回保存)では、
          // 最初のスナップショットを上書きしない。
          preChangingStatus: mc.status !== 'CHANGING' ? mc.status : (mc as any).preChangingStatus,
          // [v096] 「入力日」「オペレーター」は実際にこの保存操作を行った
          // 認証済みユーザー・時刻を都度反映する(旧ACCESS仕様準拠)。
          registeredBy: operatorId,
          registeredAt: new Date(),
        },
      });
      // 変更履歴はfinalize()で登録するためupdateでは登録しない
      await tx.operationLog.create({
        data: { userId: operatorId, mcProgramId: id, actionType: 'MC_EDIT_SAVE', metadata: { action: 'update' } },
      });
      return { mc_id: id, version: newVersion, message: '更新しました' };
    });
  }


  // ══════════════════════════════════════════
  // クランプマスタ取得
  // ══════════════════════════════════════════
  async getClampMaster() {
    const [vise, chuck, tsume, shiki, idx] = await Promise.all([
      this.prisma.clampVise.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
      this.prisma.clampChuck.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
      this.prisma.clampTsume.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
      this.prisma.clampShiki.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
      this.prisma.clampIndex.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
    ]);
    return { vise, chuck, tsume, shiki, index: idx };
  }

  // ══════════════════════════════════════════
  // MC-05c: 変更キャンセル（CHANGING → 前の状態に戻す）
  // ══════════════════════════════════════════
  async revert(id: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id } });
    if (!mc) throw new NotFoundException(`MC_id ${id} が存在しません`);
    if (mc.status !== 'CHANGING') {
      // CHANGINGでない場合はそのまま返す
      return { mc_id: id, message: 'ステータスはCHANGINGではありません', status: mc.status };
    }
    // [BUGFIX 2026-09] 従来は「承認者(approvedBy)がいればAPPROVED、
    // いなければNEW」という近似判定だけで戻し先を決めていたが、これだと
    // 一度もapproveされていない(が finalize済みでPENDING_APPROVALまで
    // 正規に育っている)レコードを編集→保存→キャンセルすると、
    // PENDING_APPROVALではなくNEWまで誤って巻き戻ってしまっていた。
    // update()が保存しておいた「編集セッション開始直前の実際のステータス」
    // (preChangingStatus)があれば最優先でそこへ戻す。このカラム導入以前に
    // CHANGINGになったレガシーレコード(値がnull)のみ、従来のapprovedBy
    // 判定にフォールバックする。
    const snapshot = (mc as any).preChangingStatus as string | null;
    const nextStatus = snapshot ?? (mc.approvedBy ? 'APPROVED' : 'NEW');
    await this.prisma.mcProgram.update({
      where: { id },
      data:  { status: nextStatus as any, preChangingStatus: null },
    });
    return { mc_id: id, message: '変更をキャンセルしました', status: nextStatus };
  }

  // ══════════════════════════════════════════
  // MC-06: 承認
  // ══════════════════════════════════════════
  async approve(id: number, operatorId: number, password: string) {
    // [v094] 承認資格(canApprove)を持つ本人のパスワードをその場で検証する。
    await this.authService.verifyApprover(operatorId, password);
    const mc = await this.prisma.mcProgram.findUnique({
      where: { id },
      include: { machining: true },
    });
    if (!mc) throw new NotFoundException(`MC_id ${id} が存在しません`);
    const mach = (mc as any).machining ?? {};
    if (mc.status === 'APPROVED') {
      throw new Error('既に承認済みです');
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.mcProgram.update({
        where: { id },
        data: {
          status:     'APPROVED',
          approvedBy: operatorId,
          approvedAt: new Date(),
        },
      });
      await tx.mcChangeHistory.create({
        data: {
          mcProgramId:   id,
          changeType:    'APPROVAL',
          operatorId,
          versionBefore: (mc as any).machining?.version ?? null,
          versionAfter:  (mc as any).machining?.version ?? null,
          content:       '承認',
        },
      });
      await tx.operationLog.create({
        data: {
          userId:      operatorId,
          mcProgramId: id,
          actionType:  'MC_APPROVE',
          metadata:    { action: 'approve', version: (mc as any).machining?.version ?? '1.0001' },
        },
      });
      return { mc_id: id, message: '承認しました', version: (mc as any).machining?.version ?? '1.0001' };
    });
  }

  // ══════════════════════════════════════════
  // PGメタ更新(作成者/更新日時のみ)
  // ══════════════════════════════════════════
  // ★v092根本対応: 以前はここでpgIsFolder/pgFolderNameをアップロード時の実績値で
  //   上書きしていたが、v090以降これらは機械マスタ(Machine.pgIsFolder)に基づき
  //   新規登録時にresolveProgramNaming()で一度だけ確定する「唯一の真実」になった。
  //   アップロードの都度ここで上書きすると登録時の確定値と二重管理になり不整合の
  //   原因になるため、pgIsFolder/pgFolderNameの書き込みは廃止し、作成者/更新日時
  //   の記録のみを行う。
  async updatePgMeta(id: number, pgCreatedBy: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id }, select: { machiningId: true } });
    if (!mc) return;
    return this.prisma.mcMachiningDetail.update({
      where: { machiningId: mc.machiningId },
      data:  {
        pgCreatedBy,
        pgUpdatedAt: new Date(),
      },
    });
  }

  // ══════════════════════════════════════════
  // ツーリングデータ
  // ══════════════════════════════════════════
  async getTooling(mcId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id: mcId }, select: { machiningId: true } });
    if (!mc) return [];
    return this.prisma.mcTooling.findMany({
      where:   { machiningId: mc.machiningId },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async saveTooling(mcId: number, dto: SaveToolingDto, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id: mcId } });
    if (!mc) throw new NotFoundException(`MC_id ${mcId} が存在しません`);

    return this.prisma.$transaction(async (tx) => {
      await tx.mcTooling.deleteMany({ where: { machiningId: mc.machiningId } });
      if (dto.items.length > 0) {
        await tx.mcTooling.createMany({
          data: dto.items.map(item => ({
            machiningId:    mc.machiningId,
            sortOrder:      item.sort_order,
            toolNo:         item.tool_no,
            tNo:            item.t_no            ?? null,
            toolName:       item.tool_name       ?? null,
            diameter:       item.diameter        ?? null,
            lengthOffsetNo: item.length_offset_no ?? null,
            diaOffsetNo:    item.dia_offset_no   ?? null,
            dValueContent:  item.d_value_content ?? null,
            subPgNo:        item.sub_pg_no       ?? null,
            toolType:       item.tool_type       ?? null,
            note:           item.note            ?? null,
            rawProgramLine: item.raw_program_line ?? null,
          })),
        });
      }
      // RC自動更新: ツーリング本数 = 空白行以外の行数
      const filled = (v: unknown) => v != null && String(v).trim() !== '';
      const rcCount = dto.items.filter(it =>
        filled(it.tool_no) || filled(it.tool_name) || filled(it.t_no) || filled(it.length_offset_no) ||
        filled(it.dia_offset_no) || filled(it.d_value_content) || filled(it.sub_pg_no) ||
        filled(it.tool_type) || filled(it.note) || filled(it.diameter)).length;
      await tx.mcMachiningDetail.update({
        where: { machiningId: mc.machiningId },
        data:  { rc: rcCount },
      });
      await tx.operationLog.create({
        data: { userId: operatorId, mcProgramId: mcId, actionType: 'MC_EDIT_SAVE', metadata: { action: 'save_tooling' } },
      });
      return { mc_id: mcId, count: dto.items.length, message: 'ツーリングデータを保存しました' };
    });
  }

  /** ツーリングプログラムテキスト解析 v2
   *  after.pdf / group.pdf / XLSX仕様完全対応
   *  - Oグループ境界分割
   *  - /M0, M1/M01(ESCAPE), (GOTO***), G65P8001対応
   *  - 空欄圧縮（同一Nグループ内 SUB/コメント上詰め）
   *  - T番号循環シフト（先頭T+M6なしパターン対応）
   */
  parseToolingProgram(text: string) {

    // ─────────────────────────────────────────
    // ユーティリティ
    // ─────────────────────────────────────────

    /** 括弧コメントを抽出。{body, comment} を返す */
    const extractComment = (raw: string): { body: string; comment: string | null } => {
      const k1 = raw.indexOf('(');
      const k2 = raw.lastIndexOf(')');
      if (k1 === -1 || k2 < k1) return { body: raw, comment: null };
      const comment = raw.slice(k1 + 1, k2).trim();
      const body    = (raw.slice(0, k1) + raw.slice(k2 + 1)).trim();
      return { body, comment };
    };

    /** アドレス + 数字を抽出。例: "H1T2" → H="H1", T="T2" */
    const extractAddr = (str: string, addr: string): string | null => {
      const upper = str.toUpperCase();
      // [No.56/107] シーメンスでは TRAORI・CHF= 等の英字の途中の文字を拾わないよう、英字の直後でない位置だけを見る
      if (siemens) {
        if (addr.toUpperCase() === 'T') {
          const q = str.match(/(?:^|[^A-Za-z_])T\s*=\s*"([^"]+)"/);
          if (q) return q[1].trim();
        }
        const m = upper.match(new RegExp(`(?:^|[^A-Z_])${addr.toUpperCase()}\\s*=?\\s*(\\d+)`));
        return m ? `${addr.toUpperCase()}${m[1]}` : null;
      }
      const idx   = upper.indexOf(addr.toUpperCase());
      if (idx === -1) return null;
      let digits = '';
      for (let j = idx + addr.length; j < str.length; j++) {
        if (str[j] >= '0' && str[j] <= '9') digits += str[j];
        else break;
      }
      return digits ? `${addr.toUpperCase()}${digits}` : null;
    };

    /** サブプログラム番号抽出 (M98P / G65P / G66P) */
    const extractSubPg = (body: string): string | null => {
      const upper = body.toUpperCase();
      for (const pat of ['M98P', 'G65P', 'G66P']) {
        const idx = upper.indexOf(pat);
        if (idx === -1) continue;
        let digits = '';
        for (let j = idx + pat.length; j < body.length && digits.length < 8; j++) {
          if (body[j] >= '0' && body[j] <= '9') digits += body[j];
          else break;
        }
        if (digits) {
          const num = parseInt(digits, 10);
          // M98P2/3/4 は主軸退避・工具交換マクロなので除外（≤12）
          if (pat === 'M98P' && num <= 12) return null;
          return digits;
        }
      }
      // [No.56/107] シーメンスのサブプログラム呼出し: L6645 / CALL "6645" / EXTCALL "xxx" / 行に番号だけ("6645" P2)
      if (siemens) {
        const mL = upper.match(/(?:^|[^A-Z0-9_])L(\d{3,})(?!\d)/);
        if (mL) return mL[1];
        const mC = body.match(/(?:^|[^A-Za-z0-9_])(?:EXT|M)?CALL\s*"?([A-Za-z0-9_]+)(?:\.(?:SPF|MPF))?"?/i);
        if (mC) return mC[1];
        const mB = body.trim().match(/^"?(\d{3,})(?:\.SPF)?"?(?:\s+P\d+)?$/i);
        if (mB) return mB[1];
      }
      return null;
    };

    /** O番号の数値正規化: O0001 = O1 */
    const normalizeO = (digits: string): string => String(parseInt(digits, 10));

    /** M0/M00/M30/M02/M99 等の終端Mコード判定 */
    const isStopM = (body: string): string | null => {
      const m = body.toUpperCase().match(/^M(0{1,2}|30|02|99)$/);
      return m ? `M${parseInt(m[1], 10)}` : null;
    };

    // ─────────────────────────────────────────
    // フェーズ1: 全行を構造化
    // ─────────────────────────────────────────
    interface RawRow {
      raw:      string;
      body:     string;       // 括弧除去後
      comment:  string | null;
    }

    /** 括弧・ダブルクォートの外にある最初の「;」の位置（なければ -1） */
    const indexOfSemicolon = (str: string): number => {
      let depth = 0; let inQ = false;
      for (let i = 0; i < str.length; i++) {
        const c = str[i];
        if (c === '"') inQ = !inQ;
        else if (!inQ && c === '(') depth++;
        else if (!inQ && c === ')') depth = Math.max(0, depth - 1);
        else if (!inQ && depth === 0 && c === ';') return i;
      }
      return -1;
    };

    // [No.56/107] CMX50U(シーメンス形式 .MPF/.SPF)対応
    //   シーメンスは「;」以降がコメント。CMX50U のプログラムは FANUC の見出しを
    //   ;%  ;O6635(AX403-150HR013/2 No.2)  ;(261020 AN CMX-50U2) のように ; でコメントアウトしており、
    //   従来は O行が見つからず全行が「O行より前」の扱いになって N・工具名・T・H・D が取れなかった。
    //   → ; の後ろが O番号・%・括弧コメントのときは ; を外して従来どおり解釈し、それ以外はコメントとして扱う。
    // [No.56/107] シーメンス固有の書き方があればシーメンスモード
    //   (T="工具名" / CALL・EXTCALL・MCALL / L6645 のサブ呼出し / M17・RET / CYCLExx( / MSG( )
    //   ※シーメンスの ( ) は関数の引数でありコメントではないため、コメントは「;」だけとして読む
    const siemens = text.split(/\r?\n/).some(line => {
      const t = line.trim();
      const k = indexOfSemicolon(t);
      const b = (k === -1 ? t : t.slice(0, k)).toUpperCase();
      return /T\s*=\s*"/.test(b)
        || /(^|[^A-Z0-9_])(EXT|M)?CALL\s*"?[A-Z0-9_]/.test(b)
        || /(^|[^A-Z0-9_])L\d{3,}(?!\d)/.test(b)
        || /^(N\d+\s*)?(M17|RET)$/.test(b.trim())
        || /CYCLE\d+\s*\(/.test(b)
        || /(^|[^A-Z0-9_])MSG\s*\(/.test(b);
    });

    const rows: RawRow[] = text.split(/\r?\n/).map(line => {
      const raw = line.trim();
      if (!raw) return { raw, body: '', comment: null };
      let work = raw;
      let semi: string | null = null;
      const si = indexOfSemicolon(raw);
      if (si !== -1) {
        semi = raw.slice(si + 1).trim() || null;
        work = raw.slice(0, si).trim();
        if (!work && semi && (/^(O\d+|:\d+|%)/i.test(semi) || semi.startsWith('('))) {
          work = semi;
          semi = null;
        }
      }
      if (!work) return { raw, body: '', comment: semi };
      if (siemens && !work.startsWith('(')) return { raw, body: work, comment: semi };
      const { body, comment } = extractComment(work);
      return { raw, body, comment: comment ?? semi };
    });

    // シーメンスで N番号を全ブロックに振っている(N10,N20…)プログラムは、N ではなく工具呼出し(T)ごとに区切る
    const codeRows = rows.filter(r => r.body);
    const nEveryBlock = siemens && codeRows.length > 0
      && codeRows.filter(r => /^N\d+/i.test(r.body)).length / codeRows.length >= 0.6;

    // ★ルール8(tooling_parser_unified_spec_v3.md): メイン/サブプログラム判定のための事前スキャン
    //   M98P{3桁以上} で参照されている番号の集合を作る。
    //   (M98P2/3/4等の工具交換退避マクロは2桁以下なので自然に除外される)
    const referencedSubPgNos = new Set<string>();
    {
      const reAll = /M98P(\d{3,})/gi;
      for (const r of rows) {
        let m: RegExpExecArray | null;
        reAll.lastIndex = 0;
        while ((m = reAll.exec(r.body.toUpperCase())) !== null) {
          referencedSubPgNos.add(String(parseInt(m[1], 10)));
        }
        // [No.56/107] シーメンスの L/CALL で呼ばれる番号もサブプログラム扱い
        if (siemens) {
          const sv = extractSubPg(r.body);
          if (sv && /^\d+$/.test(sv)) referencedSubPgNos.add(String(parseInt(sv, 10)));
        }
      }
    }

    // ─────────────────────────────────────────
    // フェーズ2: Oグループに分割
    //   O**** が現れるたびに新グループ開始
    //   グループ内の各行を解析してエントリ候補を生成
    // ─────────────────────────────────────────
    interface GroupEntry {
      type:     'O' | 'N' | 'M21' | 'ESCAPE' | 'STOP' | 'SPECIAL';
      tool_no:  string | null;
      tool_name: string | null;
      t_no:     string | null;
      h:        string | null;
      d:        string | null;
      d_value:  string | null;
      sub_pg_no: string | null;
      note:     string | null;
      raw:      string;
      subs:     string[];   // このグループ内の M98P 番号リスト（空欄圧縮用）
      comments: string[];   // このグループ内のコメントリスト（空欄圧縮用）
    }

    const finalEntries: McToolEntry[] = [];

    // Oグループの配列を構築
    const groups: { oEntry: GroupEntry; inner: RawRow[] }[] = [];
    // ★ルール8: サブプログラムと判定されたグループはここに分離する（ツーリング抽出対象外）
    const subPrograms: { oEntry: GroupEntry; inner: RawRow[] }[] = [];
    let currentGroup: { oEntry: GroupEntry; inner: RawRow[] } | null = null;

    // ★ルール8: グループがサブプログラムかどうか判定するヘルパー
    const pushResolvedGroup = (g: { oEntry: GroupEntry; inner: RawRow[] }) => {
      const numMatch = g.oEntry.tool_no?.match(/(\d+)/);
      const num = numMatch ? numMatch[1] : null;
      if (num && referencedSubPgNos.has(num)) {
        subPrograms.push(g);
      } else {
        groups.push(g);
      }
    };

    // プログラム先頭からO行が出てくる前の行をpreGroupとして扱う
    const preGroup: RawRow[] = [];

    for (const row of rows) {
      if (!row.body && !row.comment) continue; // 空行スキップ
      if (row.body === '%') continue;          // EOP

      const upper = row.body.toUpperCase();

      // O行判定（':数字' 形式のサブプログラム番号もO行と同等にグループ開始として扱う）
      const oMatch = row.body.match(/^O(\d+)/i) ?? row.body.match(/^:(\d+)/);
            if (oMatch) {
        // 前のグループを確定（★ルール8判定を通す）
        if (currentGroup) pushResolvedGroup(currentGroup);
        const oNum = normalizeO(oMatch[1]);
        currentGroup = {
          oEntry: {
            type: 'O',
            // [No.79] ':1000' は O1000 と同じプログラム番号。ツーリングには O1000 で登録する
            tool_no:   `O${oNum}`,
            tool_name: row.comment ?? null,
            t_no: null, h: null, d: null, d_value: null,
            sub_pg_no: null, note: null, raw: row.raw,
            subs: [], comments: [],
          },
          inner: [],
        };
      } else {
        if (currentGroup) currentGroup.inner.push(row);
        else              preGroup.push(row);
      }
    }
    if (currentGroup) pushResolvedGroup(currentGroup);

    // [No.56/107] O行が1つもないプログラム(シーメンスの .MPF は O番号を持たないことがある)は、
    //   N行または工具呼出しがあれば全体を1つのプログラムとして解析する(O行は出さない)。
    if (groups.length === 0 && preGroup.some(r => /^N\d+/i.test(r.body) || (siemens && extractAddr(r.body, 'T')))) {
      groups.push({
        oEntry: {
          type: 'O', tool_no: null, tool_name: null,
          t_no: null, h: null, d: null, d_value: null,
          sub_pg_no: null, note: null, raw: '', subs: [], comments: [],
        },
        inner: preGroup.splice(0, preGroup.length),
      });
    }

    // ─────────────────────────────────────────
    // フェーズ3: 各Oグループを解析し、ツーリング行を生成
    //   Nグループごとに H/T/D/SUB/コメントを集約し1行生成
    //   空欄圧縮: 複数SUB/コメントがある場合は別行として追加
    // ─────────────────────────────────────────

    // プログラム先頭部分 (O行前) の特殊行を処理
    for (const row of preGroup) {
      const sp = parseSpecialRow(row);
      if (sp) finalEntries.push(sp);
    }

    // 主グループ処理
    const tNosForShift: Array<{ idx: number; val: string }> = [];

    for (const grp of groups) {
      // O行自体を1行追加（O番号のない暗黙のプログラムは出さない）
      const oIdx = finalEntries.length;
      if (grp.oEntry.tool_no) finalEntries.push({
        raw_program_line: grp.oEntry.raw,
        tool_no:          grp.oEntry.tool_no,
        t_no:             null,
        tool_name:        grp.oEntry.tool_name,
        length_offset_no: null,
        dia_offset_no:    null,
        d_value_content:  null,
        sub_pg_no:        null,
        note:             null,
        sort_order:       0,
      });

      // グループ内の行をNセクションごとに処理
      let curN: {
        tool_no: string | null; tool_name: string | null;
        t: string | null; h: string | null; d: string | null;
        d_value: string | null;
        subs: string[]; comments: string[]; raw: string;
      } | null = null;

      const flushN = () => {
        if (!curN) return;
        // ★ルール9(修正版・Excel実例で確定): T/H/D/SUBが一切出現しないNブロック
        //   （ワーク座標系セットアップ等）のみツーリングリストから除外する。
        //   SUBのみ持つブロック（例: N1300(D-D-DOWN) → SUB=1300, T/H/Dなし）は
        //   出力対象である（01_ツーリングデータ読み取りロジック_v2.md/サンプルシートで確認済み）。
        if (!curN.t && !curN.h && !curN.d && curN.subs.length === 0) {
          curN = null;
          return;
        }
        // 主行
        const mainSub  = curN.subs[0]      ?? null;
        let mainNote = curN.comments[0]  ?? null;
        // [No.56/107] T 欄は10文字まで(mc_tooling.t_no varchar(10))。シーメンスの T="長い工具名" は
        //   そのままだと保存時にエラーになるため、T 欄には入れず工具名(空なら)かコメントに回す
        let tNo = curN.t, tName = curN.tool_name;
        if (tNo && tNo.length > 10) {
          if (!tName) tName = tNo.slice(0, 100);
          else if (!mainNote) mainNote = tNo;
          tNo = null;
        }
        const eIdx = finalEntries.length;
        finalEntries.push({
          raw_program_line: curN.raw,
          tool_no:          curN.tool_no,
          t_no:             tNo,
          tool_name:        tName,
          length_offset_no: curN.h,
          dia_offset_no:    curN.d,
          d_value_content:  curN.d_value,
          sub_pg_no:        mainSub,
          note:             mainNote,
          sort_order:       0,
        });
        if (tNo) tNosForShift.push({ idx: eIdx, val: tNo });
        // 追加行（空欄圧縮: 2番目以降のSUBとコメントを独立行に）
        const maxExtra = Math.max(curN.subs.length - 1, curN.comments.length - 1);
        for (let i = 0; i < maxExtra; i++) {
          finalEntries.push({
            raw_program_line: '',
            tool_no:          null,
            t_no:             null,
            tool_name:        null,
            length_offset_no: null,
            dia_offset_no:    null,
            d_value_content:  null,
            sub_pg_no:        curN.subs[i + 1]     ?? null,
            note:             curN.comments[i + 1] ?? null,
            sort_order:       0,
          });
        }
        curN = null;
      };

      // シーメンスで工具呼出しの直前にあるコメント行(; DRILL 10 等)は、その工具の工具名にする
      let pendingSiemensComment: string | null = null;
      const pushNoteRow = (note: string) => finalEntries.push({
        raw_program_line: '', tool_no: null, t_no: null, tool_name: null,
        length_offset_no: null, dia_offset_no: null, d_value_content: null,
        sub_pg_no: null, note, sort_order: 0,
      });
      for (let row of grp.inner) {
        const upper = row.body.toUpperCase().trim();
        if (siemens && !row.body && row.comment && (!curN || curN.t)) {
          if (pendingSiemensComment) pushNoteRow(pendingSiemensComment);
          pendingSiemensComment = row.comment;
          continue;
        }

        // N行 → 新しいNセクション開始
        const nMatch = row.body.match(/^N(\d+)/i);
        // [No.56/107] シーメンスで全ブロックにN番号がある場合は、Nではなく工具呼出し(T)ごとに区切る
        const tOnRow = siemens ? extractAddr(row.body.replace(/^N\d+\s*/i, ''), 'T') : null;
        if (nEveryBlock) {
          if (tOnRow && (!curN || curN.t)) {
            flushN();
            curN = {
              tool_no:   nMatch ? `N${nMatch[1]}` : null,
              tool_name: row.comment ?? pendingSiemensComment ?? null,
              t: null, h: null, d: null, d_value: null,
              subs: [], comments: [],
              raw: row.raw,
            };
            pendingSiemensComment = null;
            row = { ...row, comment: null }; // 工具名に使ったコメントは備考に重ねて出さない
          }
        } else if (nMatch) {
          flushN();
          curN = {
            tool_no:   `N${nMatch[1]}`,  // ゼロパディング保持
            tool_name: row.comment ?? null,
            t: null, h: null, d: null, d_value: null,
            subs: [], comments: [],
            raw: row.raw,
          };
          // シーメンスは N10 T="DRILL" M6 のように同じ行に工具呼出し等を書くため、この行も続けて読む
          if (!siemens) continue;
          row = { ...row, comment: null };
        } else if (siemens && tOnRow && (!curN || curN.t)) {
          // N番号のない工具呼出し(T="DRILL" / T12 M6)で新しい工具の区切りにする
          flushN();
          curN = {
            tool_no:   null,
            tool_name: row.comment ?? pendingSiemensComment ?? null,
            t: null, h: null, d: null, d_value: null,
            subs: [], comments: [],
            raw: row.raw,
          };
          pendingSiemensComment = null;
          row = { ...row, comment: null };
        }

        // M1 / M01 → ESCAPE 独立行
        if (/^M0?1$/.test(upper)) {
          flushN();
          finalEntries.push({
            raw_program_line: row.raw,
            tool_no: null, t_no: null, tool_name: null,
            length_offset_no: null, dia_offset_no: null,
            d_value_content: null, sub_pg_no: null,
            note: 'ESCAPE', sort_order: 0,
          });
          continue;
        }

        // /M0 (オプショナルストップ) → tool_no に記録
        if (upper === '/M0' || upper === '/M00') {
          flushN();
          finalEntries.push({
            raw_program_line: row.raw,
            tool_no: upper, t_no: null, tool_name: null,
            length_offset_no: null, dia_offset_no: null,
            d_value_content: null, sub_pg_no: null, note: null,
            sort_order: 0,
          });
          continue;
        }

        // M0 / M00 → tool_no に記録
        if (/^M0{1,2}$/.test(upper)) {
          flushN();
          finalEntries.push({
            raw_program_line: row.raw,
            tool_no: `M${parseInt(upper.slice(1), 10)}`, t_no: null, tool_name: null,
            length_offset_no: null, dia_offset_no: null,
            d_value_content: null, sub_pg_no: null, note: null,
            sort_order: 0,
          });
          continue;
        }

        // M30 / M02 / M99 → 終端行
        const stopM = isStopM(upper);
        if (stopM) {
          flushN();
          finalEntries.push({
            raw_program_line: row.raw,
            // [No.79] 区切りの「/////」は(旧シートと同じく)コメントではなく工具欄に入れる
            tool_no: stopM, t_no: null, tool_name: '/////////////',
            length_offset_no: null, dia_offset_no: null,
            d_value_content: null, sub_pg_no: null,
            note: null,
            sort_order: 0,
          });
          continue;
        }

        // M21 (割出盤) → コメント付きで独立行
        if (/^M21$/.test(upper)) {
          flushN();
          finalEntries.push({
            raw_program_line: row.raw,
            tool_no: 'M21', t_no: null, tool_name: null,
            length_offset_no: null, dia_offset_no: null,
            d_value_content: null, sub_pg_no: null,
            note: row.comment ?? null,
            sort_order: 0,
          });
          continue;
        }

        // 括弧のみ行（コメント独立行 or Nブロック内の説明コメント）
        if (!row.body && row.comment) {
          const cUpper = row.comment.toUpperCase();
          const isGoto = cUpper.startsWith('GOTO') || cUpper.includes('GOTO');

          // ★N行直後コメントの誤分類修正:
          //   curNがアクティブでまだtool_nameが無い場合（N行直後の最初の括弧）は
          //   独立行を作らず、そのNセクションのtool_nameとして吸収する。
          if (curN && !curN.tool_name && !isGoto) {
            curN.tool_name = row.comment;
            continue;
          }

          flushN();
          finalEntries.push({
            raw_program_line: row.raw,
            tool_no: isGoto ? row.comment : null,
            t_no: null, tool_name: null,
            length_offset_no: null, dia_offset_no: null,
            d_value_content: null, sub_pg_no: null,
            note: isGoto ? null : row.comment,
            sort_order: 0,
          });
          continue;
        }

        // Nセクション内の H/T/D/SUB/コメント収集
        if (curN) {
          // H番号（同じ行にT番号も含む場合がある: G43H1T2）
          if (siemens) row = { ...row, body: row.body.replace(/^N\d+\s*/i, '') };
          const hv = extractAddr(row.body, 'H');
          if (hv && !curN.h) curN.h = hv;

          // T番号（次工具先読み: H1T2 の T2 は次工具呼出）
          // ここでは T をそのまま記録し循環シフトは後で実施
          const tv = extractAddr(row.body, 'T');
          if (tv && !curN.t) curN.t = tv;

          // D番号
          const dv = extractAddr(row.body, 'D');
          if (dv && !curN.d) curN.d = dv;

          // SUBプログラム番号
          const sv = extractSubPg(row.body);
          if (sv && !curN.subs.includes(sv)) curN.subs.push(sv);

          // コメント (M98P1001(1-3.3D Z-9) のような付きコメント)
          if (row.comment && !curN.comments.includes(row.comment)) {
            // D値パターン: "1-3.3D Z-9" など
            curN.comments.push(row.comment);
          }
        }
      }
      flushN();
      if (pendingSiemensComment) pushNoteRow(pendingSiemensComment);
    }

    // ─────────────────────────────────────────
    // フェーズ4: T番号循環シフト
    // ─────────────────────────────────────────
    // [No.56/107] シーメンスは T と M6 を同じ工具のブロックに書く(次工具の先読みではない)ためシフトしない
    const j = siemens ? 0 : tNosForShift.length;
    if (j === 2) {
      finalEntries[tNosForShift[0].idx].t_no = tNosForShift[1].val;
      finalEntries[tNosForShift[1].idx].t_no = tNosForShift[0].val;
    } else if (j >= 3) {
      const orig = tNosForShift.map(x => x.val);
      finalEntries[tNosForShift[0].idx].t_no = orig[j - 1];
      for (let k = 1; k < j; k++) {
        finalEntries[tNosForShift[k].idx].t_no = orig[k - 1];
      }
    }

    // ─────────────────────────────────────────
    // フェーズ5: sort_order 10刻み採番
    // ─────────────────────────────────────────
    finalEntries.forEach((e, i) => { e.sort_order = (i + 1) * 10; });

    return {
      count: finalEntries.length,
      items: finalEntries,
      sub_programs: subPrograms.map(g => ({
        tool_no: g.oEntry.tool_no,
        tool_name: g.oEntry.tool_name,
      })),
    };

    // ─── ローカル関数: O行前の特殊行処理 ───
    function parseSpecialRow(row: RawRow): McToolEntry | null {
      if (!row.body && !row.comment) return null;
      const upper = row.body.toUpperCase().trim();
      // /M0
      if (upper === '/M0' || upper === '/M00') {
        return { raw_program_line: row.raw, tool_no: upper, t_no: null, tool_name: null,
          length_offset_no: null, dia_offset_no: null, d_value_content: null,
          sub_pg_no: null, note: null, sort_order: 0 };
      }
      // M1/M01 → ESCAPE
      if (/^M0?1$/.test(upper)) {
        return { raw_program_line: row.raw, tool_no: null, t_no: null, tool_name: null,
          length_offset_no: null, dia_offset_no: null, d_value_content: null,
          sub_pg_no: null, note: 'ESCAPE', sort_order: 0 };
      }
      // G65P8001 → SUB=8001
      const gSub = extractSubPg(row.body);
      if (gSub) {
        return { raw_program_line: row.raw, tool_no: null, t_no: null, tool_name: row.comment ?? null,
          length_offset_no: null, dia_offset_no: null, d_value_content: null,
          sub_pg_no: gSub, note: null, sort_order: 0 };
      }
      // 括弧のみ行
      if (!row.body && row.comment) {
        const cUp = row.comment.toUpperCase();
        return { raw_program_line: row.raw,
          tool_no: (cUp.startsWith('GOTO') || cUp.includes('GOTO')) ? row.comment : null,
          t_no: null, tool_name: null,
          length_offset_no: null, dia_offset_no: null, d_value_content: null,
          sub_pg_no: null, note: (cUp.startsWith('GOTO') || cUp.includes('GOTO')) ? null : row.comment,
          sort_order: 0 };
      }
      return null;
    }
  }

  // ══════════════════════════════════════════
  // ワークオフセット
  // ══════════════════════════════════════════
  // [No.46] 並び順は旧システムと同じ。旧は ﾜｰｸｵﾌｾｯﾄﾃﾞｰﾀID(WOD_ID)の昇順で表示・印刷していた
  //   (旧フォーム ﾜｰｸｵﾌｾｯﾄﾃﾞｰﾀ の OrderBy=ﾜｰｸｵﾌｾｯﾄﾃﾞｰﾀID、段取シートの wod_V も同じ順に作成)。
  //   G の文字列順＋EXT先頭の並べ替えは「EXT(MC10)」等が先頭にならず、MC10 が MC8 より前に来るため廃止し、
  //   sort_order(コンバート=WOD_ID順、画面保存=画面の並び順)→ id の順で返す。findOne()/getPrintData()/getWorkOffsets() 共通。
  async getWorkOffsets(mcId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id: mcId }, select: { machiningId: true } });
    if (!mc) return [];
    return this.prisma.mcWorkOffset.findMany({
      where:   { machiningId: mc.machiningId },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
  }

  async saveWorkOffsets(mcId: number, dto: SaveWorkOffsetsDto, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id: mcId } });
    if (!mc) throw new NotFoundException(`MC_id ${mcId} が存在しません`);

    return this.prisma.$transaction(async (tx) => {
      await tx.mcWorkOffset.deleteMany({ where: { machiningId: mc.machiningId } });
      // [No.47] G・X・Y・Z・A・R がすべて空の行(「＋追加」して未入力のまま等)は保存しない
      const has = (v: any) => v !== null && v !== undefined && String(v).trim() !== '';
      const items = dto.items.filter(it => has(it.g_code) || has(it.x_offset) || has(it.y_offset) || has(it.z_offset) || has(it.a_offset) || has(it.r_offset));
      if (items.length > 0) {
        await tx.mcWorkOffset.createMany({
          data: items.map((item, idx) => {
            const n = (v: any) => (v === '' || v === null || v === undefined) ? null : Number(v);
            return {
            machiningId: mc.machiningId,
            // [No.46] 画面の並び順(↑↓で並べ替えた順)をそのまま保存する
            sortOrder:   idx,
            gCode:       item.g_code ?? '',
            xOffset:     n(item.x_offset),
            yOffset:     n(item.y_offset),
            zOffset:     n(item.z_offset),
            aOffset:     n(item.a_offset),
            rOffset:     n(item.r_offset),
            note:        item.note ?? null,
            };
          }),
        });
      }
      await tx.operationLog.create({
        data: { userId: operatorId, mcProgramId: mcId, actionType: 'MC_EDIT_SAVE', metadata: { action: 'save_work_offsets' } },
      });
      return { mc_id: mcId, message: 'ワークオフセットを保存しました' };
    });
  }

  // ══════════════════════════════════════════
  // インデックスプログラム
  // ══════════════════════════════════════════
  async getIndexPrograms(mcId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id: mcId }, select: { machiningId: true } });
    if (!mc) return [];
    return this.prisma.mcIndexProgram.findMany({
      where:   { machiningId: mc.machiningId },
      orderBy: { sortOrder: 'asc' },
    });
  }

  async saveIndexPrograms(mcId: number, dto: SaveIndexProgramsDto, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id: mcId } });
    if (!mc) throw new NotFoundException(`MC_id ${mcId} が存在しません`);

    return this.prisma.$transaction(async (tx) => {
      await tx.mcIndexProgram.deleteMany({ where: { machiningId: mc.machiningId } });
      if (dto.items.length > 0) {
        await tx.mcIndexProgram.createMany({
          data: dto.items.map(item => ({
            machiningId: mc.machiningId,
            sortOrder:   item.sort_order,
            axis0:       item.axis_0 ?? null,
            axis1:       item.axis_1 ?? null,
            axis2:       item.axis_2 ?? null,
            note:        item.note   ?? null,
          })),
        });
      }
      return { mc_id: mcId, message: 'インデックスプログラムを保存しました' };
    });
  }

  // ══════════════════════════════════════════
  // 作業記録
  // ══════════════════════════════════════════
  async workRecords(mcId: number) {
    const rows = await this.prisma.workRecord.findMany({
      where:   { mcProgramId: mcId },
      orderBy: { workDate: 'desc' },
      include: {
        operator: { select: { name: true } },
        machine:  { select: { machineCode: true } },
        mcSetupSheetLog: { select: { printedAt: true, operator: { select: { name: true } } } },
      },
    });
    // 担当者IDリストを名前に変換するためにusers一覧を取得
    const allIds = new Set<number>();
    rows.forEach(r => {
      ((r.setupOperatorIds ?? []) as number[]).forEach(id => allIds.add(id));
      ((r.productionOperatorIds ?? []) as number[]).forEach(id => allIds.add(id));
    });
    const userMap = new Map<number, string>();
    if (allIds.size > 0) {
      const users = await this.prisma.user.findMany({
        where: { id: { in: Array.from(allIds) } },
        select: { id: true, name: true },
      });
      users.forEach(u => userMap.set(u.id, u.name));
    }
    return rows.map(r => ({
      id:              r.id,
      work_date:       r.workDate,
      work_type:       r.workType,
      operator_name:   r.operator?.name ?? null,
      machine_code:    r.machine?.machineCode ?? null,
      machine_id:      r.machineId,
      setup_time_min:    r.setupTimeMin,
      machining_time_min: r.machiningTimeMin,
      cycle_time_sec:  r.cycleTimeSec,
      quantity:        r.quantity,
      setup_work_count: r.setupWorkCount,
      started_at:      r.startedAt,
      checked_at:      r.checkedAt,
      finished_at:     r.finishedAt,
      interrupt_setup_min: r.interruptSetupMin,
      interrupt_work_min:  r.interruptWorkMin,
      note:            r.note,
      created_at:      r.createdAt,
      setup_sheet_printed_at: (r as any).mcSetupSheetLog?.printedAt ?? null,
      setup_sheet_issued_by:  (r as any).mcSetupSheetLog?.operator?.name ?? null,
      setup_operator_ids:      r.setupOperatorIds,
      production_operator_ids: r.productionOperatorIds,
      setup_operator_names:      ((r.setupOperatorIds ?? []) as number[]).map(id => userMap.get(id) ?? String(id)),
      production_operator_names: ((r.productionOperatorIds ?? []) as number[]).map(id => userMap.get(id) ?? String(id)),
      prg_man:         (r as any).prgMan      ?? null,
      prg_time_min:    (r as any).prgTimeMin  ?? null,
      prg_plas:        (r as any).prgPlas     ?? null,
      cycle_pcs:         r.cyclePcs        ?? null,
      check_operator_id: r.checkOperatorId ?? null,
      total_time_min:    r.totalTimeMin    ?? null,
    }));
  }

  async createWorkRecord(mcId: number, dto: CreateMcWorkRecordDto, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({ where: { id: mcId } });
    if (!mc) throw new NotFoundException(`MC_id ${mcId} が存在しません`);

    // フロントエンドで昼休み控除済みの値を送信しているのでそのまま使う
    // （フロントが未送信の場合のみ時刻から計算するが昼休み控除は行わない）
    const setupMin = dto.setup_time_min ?? null;
    const machMin  = dto.machining_time_min ?? null;

    // [二重登録防止] 同一操作者・同一内容の作業記録が直近60秒以内に作成済みなら
    // 新規作成せず既存を返す(連続クリック/再送信による二重登録の防止)。
    // [No.4] 確認と登録の間に同時に届いた要求が両方とも登録されていたため、MCごとの排他ロック
    //   (トランザクション終了で自動解放)で「重複確認→登録」を直列化する。
    const saved = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${71001}::int, ${mcId}::int)) AS l`;
      const dup = await tx.workRecord.findFirst({
        where: {
          mcProgramId: mcId,
          operatorId,
          createdAt:        { gte: new Date(Date.now() - 60 * 1000) },
          startedAt:        dto.started_at  ? new Date(dto.started_at)  : null,
          checkedAt:        dto.checked_at  ? new Date(dto.checked_at)  : null,
          finishedAt:       dto.finished_at ? new Date(dto.finished_at) : null,
          setupTimeMin:     setupMin,
          machiningTimeMin: machMin,
          cycleTimeSec:     dto.cycle_time_sec ?? null,
          quantity:         dto.quantity       ?? null,
          note:             dto.note           ?? null,
        },
        orderBy: { id: 'desc' },
      });
      if (dup) return { dup };

      const record = await tx.workRecord.create({
        data: {
          mcProgramId:      mcId,
          operatorId,
          machineId:        dto.machine_id ?? (mc as any).machining?.machineId ?? null,
          workDate:         (() => { const n = new Date(); const jst = new Date(n.getTime() + 9*60*60*1000); return new Date(`${jst.getUTCFullYear()}-${String(jst.getUTCMonth()+1).padStart(2,'0')}-${String(jst.getUTCDate()).padStart(2,'0')}T00:00:00Z`); })(),
          workType:         dto.work_type  ?? null,
          setupTimeMin:     setupMin,
          machiningTimeMin: machMin,
          cycleTimeSec:     dto.cycle_time_sec   ?? null,
          quantity:         dto.quantity         ?? null,
          setupWorkCount:   dto.setup_work_count ?? null,
          startedAt:        dto.started_at  ? new Date(dto.started_at)  : null,
          checkedAt:        dto.checked_at  ? new Date(dto.checked_at)  : null,
          finishedAt:       dto.finished_at ? new Date(dto.finished_at) : null,
          interruptSetupMin: dto.interrupt_setup_min ?? null,
          interruptWorkMin:  dto.interrupt_work_min  ?? null,
          note:             dto.note ?? null,
          setupOperatorIds:      dto.setup_operator_ids      ?? [],
          productionOperatorIds: dto.production_operator_ids ?? [],
          prgMan:            dto.prg_man       ?? null,
          prgTimeMin:        dto.prg_time_min  ?? null,
          prgPlas:           dto.prg_plas      ?? null,
          cyclePcs:          dto.cycle_pcs         ?? null,
          checkOperatorId:   dto.check_operator_id ?? null,
          totalTimeMin:      dto.total_time_min    ?? null,
          mcSetupSheetLogId: dto.setup_sheet_log_id ?? null,
        },
      });
      return { record };
    });
    if ('dup' in saved && saved.dup) return { id: saved.dup.id, message: '作業記録を登録しました', duplicate: true };
    const record = (saved as any).record;
    await this.prisma.operationLog.create({
      data: { userId: operatorId, mcProgramId: mcId, actionType: 'MC_WORK_RECORD', metadata: { recordId: record.id } },
    });
    return { id: record.id, message: '作業記録を登録しました' };
  }

  // ══════════════════════════════════════════
  // 作業記録 更新(編集モード)。従来は更新APIが無く、編集→更新で新規登録されていた。
  // 操作者(operatorId=入力者)・作業日・段取シート紐付けは変更しない。
  // ══════════════════════════════════════════
  async updateWorkRecord(mcId: number, recordId: number, dto: CreateMcWorkRecordDto, operatorId: number) {
    const rec = await this.prisma.workRecord.findFirst({ where: { id: recordId, mcProgramId: mcId } });
    if (!rec) throw new NotFoundException(`work_record id:${recordId} が存在しません`);
    const dt = (v: string | null | undefined, old: Date | null) =>
      v !== undefined ? (v ? new Date(v) : null) : old;
    const updated = await this.prisma.workRecord.update({
      where: { id: recordId },
      data: {
        machineId:         dto.machine_id          !== undefined ? dto.machine_id          : rec.machineId,
        workType:          dto.work_type           !== undefined ? dto.work_type           : rec.workType,
        setupTimeMin:      dto.setup_time_min      !== undefined ? dto.setup_time_min      : rec.setupTimeMin,
        machiningTimeMin:  dto.machining_time_min  !== undefined ? dto.machining_time_min  : rec.machiningTimeMin,
        cycleTimeSec:      dto.cycle_time_sec      !== undefined ? dto.cycle_time_sec      : rec.cycleTimeSec,
        quantity:          dto.quantity            !== undefined ? dto.quantity            : rec.quantity,
        setupWorkCount:    dto.setup_work_count    !== undefined ? dto.setup_work_count    : rec.setupWorkCount,
        startedAt:         dt(dto.started_at,  rec.startedAt),
        checkedAt:         dt(dto.checked_at,  rec.checkedAt),
        finishedAt:        dt(dto.finished_at, rec.finishedAt),
        interruptSetupMin: dto.interrupt_setup_min !== undefined ? dto.interrupt_setup_min : rec.interruptSetupMin,
        interruptWorkMin:  dto.interrupt_work_min  !== undefined ? dto.interrupt_work_min  : rec.interruptWorkMin,
        note:              dto.note                !== undefined ? dto.note                : rec.note,
        setupOperatorIds:      dto.setup_operator_ids      !== undefined ? (dto.setup_operator_ids      ?? []) : (rec.setupOperatorIds as any ?? []),
        productionOperatorIds: dto.production_operator_ids !== undefined ? (dto.production_operator_ids ?? []) : (rec.productionOperatorIds as any ?? []),
        prgMan:            dto.prg_man             !== undefined ? dto.prg_man             : rec.prgMan,
        prgTimeMin:        dto.prg_time_min        !== undefined ? dto.prg_time_min        : rec.prgTimeMin,
        prgPlas:           dto.prg_plas            !== undefined ? dto.prg_plas            : rec.prgPlas,
        cyclePcs:          dto.cycle_pcs           !== undefined ? dto.cycle_pcs           : rec.cyclePcs,
        checkOperatorId:   dto.check_operator_id   !== undefined ? dto.check_operator_id   : rec.checkOperatorId,
        totalTimeMin:      dto.total_time_min      !== undefined ? dto.total_time_min      : rec.totalTimeMin,
      },
    });
    await this.prisma.operationLog.create({
      data: { userId: operatorId, mcProgramId: mcId, actionType: 'MC_WORK_RECORD', metadata: { recordId, action: 'update' } },
    });
    return { id: updated.id, message: '作業記録を更新しました' };
  }

  // ══════════════════════════════════════════
  // 変更履歴
  // ══════════════════════════════════════════
  async changeHistory(mcId: number) {
    const rows = await this.prisma.mcChangeHistory.findMany({
      where:   { mcProgramId: mcId },
      orderBy: { changedAt: 'desc' },
      include: { operator: { select: { name: true } } },
    });
    return rows.map(r => ({
      id:             r.id,
      changed_at:     r.changedAt,
      change_type:    r.changeType,
      operator_name:  r.operator?.name ?? null,
      ver_before:     r.versionBefore ?? null,
      ver_after:      r.versionAfter  ?? null,
      change_detail:  r.content       ?? null,
    }));
  }

  // ══════════════════════════════════════════
  // 段取シートログ
  // ══════════════════════════════════════════
  async setupSheetLogs(mcId: number) {
    const rows = await this.prisma.mcSetupSheetLog.findMany({
      where:   { mcProgramId: mcId },
      orderBy: { printedAt: 'desc' },
      include: {
        operator: { select: { name: true } },
        machine:  { select: { machineCode: true } },
      },
    });
    const logsAsc = [...rows].sort((a, b) => a.id - b.id);
    // [No.50] 作業記録なしで回収した人(lost_by)の名前も返す(作業記録画面の過去記録に表示)
    const lostByIds = [...new Set(rows.map(r => r.lostBy).filter((v): v is number => v != null))];
    const lostByUsers = lostByIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: lostByIds } }, select: { id: true, name: true } })
      : [];
    const lostByName = new Map(lostByUsers.map(u => [u.id, u.name]));
    return rows.map(r => {
      const rank = logsAsc.findIndex(x => x.id === r.id) + 1;
      return {
        id:             r.id,
        printed_at:     r.printedAt,
        version:        r.version ?? null,
        operator_name:  r.operator?.name ?? null,
        machine_code:   (r as any).machine?.machineCode ?? null,
        work_collected: r.workCollected,
        is_reference:   (r as any).isReference ?? false,
        sheet_type:     rank === 1 ? 'NEW' : 'REPEAT',
        quantity:       (r as any).quantity    ?? null,
        machine_id_log: (r as any).machineIdLog ?? null,
        purpose:        (r as any).purpose     ?? null,
        print_method:   (r as any).printMethod ?? null,
        // [v088] 「行方不明にする(mark as lost)」情報がMC詳細画面の印刷履歴に
        //   反映されておらず、削除済み扱いにした段取シートがずっと「未回収」の
        //   ままに見えてしまっていた不具合を修正。理由・詳細も返す。
        is_lost:        r.isLost,
        lost_reason:    r.lostReason ?? null,
        lost_detail:    r.lostDetail ?? null,
        lost_at:        r.lostAt     ?? null,
        lost_by_name:   r.lostBy != null ? (lostByName.get(r.lostBy) ?? null) : null,
      };
    });
  }

  /** 段取シートバック: legacy_mcid で未回収シート一覧取得 */
  async uncollectedByLegacy(legacyMcid: number) {
    // legacyMcid に一致する mc_programs を取得（複数の工程がある場合あり）
    const programs = await this.prisma.mcProgram.findMany({
      where: { legacyMcid },
      select: { id: true, machiningId: true,
                part:     { select: { drawingNo: true, name: true } },
                machining: { select: { mcProcessNo: true } } },
    });
    if (programs.length === 0) {
      return { found: false, programs: [], sheets: [] };
    }
    const programIds = programs.map(p => p.id);
    // [バグ修正] 行方不明/回収済み処理(isLost:true)されたシートが段取シートバックの
    // 選択モーダルに残り続けていた。ダッシュボード本体(dashboard.service.ts)の
    // 未回収判定と同じ条件(workCollected:false かつ isLost:false)に統一する。
    const sheets = await this.prisma.mcSetupSheetLog.findMany({
      where:   { mcProgramId: { in: programIds }, workCollected: false, isLost: false },
      orderBy: { printedAt: 'desc' },
      include: { operator: { select: { name: true } } },
    });
    // 印刷タイプ判別: 最初のシート印刷かどうか（当該プログラムの印刷回数）
    const allSheetCounts = await this.prisma.mcSetupSheetLog.groupBy({
      by: ['mcProgramId'],
      where: { mcProgramId: { in: programIds } },
      _count: { id: true },
    });
    const countMap = new Map(allSheetCounts.map(r => [r.mcProgramId, r._count.id]));
    // 未回収シートのsheet_typeをmc_program_id単位で集約（NEW優先）
    const sheetTypeMap = new Map<number, string>();
    for (const s of sheets) {
      const st = (s as any).sheetType;
      if (!st) continue;
      const existing = sheetTypeMap.get(s.mcProgramId);
      // NEWが1件でもあればNEW、それ以外はREPEAT
      if (!existing || st === 'NEW') sheetTypeMap.set(s.mcProgramId, st);
    }
    return {
      found:    true,
      programs: programs.map(p => ({
        mc_id:          p.id,
        machining_id:   p.machiningId,
        mc_process_no:  (p as any).machining?.mcProcessNo ?? null,
        drawing_no:     p.part.drawingNo,
        part_name:      p.part.name,
        total_sheets:   countMap.get(p.id) ?? 0,
        // 未回収シートのsheet_typeカラム（DB値）を優先使用
        // DB値がない場合のみtotal_sheets判定にフォールバック
        sheet_type:     (sheetTypeMap.get(p.id) ?? ((countMap.get(p.id) ?? 0) <= 1 ? 'NEW' : 'REPEAT')),
      })),
      sheets: sheets.map(s => ({
        id:           s.id,
        mc_id:        s.mcProgramId,
        printed_at:   s.printedAt,
        version:      s.version ?? null,
        operator_name: s.operator?.name ?? null,
        work_collected: s.workCollected,
        is_reference:   (s as any).isReference ?? false,
        sheet_type:     (s as any).sheetType ?? null,
        has_pdf:        !!(s.pdfPath && require('fs').existsSync(s.pdfPath)),
        // [No.57] 印刷時に機械を選んでいない段取シート
        machine_unselected: (s as any).machineIdLog == null,
        is_lost:        (s as any).isLost ?? false,
        lost_reason:    (s as any).lostReason ?? null,
        lost_detail:    (s as any).lostDetail ?? null,
        lost_at:        (s as any).lostAt ?? null,
      })),
    };
  }

  /** SSL-MC-01: 段取シート回収済みマーク */
  async collectSetupSheet(logId: number) {
    await this.prisma.mcSetupSheetLog.update({
      where: { id: logId },
      data:  { workCollected: true },
    });
    return { message: '段取シートを回収済みにしました' };
  }

  // ══════════════════════════════════════════
  // ファイル一覧
  // ══════════════════════════════════════════
  async listFiles(mcId: number) {
    const files = await this.prisma.mcFile.findMany({
      where:   { mcProgramId: mcId, isDeleted: false },
      orderBy: { uploadedAt: 'desc' },
      include: { uploader: { select: { name: true } } },
    });
    return files.map(f => ({
      id:            f.id,
      file_type:     f.fileType,
      original_name: f.originalName,
      mime_type:     f.mimeType,
      file_path:     f.filePath,
      thumbnail_path: f.thumbnailPath,
      file_size:     f.fileSize,
      uploaded_by:   f.uploader.name,
      uploaded_at:   f.uploadedAt,
    }));
  }

  // ══════════════════════════════════════════
  // 段取シートデータ取得（PDF生成用）
  // ══════════════════════════════════════════
  async getPrintData(mcId: number) {
    const r = await this.prisma.mcProgram.findUnique({
      where: { id: mcId },
      include: {
        part:      true,
        machining: { include: { machine: true, creator: { select: { name: true } }, tooling: { orderBy: { sortOrder: 'asc' } }, workOffsets: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }, indexPrograms: { orderBy: { sortOrder: 'asc' } } } },
        registrar: { select: { name: true } },
        approver:  { select: { name: true } },
        files: { where: { fileType: 'DRAWING' }, orderBy: { uploadedAt: 'desc' } },
      },
    });
    if (!r) throw new NotFoundException(`MC_id ${mcId} が存在しません`);

    const commonGroup = await this.prisma.mcProgram.findMany({
      where:   { machiningId: r.machiningId },
      orderBy: { id: 'asc' },
      select:  { id: true, machining: { select: { version: true } }, part: { select: { drawingNo: true, name: true } } },
    });
    return {
      ...r,
      machine:          r.machining?.machine         ?? null,
      oNumber:          r.machining?.oNumber          ?? null,
      clampNote:        r.machining?.clampNote        ?? null,
      cycleTimeSec:     r.machining?.cycleTimeSec     ?? null,
      mcProcessNo:      r.machining?.mcProcessNo      ?? null,
      rc:               r.machining?.rc               ?? 0,
      hasIndexProgram:  r.machining?.hasIndexProgram  ?? false,
      hasWorkOffset:    r.machining?.hasWorkOffset    ?? false,
      machiningQty:     r.machiningQty                ?? 1,
      commonPartCode:   r.machining?.commonPartCode   ?? null,
      tooling:          r.machining?.tooling          ?? [],
      workOffsets:      r.machining?.workOffsets ?? [],
      indexPrograms:    r.machining?.indexPrograms    ?? [],
      version:          r.machining?.version          ?? '1.0001',
      // ★根本対応: 段取シートPDFの「フォルダ名」「ファイル名」欄が常に空欄になる不具合の修正。
      //   findOne()(MC詳細画面用)では既に平坦化されていたが、getPrintData()(PDF生成用)では
      //   一度も平坦化されておらず、PDFテンプレートのdata_source解決(dot path)が必ず失敗していた。
      fileName:         r.machining?.fileName         ?? null,
      folder1:          r.machining?.folder1          ?? null,
      folder2:          r.machining?.folder2          ?? null,
      nt1:              r.machining?.nt1               ?? null,
      nt2:              r.machining?.nt2               ?? null,
      nt3:              r.machining?.nt3               ?? null,
      nt4:              r.machining?.nt4               ?? null,
      pgIsFolder:       r.machining?.pgIsFolder        ?? false,
      pgFolderName:     r.machining?.pgFolderName      ?? null,
      // PDFフィールド定義のdata_source="folderName"用のエイリアス
      // (実カラムはpgFolderName優先、無ければ旧folder1にフォールバック)
      folderName:       r.machining?.pgFolderName ?? r.machining?.folder1 ?? null,
      // 段取シート【作成】欄 = マシニング登録時に入力する「作成者(シート)」(オペレーターとは別)
      sheetCreatorName: (r.machining as any)?.creator?.name ?? null,
      commonGroup,
    };
  }

  // ══════════════════════════════════════════
  // 機械タイムカード
  // ══════════════════════════════════════════
  async getTimecardsByDate(workDate: string) {
    const rows = await this.prisma.machineTimecard.findMany({
      where:   { workDate: new Date(workDate) },
      orderBy: [{ machine: { sortOrder: 'asc' } }, { startTime: 'asc' }],
      include: {
        operator: { select: { name: true } },
        machine:  { select: { machineCode: true, machineName: true, isActive: true, sortOrder: true } },
      },
    });
    const fmtTime = (d: Date) => {
      // DBにはJST時刻をそのまま保存しているためUTC時刻をそのまま使用
      const h = String(d.getUTCHours()).padStart(2, '0');
      const m = String(d.getUTCMinutes()).padStart(2, '0');
      return `${h}:${m}:00`;
    };
    const fmtDate = (d: Date) => {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
    };
    return rows.map(r => ({
      id:           r.id,
      machine_id:   r.machineId,
      work_date:    fmtDate(r.workDate),
      start_time:   fmtTime(r.startTime),
      end_time:     fmtTime(r.endTime),
      note:         r.note,
      machine:      r.machine,
      operator:     r.operator,
    }));
  }

  async getTimecards(machineId: number, workDate: string) {
    const rows = await this.prisma.machineTimecard.findMany({
      where:   { machineId, workDate: new Date(workDate) },
      orderBy: { startTime: 'asc' },
      include: { operator: { select: { name: true } } },
    });
    const fmtTime = (d: Date) => {
      const h = String(d.getUTCHours()).padStart(2, '0');
      const m = String(d.getUTCMinutes()).padStart(2, '0');
      return `${h}:${m}:00`;
    };
    return rows.map(r => ({
      id:         r.id,
      machine_id: r.machineId,
      work_date:  r.workDate.toISOString().slice(0, 10),
      start_time: fmtTime(r.startTime),
      end_time:   fmtTime(r.endTime),
      note:       r.note,
      operator:   r.operator,
    }));
  }

  async deleteTimecard(id: number) {
    await this.prisma.machineTimecard.delete({ where: { id } });
    return { message: 'タイムカードを削除しました' };
  }

  async updateTimecard(id: number, startTime: string, endTime: string, note?: string) {
    const tc = await this.prisma.machineTimecard.findUnique({ where: { id }, select: { workDate: true } });
    if (!tc) throw new Error('タイムカードが見つかりません');
    // work_dateをYYYY-MM-DDに変換（UTC補正: toLocaleDateStringではなくISO+9h）
    const d = tc.workDate;
    const dateStr = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    return this.prisma.machineTimecard.update({
      where: { id },
      data: {
        startTime: new Date(`${dateStr}T${startTime}Z`),
        endTime:   new Date(`${dateStr}T${endTime}Z`),
        note:      note ?? null,
      },
    });
  }



  // 全activeマシンの当日デフォルトレコード一括生成（upsert: 既存があれば何もしない）
  async initTimecards(workDate: string, operatorId: number) {
    // 営業カレンダーで休日チェック
    // JST日付文字列(YYYY-MM-DD)をUTC正午で解釈してカレンダー検索（TZずれ防止）
    const calEntry = await this.prisma.businessCalendar.findFirst({
      where: { workDate: new Date(workDate + 'T12:00:00Z') },
    });
    if (calEntry?.isHoliday) {
      this.logger.info('TIMECARD', `${workDate} は休日のためタイムカード生成スキップ`, { note: calEntry.note });
      return { created: 0, message: '休日のためスキップ' };
    }

    // DB設定からデフォルト開始・終了時刻を取得
    const tcSettings = await this.getSystemSettings();
    const defStart = tcSettings['timecard_default_start'] ?? '08:00';
    const defEnd   = tcSettings['timecard_default_end']   ?? '17:00';
    // MC専用機能のため、MC側機械(BOTH含む)のみを対象にする
    // (NC側機械を含めて全件取得していたバグの修正。admin.controller.tsの
    //  手動初期化エンドポイントと同じフィルタに統一)
    const machines = await this.prisma.machine.findMany({
      where: { isActive: true, systemType: { in: ['MC', 'BOTH'] } },
      orderBy: { sortOrder: 'asc' },
    });
    // UNIQUE(machine_id, work_date)制約を利用してupsert
    const created: number[] = [];
    for (const m of machines) {
      const exists = await this.prisma.machineTimecard.findFirst({
        where: { machineId: m.id, workDate: new Date(workDate + 'T12:00:00Z') },
        select: { id: true },
      });
      if (exists) continue;
      const tc = await this.prisma.machineTimecard.create({
        data: {
          machineId:  m.id,
          operatorId,
          workDate:   new Date(workDate + 'T12:00:00Z'),
          startTime:  new Date(`${workDate}T${defStart}:00Z`),
          endTime:    new Date(`${workDate}T${defEnd}:00Z`),
        },
      });
      created.push(tc.id);
    }
    return { created: created.length, message: `処理完了` };
  }

  async createTimecard(
    machineId: number, operatorId: number,
    workDate: string, startTime: string, endTime: string, note?: string,
  ) {
    const tc = await this.prisma.machineTimecard.create({
      data: {
        machineId,
        operatorId,
        workDate:  new Date(workDate),
        startTime: new Date(`${workDate}T${startTime}Z`),
        endTime:   new Date(`${workDate}T${endTime}Z`),
        note:      note ?? null,
      },
    });
    return { id: tc.id, message: 'タイムカードを登録しました' };
  }

  // ══════════════════════════════════════════
  // 共通加工グループ一覧
  // ══════════════════════════════════════════
  async getCommonGroup(machiningId: number) {
    return this.prisma.mcProgram.findMany({
      where:   { machiningId },
      orderBy: { id: 'asc' },
      include: {
        part:     { select: { drawingNo: true, name: true, clientName: true } },
        machining: { select: { version: true, machine: { select: { machineCode: true } } } },
      },
    });
  }

  // ══════════════════════════════════════════
  // 共通部品: 検索 (F-01)
  // ══════════════════════════════════════════
  async searchCommonParts(params: {
    drawing_no?:   string;
    name?:         string;
    main_model?:   string;
    client_id?:    number;
    part_id_str?:  string;
    mc_id?:        number;
    machining_id?: number;
    page?:         number;
    limit?:        number;
  }) {
    const { page = 1, limit = 50 } = params;
    const offset = (page - 1) * limit;

    // 同一machining_idに複数レコードが存在するIDを取得
    const dupeRaw = await this.prisma.$queryRaw<Array<{ machining_id: bigint }>>`
      SELECT machining_id FROM mc_programs
      GROUP BY machining_id HAVING COUNT(*) > 1
    `;
    const dupeMachiningIds = dupeRaw.map((r: any) => Number(r.machining_id));

    const where: any = {
      OR: [
        { machining: { commonPartCode: { not: null } } },
        { machiningId: { in: dupeMachiningIds.length ? dupeMachiningIds : [-1] } },
      ],
    };
    if (params.drawing_no)
      where.part = { ...where.part, drawingNo: { contains: params.drawing_no, mode: 'insensitive' } };
    if (params.name)
      where.part = { ...where.part, name: { contains: params.name, mode: 'insensitive' } };
    if (params.main_model)
      where.part = { ...where.part, mainModel: { contains: params.main_model, mode: 'insensitive' } };
    if (params.client_id)
      where.part = { ...where.part, clientId: params.client_id };
    if (params.part_id_str)
      where.part = { ...where.part, partId: params.part_id_str };
    if (params.mc_id)
      where.id = params.mc_id;
    if (params.machining_id)
      where.machiningId = params.machining_id;

    const [rows, total] = await Promise.all([
      this.prisma.mcProgram.findMany({
        where, skip: offset, take: limit,
        orderBy: { machiningId: 'asc' },
        include: {
          part:     { select: { partId: true, drawingNo: true, name: true, mainModel: true, clientName: true } },
          machining: { select: { version: true, commonPartCode: true } },
        },
      }),
      this.prisma.mcProgram.count({ where }),
    ]);

    // グループ件数付与
    const mIds = [...new Set(rows.map(r => r.machiningId))];
    const groupCounts = mIds.length
      ? await this.prisma.mcProgram.groupBy({ by: ['machiningId'], where: { machiningId: { in: mIds } }, _count: true })
      : [];
    const cntMap: Record<number, number> = {};
    groupCounts.forEach((g: any) => { cntMap[g.machiningId] = g._count; });

    return {
      total, page, limit,
      data: rows.map(r => ({
        mcProgramId:    r.id,
        machiningId:    r.machiningId,
        legacyMcid:     r.legacyMcid   ?? null,
        partId:         r.part.partId  ?? null,
        drawingNo:      r.part.drawingNo,
        name:           r.part.name,
        mainModel:      r.part.mainModel  ?? null,
        clientName:     r.part.clientName ?? null,
        version:        r.machining?.version        ?? '1.0001',
        status:         r.status,
        commonPartCode: r.machining?.commonPartCode ?? null,
        groupCount:     cntMap[r.machiningId] ?? 1,
      })),
    };
  }

  // ══════════════════════════════════════════
  // SPシートチェック (SP-01)
  // ══════════════════════════════════════════
  async checkSpecialSheet(mcProgramId: number) {
    const prog = await this.prisma.mcProgram.findUnique({
      where: { id: mcProgramId },
      include: {
        part: { select: { clientId: true, drawingNo: true, name: true, mainModel: true } },
      },
    });
    if (!prog) return { matched: false, sheets: [] };

    const { clientId, drawingNo, name, mainModel } = prog.part;
    if (!clientId) return { matched: false, sheets: [] };

    // 納入先でフィルターしたSPシート一覧
    const sheets = await this.prisma.specialSheet.findMany({
      where: { clientId },
    });
    if (!sheets.length) return { matched: false, sheets: [] };

    // キーワードが図面番号/名称/主機種型式のいずれかにHITするか（大文字小文字無視）
    const matched = sheets.filter(s => {
      if (!s.keyword) return false;
      const kw = s.keyword.toLowerCase();
      return (drawingNo ?? '').toLowerCase().includes(kw)
          || (name ?? '').toLowerCase().includes(kw)
          || (mainModel ?? '').toLowerCase().includes(kw);
    });

    if (!matched.length) return { matched: false, sheets: [] };

    return {
      matched: true,
      sheets: matched.map(s => ({
        id:         s.id,
        keyword:    s.keyword,
        sheet_name: s.sheetName,
        content:    s.content,
        pdf_path:   s.pdfPath ?? null,
        version:    s.version,
      })),
    };
  }

  // ══════════════════════════════════════════
  // 共通部品: 登録（供用）(F-03)
  // ══════════════════════════════════════════
  async registerCommonPart(dto: {
    target_part_id:      number;
    source_machining_id: number;
    note?:               string;
  }, operatorId: number) {
    const { target_part_id, source_machining_id, note } = dto;

    const mach = await this.prisma.mcMachiningDetail.findUnique({ where: { machiningId: source_machining_id } });
    if (!mach) throw new NotFoundException(`machining_id ${source_machining_id} が存在しません`);

    const part = await this.prisma.part.findUnique({ where: { id: target_part_id } });
    if (!part) throw new NotFoundException(`part_id ${target_part_id} が存在しません`);

    // 自己参照チェック
    const srcProg = await this.prisma.mcProgram.findFirst({ where: { machiningId: source_machining_id } });
    if (srcProg?.partId === target_part_id)
      throw new Error('供用元と供用先の部品IDが同じです');

    // 重複チェック
    const dup = await this.prisma.mcProgram.findFirst({ where: { partId: target_part_id, machiningId: source_machining_id } });
    if (dup) throw new Error(`部品ID:${target_part_id} にはすでに加工ID:${source_machining_id} が登録されています`);

    const version = mach.version ?? '1.0001';

    // 旧システム準拠: 共通登録でも MCID は連番から採番
    // MAX(legacy_mcid, machiningId)+1 をトランザクション外で先取りして使用
    const nextLegacyMcid = await this.calcNextId();

    return this.prisma.$transaction(async (tx) => {
      const newProg = await tx.mcProgram.create({
        data: {
          partId:       target_part_id,
          machiningId:  source_machining_id,
          legacyMcid:   nextLegacyMcid,  // 旧システム準拠: MCIDを連番で採番
          status:       'APPROVED',
          registeredBy: operatorId,
          note:         note ?? null,
        },
      });

      // common_part_code 未設定なら付与
      if (!mach.commonPartCode) {
        const code = `CP${String(source_machining_id).padStart(6, '0')}`;
        await tx.mcMachiningDetail.update({
          where: { machiningId: source_machining_id },
          data:  { commonPartCode: code },
        });
      }

      await tx.mcChangeHistory.create({
        data: {
          mcProgramId:   newProg.id,
          changeType:    'CHANGE',
          operatorId,
          versionBefore: null,
          versionAfter:  version,
          content:       `共通登録: 部品ID=${target_part_id} に machining_id=${source_machining_id} を供用`,
        },
      });

      return {
        mcProgramId:    newProg.id,
        machiningId:    source_machining_id,
        targetPartId:   target_part_id,
        version,
        commonPartCode: mach.commonPartCode ?? `CP${String(source_machining_id).padStart(6, '0')}`,
      };
    });
  }

  // ══════════════════════════════════════════
  // 共通部品: 解除 (F-04)
  // ══════════════════════════════════════════
  // ══════════════════════════════════════════
  // [No.93] 新規登録を間違えたMCの削除(管理者のみ)
  //   対象は「まだ承認されたことがない」「作業記録が無い」「旧システムから移行したものではない」MCに限る。
  //   段取シートの印刷履歴・変更履歴・ファイルの登録(DB)は一緒に削除する(サーバ上のファイルは消さない)。
  //   同じ加工IDを使う他のMC(共通加工)が無ければ加工情報(ツーリング等)も削除する。
  //   削除した内容はシステムログ(category=MC_DELETE)に残す。
  // ══════════════════════════════════════════
  async deleteMistakenRegistration(id: number, operatorId: number) {
    const mc = await this.prisma.mcProgram.findUnique({
      where: { id },
      include: {
        part: { select: { partId: true, name: true, drawingNo: true } },
        machining: { select: { machiningId: true, version: true, mcProcessNo: true } },
        _count: { select: { workRecords: true, setupSheetLogs: true, files: true } },
      },
    });
    if (!mc) throw new NotFoundException(`MC_id ${id} が存在しません`);
    const effective = mc.status === 'CHANGING' ? (mc.preChangingStatus ?? 'NEW') : mc.status;
    const approvedBefore = await this.prisma.mcChangeHistory.count({ where: { mcProgramId: id, changeType: 'APPROVAL' } });
    // 旧システムから移行したMCは、変更履歴の日時が mc_programs の作成(コンバート)日時より前になる
    //   (新規登録したMCは legacy_mcid に加工IDが入るため legacy_mcid では見分けられない)
    const migratedHistory = await this.prisma.mcChangeHistory.count({
      where: { mcProgramId: id, changedAt: { lt: new Date(mc.createdAt.getTime() - 60_000) } },
    });
    if (migratedHistory > 0) throw new ConflictException('旧システムから移行したMCは削除できません');
    if (effective === 'APPROVED' || mc.approvedAt || approvedBefore > 0) throw new ConflictException('承認されたことがあるMCは削除できません');
    if (mc._count.workRecords > 0) throw new ConflictException(`作業記録が ${mc._count.workRecords} 件あるため削除できません`);

    const others = await this.prisma.mcProgram.count({ where: { machiningId: mc.machiningId, id: { not: id } } });
    const snapshot = {
      mc_id: id, status: mc.status, part_id: (mc as any).part?.partId ?? null, part_name: (mc as any).part?.name ?? null,
      drawing_no: (mc as any).part?.drawingNo ?? null, machining_id: mc.machiningId, version: (mc as any).machining?.version ?? null,
      process_no: (mc as any).machining?.mcProcessNo ?? null, setup_sheet_logs: mc._count.setupSheetLogs, files: mc._count.files,
      machining_deleted: others === 0, deleted_by: operatorId,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.workSession.deleteMany({ where: { mcProgramId: id } });
      await tx.operationLog.updateMany({ where: { mcProgramId: id }, data: { mcProgramId: null } });
      await tx.mcSetupSheetLog.deleteMany({ where: { mcProgramId: id } });
      await tx.mcChangeHistory.deleteMany({ where: { mcProgramId: id } });
      await tx.mcFile.deleteMany({ where: { mcProgramId: id } });
      await tx.mcProgram.delete({ where: { id } });
      if (others === 0) await tx.mcMachiningDetail.delete({ where: { machiningId: mc.machiningId } });
      await tx.systemLog.create({
        data: { level: 'INFO', category: 'MC_DELETE', message: `MC ${id} を削除しました(新規登録の取り消し)`, detail: snapshot as any },
      });
    });
    return { mc_id: id, message: `MC ${id} を削除しました` };
  }

  async unregisterCommonPart(mcProgramId: number, operatorId: number) {
    const prog = await this.prisma.mcProgram.findUnique({ where: { id: mcProgramId } });
    if (!prog) throw new NotFoundException(`mc_program_id ${mcProgramId} が存在しません`);

    const groupCount = await this.prisma.mcProgram.count({ where: { machiningId: prog.machiningId } });
    if (groupCount <= 1)
      throw new Error('共通グループの最後の1件は解除できません');

    return this.prisma.$transaction(async (tx) => {
      await tx.mcChangeHistory.create({
        data: {
          mcProgramId,
          changeType:  'CHANGE',
          operatorId,
          content:     `共通登録解除: mc_program_id=${mcProgramId}`,
        },
      });
      await tx.mcProgram.delete({ where: { id: mcProgramId } });
      return { message: '共通登録を解除しました', mcProgramId };
    });
  }

  // ══════════════════════════════════════════
  // 段取シートPDF生成（pdf-lib テンプレ差し込み方式）
  // ══════════════════════════════════════════
  async generateSetupSheetPdf(
    mcId: number,
    operatorId: number,
    options: {
      include_tooling?:        boolean;
      include_clamp?:          boolean;
      include_drawings?:       boolean;
      include_work_offsets?:   boolean;
      include_index_programs?: boolean;
      /** [No.57] 印刷時に選んだ機械(仮登録で選んだ機械)。未選択なら印刷履歴の機械は空=「機械未選択」 */
      machine_id?:             number | null;
    },
  ): Promise<Buffer> {
    const data = await this.getPrintData(mcId) as any;
    const lang: SheetLang = await getSheetLang(this.prisma);   // 言語は画面設定(system_settings.default_language)と共通
    const T = (k: string) => sheetText(lang, k);

    // pdf-lib / fontkit
    const { PDFDocument, rgb } = await import('pdf-lib');
    const fontkit = await import('@pdf-lib/fontkit');
    const FONT_PATH = '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf';
    void FONT_PATH;

    // テンプレートPDFパス（実行インスタンスのcwd基準で相対解決）
    const ASSETS = process.cwd() + '/assets';
    const p1Bytes = fs.readFileSync(`${ASSETS}/template_p1.pdf`);
    const p2Bytes = fs.readFileSync(`${ASSETS}/template_p2.pdf`);

    // DBからフィールド定義取得（pg直接クエリ）
    const { Pool } = await import('pg');
    const DB_URL = process.env.DATABASE_URL || 'postgresql://machcore:machcore_pass_change_me@localhost:5440/machcore_dev?schema=public';
    const pool = new Pool({ connectionString: DB_URL });
    const qr = await pool.query(`
      SELECT t.id, t.name, t.page_number,
             f.field_key, f.label, f.x, f.y, f.font_size, f.data_source, f.sort_order, f.note
      FROM pdf_templates t
      JOIN pdf_field_definitions f ON f.template_id = t.id
      WHERE t.name IN ('mc_setup_p1','mc_setup_p2')
        AND t.is_active = true AND f.is_active = true
      ORDER BY t.page_number, f.sort_order
    `);
    await pool.end();
    const templates: any[] = qr.rows;

    // データ解決ヘルパー
    const resolve = (src: string): string => {
      const keys = src.split('.');
      let val: any = data;
      // 機械は「機械コード <機械名>」(同じなら機械コードのみ)で印字する(画面と同じ規則)
      if (keys[0] === 'machine' && data?.machine) return machineLabel(data.machine);
      for (const k of keys) { val = val?.[k]; if (val === undefined || val === null) return ''; }
      if (src === 'version') {
        const v = String(val ?? '1.0001');
        return v.replace(/^(\d+)\.(\d{4})$/, (_,a,b) => a+'.'+b.slice(0,2)+' '+b.slice(2));
      }
      return String(val ?? '');
    };

    // ★ finalDocを先に作りフォントを1回だけembedFont
    //    p1/p2コピー前にembedするためコピー元フォントが引き継がれない
    const finalDoc = await PDFDocument.create();
    finalDoc.registerFontkit(fontkit.default ?? fontkit);
    const singleFont = await embedSheetFont(finalDoc, lang) as any;
    const kit1 = makePdfTextKit(singleFont);

    // P1をfinalDocにコピーしてからそのページに描画
    const p1Doc = await PDFDocument.load(p1Bytes);
    const [_p1Imported] = await finalDoc.copyPages(p1Doc, [0]);
    finalDoc.addPage(_p1Imported);
    const p1Page = finalDoc.getPage(0);
    applyTemplateLabels(p1Page, 'template_p1', lang, singleFont);
    const p1H = p1Page.getHeight();
    const font1 = singleFont;

    console.log('[PDF] templates count:', templates.length);

    // 備考の複数行描画ヘルパー
    const drawMultiLine = (page: any, text: string, x: number, y: number, size: number, font: any, lineH?: number) => {
      const lh = lineH ?? size * 1.4;
      const lines = text.split(/\n|\r\n/);
      lines.forEach((line: string, i: number) => {
        if (!line.trim()) return;
        page.drawText(line, { x, y: y - i * lh, size, font, color: rgb(0,0,0) });
      });
    };

    // テンプレート(template_p1.pdf)に焼き込まれた版数「0.00 01」を白塗り(実データの版数と二重印字になるため)
    try { p1Page.drawRectangle({ x: 186, y: p1H - 55, width: 63, height: 19, color: rgb(1,1,1), borderWidth: 0 }); } catch(_) {}

    // 続きページ(ツーリングの続き・備考全文・長い項目の全文)に回す情報
    const contTools: any[] = [];
    const cellOverflow: string[] = [];
    let noteFullText = '';
    let p1PageNoPos: { x: number; y: number; size: number } | null = null;
    let p2PageNoPos: { x: number; y: number; size: number } | null = null;

    const p1Fields = templates.filter(f => f.name === 'mc_setup_p1');
    for (const f of p1Fields) {
      // ページ番号は総ページ数が確定してから描画する(続きページが付く場合があるため)
      if (f.field_key === '__page_no__') {
        p1PageNoPos = { x: Number(f.x), y: Number(f.y), size: Number(f.font_size) || 8 };
        continue;
      }
      const text = resolve(f.data_source);
      if (!text) continue;
      const fx = Number(f.x), fy = Number(f.y), ffs = Number(f.font_size) || 7;
      if (f.field_key === 'note') {
        // [根本修正] 備考欄(右上の枠: 右端556pt・下端は上から254pt)に折返して収める。
        //   入りきらなければ欄には入る分+案内を印字し、全文を「新規段取シート(続き)」に印字する。
        const maxW = 554 - fx;
        const boxBottom = (p1H - 254) + 3;
        const maxH = Math.max(ffs, fy - boxBottom + ffs);
        const r = kit1.fitCell(text, ffs, maxW, maxH, 5);
        let lines = r.lines;
        if (!r.ok) {
          const n = Math.max(1, Math.floor(maxH / (r.fs * 1.15)));
          lines = lines.slice(0, Math.max(0, n - 1)).concat([T('noteOverflowNote')]);
          noteFullText = text;
        }
        lines.forEach((ln: string, i: number) => {
          if (ln) p1Page.drawText(ln, { x: fx, y: fy - i * r.fs * 1.15, size: r.fs, font: font1, color: rgb(0,0,0) });
        });
        continue;
      }
      // その他の項目: ページ右端を越えないよう縮小して全文を印字
      const t1 = kit1.safe(text).replace(/\n/g, ' ');
      p1Page.drawText(t1, { x: fx, y: fy, size: kit1.fitFs(t1, ffs, 556 - fx, 4), font: font1, color: rgb(0,0,0) });
    }

    // ツーリングリスト差し込み（include_tooling=trueの場合のみ）
    // [根本修正] ①T/H/D/D値/SUBを存在しない項目名で参照しており常に空欄、②24行で打ち切り、③長い値が欄外へ
    //   はみ出す、の3点を解消。正しい項目で取得し、欄に収まるよう縮小・折返し、表に入りきらない行は
    //   「新規段取シート(続き)」ページに全件印字する。
    const NEW_TOOL_KEYS   = ['toolNo','toolName','tNumber','hValue','dRegister','dValue','subProgram','note'];
    const NEW_TOOL_LABELS = toolLabels(lang);
    const NEW_TOOL_DEF_XS = [40, 71, 168, 207, 247, 286, 332, 378];   // template_p1.pdf の罫線位置から算出
    const NEW_TABLE_RIGHT = 556;
    const newToolVal = (t: any, key: string): string => {
      if (key === 'toolNo')     return String(t.toolNo ?? '');
      if (key === 'toolName')   return String(t.toolName ?? '');
      if (key === 'tNumber')    return String(t.tNo ?? '');
      if (key === 'hValue')     return String(t.lengthOffsetNo ?? '');
      if (key === 'dRegister')  return String(t.diaOffsetNo ?? '');
      if (key === 'dValue')     return String(t.dValueContent ?? '');
      if (key === 'subProgram') return String(t.subPgNo ?? '');
      if (key === 'note')       return String(t.note ?? '');
      return '';
    };
    let newToolXs: number[] = NEW_TOOL_DEF_XS;
    let newToolRowH = 21.3;
    // 1行分を描画(各セルは欄内に縮小・折返し。どうしても入らなければ※を付け全文を続きページへ)
    const drawNewToolRow = (page: any, t: any, baseY: number, rowNo: number) => {
      NEW_TOOL_KEYS.forEach((key, ci) => {
        const text = newToolVal(t, key);
        if (!text) return;
        const x = newToolXs[ci];
        const nextX = ci < newToolXs.length - 1 ? newToolXs[ci + 1] : NEW_TABLE_RIGHT;
        const colW = Math.max(8, nextX - x - 3);
        const r = kit1.fitCell(text, 7, colW, newToolRowH - 3, 3.5);
        let lines = r.lines;
        if (!r.ok) {
          const maxN = Math.max(1, Math.floor((newToolRowH - 3) / (r.fs * 1.15)));
          lines = lines.slice(0, maxN);
          const last = lines[lines.length - 1] ?? '';
          lines[lines.length - 1] = [...last].slice(0, Math.max(0, [...last].length - 1)).join('') + '※';
          cellOverflow.push(`${t.toolNo || (T('row') + rowNo)} ${NEW_TOOL_LABELS[ci]}: ${text}`);
        }
        const step = r.fs * 1.15;
        const center = baseY + 7 * 0.35;                               // 1行時の文字中心
        const first  = center + ((lines.length - 1) * step) / 2 - r.fs * 0.35;
        lines.forEach((ln: string, i: number) => {
          if (ln) page.drawText(ln, { x, y: first - i * step, size: r.fs, font: font1, color: rgb(0,0,0) });
        });
      });
    };

    if (options.include_tooling === true && data.tooling?.length > 0) {
      const { Pool: Pool2 } = await import('pg');
      const DB_URL2 = process.env.DATABASE_URL || 'postgresql://machcore:machcore_pass_change_me@localhost:5440/machcore_dev?schema=public';
      const pool2 = new Pool2({ connectionString: DB_URL2 });
      const toolQr = await pool2.query(`
        SELECT * FROM pdf_field_definitions
        WHERE template_id = (SELECT id FROM pdf_templates WHERE name='mc_setup_p1')
          AND field_key LIKE 'tooling_%' AND is_active = true
        ORDER BY sort_order
      `);
      await pool2.end();
      const toolFields: any[] = toolQr.rows;
      const rowDef = toolFields.find((f:any) => f.field_key === 'tooling_row');
      const tools: any[] = data.tooling;
      if (rowDef) {
        newToolRowH = Number(rowDef.note ?? '15') || 15;
        const xs = String(rowDef.data_source ?? '').split(',').map(Number);
        newToolXs = NEW_TOOL_DEF_XS.map((d, i) => (Number.isFinite(xs[i]) && xs[i] > 0 ? xs[i] : d));
        const firstBase = p1H - Number(rowDef.y);
        // テンプレートの表の下端(上から761pt)より上に入る行数だけP1に印字し、残りは続きページへ
        let cap = 0;
        while (cap < 60 && firstBase - cap * newToolRowH >= (p1H - 761) + 3) cap++;
        cap = Math.max(1, cap);
        tools.slice(0, cap).forEach((t: any, ri: number) => drawNewToolRow(p1Page, t, firstBase - ri * newToolRowH, ri + 1));
        contTools.push(...tools.slice(cap));
        console.log(`[setupsheet][NEW] mc_id=${mcId} ツーリング ${tools.length}行 (P1=${Math.min(cap, tools.length)}行 / 続き=${contTools.length}行)`);
      } else {
        // 行定義が無い場合も情報を落とさない: 全行を続きページに印字
        contTools.push(...tools);
      }
    }

    // ── 新規段取シート(続き)ページ: ツーリングの続き・備考全文・長い項目の全文 ──
    if (contTools.length > 0 || noteFullText) {
      const A4W = 595.28, A4H = 841.89, M = 37, BOTTOM = 50;
      let pg: any = null;
      let y = 0;
      const newPage = () => {
        pg = finalDoc.addPage([A4W, A4H]);
        const title = kit1.safe(`${T('newSheetCont')}　${T('partId')} ${data.part?.partId ?? ''}　${T('machiningId')} ${data.machiningId ?? ''}　MCID ${data.legacyMcid ?? ''}　${T('drawingNo')} ${data.part?.drawingNo ?? ''}`);
        pg.drawText(title, { x: M, y: A4H - 45, size: kit1.fitFs(title, 11, A4W - 2 * M, 6), font: font1, color: rgb(0,0,0) });
        pg.drawLine({ start: { x: M, y: A4H - 52 }, end: { x: A4W - M, y: A4H - 52 }, thickness: 1, color: rgb(0,0,0) });
        y = A4H - 64;
      };
      const section = (title: string) => {
        if (!pg || y - 30 < BOTTOM) newPage();
        pg.drawText(title, { x: M, y: y - 10, size: 9, font: font1, color: rgb(0,0,0) });
        y -= 16;
      };
      const toolHeader = () => {
        NEW_TOOL_LABELS.forEach((lb, ci) => pg.drawText(lb, { x: newToolXs[ci], y: y - 11, size: 8, font: font1, color: rgb(0,0,0) }));
        pg.drawLine({ start: { x: M, y: y - 15 }, end: { x: NEW_TABLE_RIGHT, y: y - 15 }, thickness: 0.8, color: rgb(0,0,0) });
        y -= 16;
      };
      if (contTools.length > 0) {
        section(T('toolingCont'));
        toolHeader();
        contTools.forEach((t: any, i: number) => {
          if (y - newToolRowH < BOTTOM) { newPage(); section(T('toolingCont')); toolHeader(); }
          drawNewToolRow(pg, t, y - newToolRowH / 2 - 7 * 0.35, i + 1);
          pg.drawLine({ start: { x: M, y: y - newToolRowH }, end: { x: NEW_TABLE_RIGHT, y: y - newToolRowH }, thickness: 0.4, color: rgb(0.6,0.6,0.6) });
          y -= newToolRowH;
        });
        y -= 8;
      }
      const printFullText = (title: string, body: string) => {
        section(title);
        for (const ln of kit1.wrap(body, A4W - 2 * M - 6, 8)) {
          if (y - 11 < BOTTOM) { newPage(); section(`${title}${T('cont')}`); }
          if (ln) pg.drawText(ln, { x: M + 4, y: y - 9, size: 8, font: font1, color: rgb(0,0,0) });
          y -= 11;
        }
        y -= 8;
      };
      if (noteFullText) printFullText(T('noteFull'), noteFullText);
      if (cellOverflow.length > 0) printFullText(T('overflowFull'), cellOverflow.join('\n'));
    }

    // P2をfinalDocにコピーしてからそのページに描画
    const p2Doc = await PDFDocument.load(p2Bytes);
    const [_p2Imported] = await finalDoc.copyPages(p2Doc, [0]);
    finalDoc.addPage(_p2Imported);
    const p2Page = finalDoc.getPage(finalDoc.getPageCount() - 1);   // 続きページがある場合も最終ページ
    applyTemplateLabels(p2Page, 'template_p2', lang, singleFont);
    const p2H = p2Page.getHeight();
    const font2 = singleFont;

    const p2Fields = templates.filter(f => f.name === 'mc_setup_p2');
    for (const f of p2Fields) {
      if (f.field_key === '__page_no__') {
        p2PageNoPos = { x: Number(f.x), y: Number(f.y), size: Number(f.font_size) || 8 };
        // 発行日時をp2の左下余白に印字
        const issuedAtNew = new Date().toLocaleString(lang === 'vi' ? 'vi-VN' : 'ja-JP', { timeZone:'Asia/Tokyo',
          year:'numeric', month:'2-digit', day:'2-digit',
          hour:'2-digit', minute:'2-digit', second:'2-digit' });
        try {
          p2Page.drawRectangle({ x: 29, y: Number(f.y)-1, width: 115, height: 10, color: rgb(1,1,1), borderWidth: 0 });
          p2Page.drawText(`${T('issued')}: ${issuedAtNew}`, { x: 30, y: Number(f.y), size: 10.5, font: font2, color: rgb(0.4,0.4,0.4) });
        } catch(_) {}
        continue;
      }
      const text = resolve(f.data_source);
      if (!text) continue;
      if (f.field_key === 'note' && text.includes('\n')) {
        const lh = Number(f.font_size) * 1.4;
        text.split(/\n|\r\n/).forEach((line: string, i: number) => {
          if (!line.trim()) return;
          p2Page.drawText(line, { x: Number(f.x), y: Number(f.y) - i * lh, size: Number(f.font_size), font: font2, color: rgb(0,0,0) });
        });
      } else {
        p2Page.drawText(text, {
          x: Number(f.x), y: Number(f.y), size: Number(f.font_size), font: font2, color: rgb(0,0,0),
        });
      }
    }

    // ページ番号: 続きページを含めた総ページ数で印字(図のページを付ける前の段取シート部分)
    {
      const total = finalDoc.getPageCount();
      const pos = p1PageNoPos ?? p2PageNoPos ?? { x: 500, y: 18, size: 9 };
      finalDoc.getPages().forEach((pg: any, i: number) => {
        const isP2 = i === total - 1;
        const ps = isP2 ? (p2PageNoPos ?? pos) : (i === 0 ? (p1PageNoPos ?? pos) : pos);
        const txt = (i === 0 || isP2) ? `${i + 1} / ${total}` : `${i + 1} / ${total} ${T('pageSuffix')}`;
        try { pg.drawText(txt, { x: ps.x, y: ps.y, size: ps.size, font: singleFont, color: rgb(0,0,0) }); } catch(_) {}
      });
    }

    // ★ P1/P2は既にfinalDocに追加済み（先行生成・描画済み）
    //    sharedFont = singleFont（1回だけembedしたフォント）
    const sharedFont = singleFont;
    {
      const issuedAtStr = new Date().toLocaleString(lang === 'vi' ? 'vi-VN' : 'ja-JP', { timeZone:'Asia/Tokyo',
        year:'numeric', month:'2-digit', day:'2-digit',
        hour:'2-digit', minute:'2-digit', second:'2-digit' });
      const dtText = `${T('issued')}: ${issuedAtStr}`;
      const dtSz = 10.5;
      const dtY  = 15;
      const dtX  = 30;
      finalDoc.getPages().forEach(pg => {
        try {
          pg.drawRectangle({ x: dtX-1, y: dtY-1, width: 120, height: dtSz*1.8+2, color: rgb(1,1,1), borderWidth: 0 });
          pg.drawText(dtText, { x: dtX, y: dtY, size: dtSz, font: sharedFont, color: rgb(0.4,0.4,0.4) });
        } catch(_) {}
      });
    }

    // ── 「図を含める」: 段取シートの後に全ての図(DRAWING)を続けて印刷 ──
    if (options.include_drawings === true) {
      const drawFiles = await this.prisma.mcFile.findMany({
        where:   { mcProgramId: mcId, fileType: 'DRAWING', isDeleted: false },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select:  { filePath: true, mimeType: true, originalName: true },
      });
      const added = await appendDrawingPages(finalDoc, drawFiles);
      console.log(`[setupsheet] 図を追加 mc_id=${mcId}: ${drawFiles.length}ファイル → ${added}ページ`);
    }

    // ── プレビュー透かし処理 ──
    const isPreview = (options as any).is_preview === true;
    if (isPreview) {
      // 全ページに「プレビュー」透かしを描画
      const allPages = finalDoc.getPages();
      // sharedFont を再利用（embedFont を追加しない）
      const wFont = sharedFont;
      const { degrees } = await import('pdf-lib');
      for (const page of allPages) {
        const { width, height } = page.getSize();
        // 対角方向に「プレビュー」を薄いグレーで複数回描画
        const wText = T('preview');
        const wSize = 60;
        const wColor = rgb(0.75, 0.75, 0.75);
        const positions = [
          { x: width * 0.15, y: height * 0.25 },
          { x: width * 0.35, y: height * 0.55 },
          { x: width * 0.55, y: height * 0.75 },
        ];
        for (const pos of positions) {
          page.drawText(wText, {
            x: pos.x, y: pos.y,
            size: wSize,
            font: wFont,
            color: wColor,
            rotate: degrees(35),
            opacity: 0.35,
          });
        }
      }
    }

    const pdfBytes = await finalDoc.save({ useObjectStreams: true });
    let pdfBuffer = Buffer.from(pdfBytes);


    // プレビューの場合はDB記録・ファイル保存をスキップ
    if (!(options as any).is_preview) {
      // ── 段取シートPDF永続保存（ISO トレーサビリティ）──
      let savedPdfPath: string | null = null;
      try {
        const _stg = await this.prisma.companySetting.findFirst({ select: { mcStoragePath: true, uploadBasePath: true } });
        const _base = _stg?.mcStoragePath ?? _stg?.uploadBasePath ?? '/mnt/mc_files/MC/files';
        let _ssDir = require('path').join(_base, 'setupsheet', String(mcId));
        try {
          if (!require('fs').existsSync(_ssDir)) require('fs').mkdirSync(_ssDir, { recursive: true });
          require('fs').accessSync(_ssDir, require('fs').constants.W_OK);
        } catch (_se: any) {
          console.warn('[setupsheet] SMBパス書込不可(' + _ssDir + '): ' + _se?.message + ' → ローカルフォールバック');
          _ssDir = require('path').join('/var/tmp/machcore_setupsheet', String(mcId));
          if (!require('fs').existsSync(_ssDir)) require('fs').mkdirSync(_ssDir, { recursive: true });
        }
        console.log('[setupsheet] 保存先: ' + _ssDir);
        const _now = new Date();
        const _ts = String(_now.getFullYear()) + String(_now.getMonth()+1).padStart(2,'0') + String(_now.getDate()).padStart(2,'0') + '_' + String(_now.getHours()).padStart(2,'0') + String(_now.getMinutes()).padStart(2,'0') + String(_now.getSeconds()).padStart(2,'0');
        const _fn = 'setup_' + String(mcId) + '_' + _ts + '.pdf';
        savedPdfPath = require('path').join(_ssDir, _fn);
        require('fs').writeFileSync(savedPdfPath, pdfBuffer);
        console.log('[setupsheet] saved: ' + savedPdfPath + ' (' + Math.round(pdfBuffer.length/1024) + 'KB)');
      } catch (_pe: any) {
        console.warn('[setupsheet] PDF保存失敗:', _pe?.message);
        savedPdfPath = null;
      }
      await this.prisma.mcSetupSheetLog.create({
        data: { mcProgramId: mcId, operatorId, version: data.version ?? null,
                pdfPath: savedPdfPath,
                sheetType: 'NEW',
                printMethod: (options as any).print_method ?? null,
                // [No.57] 仮登録で選んだ機械を印刷時の機械として記録(ダッシュボードの機械別表示に使う)
                machineIdLog: (options as any).machine_id ?? null,
                ...(typeof (options as any).is_reference !== 'undefined' ? { isReference: (options as any).is_reference } : {}) },
      }).catch((e: any) => console.warn('McSetupSheetLog insert failed:', e?.message));
    }
    return pdfBuffer;
  }



  // ══════════════════════════════════════════
  // 新規仮データでプレビューPDF生成（DBに保存しない）
  // ══════════════════════════════════════════
  async previewNew(dto: any, operatorId: number): Promise<Buffer> {
    const part = await this.prisma.part.findUnique({ where: { id: dto.part_id } });
    if (!part) throw new NotFoundException(`part_id ${dto.part_id} が存在しません`);
    const machine = dto.machine_id
      ? await this.prisma.machine.findUnique({ where: { id: dto.machine_id } })
      : null;

    // 一時MCレコードを作成してPDF生成し、その後削除
    const prevMachId = dto.machining_id ?? 999999999;
    const existingPrevMach = await this.prisma.mcMachiningDetail.findUnique({ where: { machiningId: prevMachId } });
    if (!existingPrevMach) {
      const naming = await this.resolveProgramNaming(dto.machine_id, prevMachId);
      await this.prisma.mcMachiningDetail.create({
        data: {
          machiningId:   prevMachId,
          version:       INITIAL_VERSION,
          machineId:     dto.machine_id      ?? null,
          oNumber:       dto.o_number        ?? null,
          clampNote:     dto.clamp_note      ?? null,
          cycleTimeSec:  dto.cycle_time_sec  ?? null,
          mcProcessNo:   dto.mc_process_no   ?? null,
          fileName:      normalizeWpdExt(dto.file_name) ?? naming.fileName,
          pgIsFolder:    naming.pgIsFolder,
          pgFolderName:  naming.pgFolderName,
          commonPartCode: dto.common_part_code ?? null,
          creatorId:     operatorId,
        },
      });
    }
    const tempMc = await this.prisma.mcProgram.create({
      data: {
        partId:       dto.part_id,
        machiningId:  prevMachId,
        machiningQty: dto.machining_qty ?? 1,
        note:         dto.note          ?? null,
        legacyMcid:   prevMachId,
        registeredBy: operatorId,
        status:       'NEW',
      },
    });

    try {
      const pdfBuffer = await this.generateSetupSheetPdf(tempMc.id, operatorId, {
        include_tooling:  false,
        include_clamp:    false,
        include_drawings: dto.include_drawings ?? false,
        is_preview:       true,
      } as any);
      return pdfBuffer;
    } finally {
      // 必ずDB削除（プレビューなのでデータ残さない）
      await this.prisma.mcProgram.delete({ where: { id: tempMc.id } }).catch(() => {});
      if (!existingPrevMach) {
        await this.prisma.mcMachiningDetail.delete({ where: { machiningId: prevMachId } }).catch(() => {});
      }
    }
  }

  // ══════════════════════════════════════════
  // MC新規作成+段取シート印刷 (1トランザクション)
  // 競合時は次の加工IDで再試行
  // ══════════════════════════════════════════
  async createAndPrint(dto: any, operatorId: number): Promise<Buffer> {
    const part = await this.prisma.part.findUnique({ where: { id: dto.part_id } });
    if (!part) throw new NotFoundException(`part_id ${dto.part_id} が存在しません`);

    let machiningId: number = dto.machining_id;
    let mcId: number | null = null;
    let retried = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      // 加工IDの競合チェック
      const existing = await this.prisma.mcProgram.findFirst({
        where: { machiningId },
      });
      if (existing) {
        // 競合 → 旧システム準拠: MAX(legacy_mcid, machiningId)+1 で再採番
        machiningId = await this.calcNextId();
        retried = true;
        continue;
      }

      try {
        const mc = await this.prisma.$transaction(async (tx) => {
          // McMachiningDetail が既存かチェック（共通部品登録時は作らない）
          const existingMach = await tx.mcMachiningDetail.findUnique({ where: { machiningId } });
          if (!existingMach) {
            const naming = await this.resolveProgramNaming(dto.machine_id, machiningId);
            await tx.mcMachiningDetail.create({
              data: {
                machiningId,
                version:       INITIAL_VERSION,
                machineId:     dto.machine_id      ?? null,
                oNumber:       dto.o_number        ?? null,
                clampNote:     dto.clamp_note      ?? null,
                cycleTimeSec:  dto.cycle_time_sec  ?? null,
                mcProcessNo:   dto.mc_process_no   ?? null,
                fileName:      normalizeWpdExt(dto.file_name) ?? naming.fileName,
                pgIsFolder:    naming.pgIsFolder,
                pgFolderName:  naming.pgFolderName,
                commonPartCode: dto.common_part_code ?? null,
                creatorId:     operatorId,
              },
            });
          }
          const created = await tx.mcProgram.create({
            data: {
              partId:        dto.part_id,
              machiningId,
              machiningQty:  dto.machining_qty   ?? 1,
              note:          dto.note            ?? null,
              legacyMcid:    machiningId,
              registeredBy:  operatorId,
              status:        'NEW',
            },
          });
          const capVer = (await tx.mcMachiningDetail.findUnique({ where: { machiningId }, select: { version: true } }))?.version ?? '1.0001';
          await tx.mcChangeHistory.create({
            data: {
              mcProgramId:  created.id,
              changeType:   'NEW_REGISTRATION',
              operatorId,
              versionAfter: capVer,
              content:      '新規登録',
            },
          });
          await tx.operationLog.create({
            data: { userId: operatorId, mcProgramId: created.id, actionType: 'MC_EDIT_SAVE', metadata: { action: 'create' } },
          });
          return created;
        });
        mcId = mc.id;
        break;
      } catch (e: any) {
        if (e.code === 'P2002') {
          // unique制約違反 → 旧システム準拠: MAX(legacy_mcid, machiningId)+1 で再採番
          machiningId = await this.calcNextId();
          retried = true;
        } else {
          throw e;
        }
      }
    }

    if (mcId === null) throw new Error('加工IDの確定に失敗しました。再度お試しください。');

    // 出力方式(マスタ): DIRECT=サーバから直接印刷 / MANUAL=画面に表示して手動印刷
    const printMode: PrintMethod = await getPrintMode(this.prisma);

    // PDF生成 + 印刷ログ記録
    const pdfBuffer = await this.generateSetupSheetPdf(mcId, operatorId, {
      include_tooling: false,
      include_clamp:   false,
      include_drawings: dto.include_drawings ?? false,
      // [No.57] 仮登録の画面で選んだ機械 = この段取シートを使う機械
      machine_id:      dto.machine_id ?? null,
      print_method:    printMode,
    } as any);

    // 手動印刷: プリンタへは送らず、発行した段取シートを画面に返す
    if (printMode === 'MANUAL') {
      logPrintOutput(this.prisma, 'INFO', `MC create-and-print 手動印刷(画面表示)で発行: mc_id=${mcId}`,
        { mcId, machiningId, operatorId, printMethod: 'MANUAL', sheetType: 'NEW' });
      return Buffer.from(JSON.stringify(manualPrintResult(pdfBuffer,
        retried ? `加工IDが競合したため ${machiningId} で登録しました。${MANUAL_PRINT_MESSAGE}` : MANUAL_PRINT_MESSAGE,
        { mc_id: mcId, machining_id: machiningId, retried })));
    }

    // プリンタへ送信
    const setting = await this.prisma.companySetting.findFirst({ select: { printerName: true, mcPrinter: true, duplexPrint: true } });
    const printerName = setting?.mcPrinter || setting?.printerName;
    if (!printerName) throw new Error('MCプリンタが設定されていません。管理画面のシステム設定でMCチーム用プリンタを設定してください。');
    const tmpPath = `/tmp/machcore-mc-newprint-${mcId}-${Date.now()}.pdf`;
    fs.writeFileSync(tmpPath, pdfBuffer);
    const duplexOptNew = (setting as any)?.duplexPrint ? ' -o sides=two-sided-long-edge' : '';
    const lpCmdNew = `lp -d ${printerName} -o media=A4${duplexOptNew} "${tmpPath}"`;
    console.log(`[DUPLEX-DEBUG][MC][create-and-print] mc_id=${mcId} printer=${printerName} duplexPrint(DB)=${(setting as any)?.duplexPrint} cmd=${lpCmdNew}`);
    this.prisma.systemLog.create({ data: { level: 'DEBUG', category: 'PRINT', message: `MC create-and-print lp実行: ${lpCmdNew}`, detail: { mcId, printerName, duplexPrint: (setting as any)?.duplexPrint } } }).catch(() => {});
    try {
      const lpOutNew = execSync(lpCmdNew, { timeout: 15000 });
      console.log(`[DUPLEX-DEBUG][MC][create-and-print] lp成功 stdout=${lpOutNew?.toString()?.trim()}`);
    } catch (lpErrNew: any) {
      console.error(`[DUPLEX-DEBUG][MC][create-and-print] lp失敗 message=${lpErrNew?.message} stderr=${lpErrNew?.stderr?.toString?.()}`);
      this.prisma.systemLog.create({ data: { level: 'ERROR', category: 'PRINT', message: `MC create-and-print lp失敗: ${lpErrNew?.message}`, detail: { mcId, printerName, stderr: lpErrNew?.stderr?.toString?.() } } }).catch(() => {});
      throw lpErrNew;
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /**/ }
    }

    logPrintOutput(this.prisma, 'INFO', `MC create-and-print 直接印刷で発行: mc_id=${mcId} printer=${printerName}`,
      { mcId, machiningId, operatorId, printMethod: 'DIRECT', sheetType: 'NEW', printerName });
    return Buffer.from(JSON.stringify({
      mc_id:        mcId,
      machining_id: machiningId,
      retried,
      print_method: 'DIRECT',
      message:      retried
        ? `加工IDが競合したため ${machiningId} で登録しました。${printerName} に送信しました`
        : `${printerName} に送信しました`,
    }));
  }


  // ══════════════════════════════════════════════════════
  // リピート段取シートPDF生成 v5
  //
  // 生成方式:
  //   [P1] repeat_header.pdf をロードし基本情報(備考・クランプ除く)を差し込み
  //        → curY = __header_end_y__(pdfkit座標) から変換した位置
  //        → 備考ブロック: ラベル+外枠+テキストを動的高さで描画
  //        → クランプブロック: 同上
  //        → ツーリング明細(カラムヘッダ + 明細行 + 行罫線)
  //        → WO枠
  //        → IP列
  //        → ページが足りなければ空白ページ追加
  //   [最終P] template_repeat_p2.pdf を最終ページとして結合
  //
  //   pdf-lib座標系: Y=0が下, Y=pageHeightが上
  //   ページ下マージン: 30pt
  // ══════════════════════════════════════════════════════
  async generateRepeatSetupSheetPdf(
    mcId:       number,
    operatorId: number,
    options: {
      include_tooling?:        boolean;
      include_clamp?:          boolean;
      include_drawings?:       boolean;
      include_work_offsets?:   boolean;
      include_index_programs?: boolean;
      is_reference?:           boolean;
      is_preview?:             boolean;
      force_watermark?:        boolean;
    } = {},
  ): Promise<Buffer> {
    const data = await this.getPrintData(mcId) as any;
    const lang: SheetLang = await getSheetLang(this.prisma);   // 言語は画面設定(system_settings.default_language)と共通
    const T = (k: string) => sheetText(lang, k);
    const d    = data as any;
    const part    = d.part    ?? {};
    const machine = d.machine ?? {};
    // 発行時入力機械名を解決
    if ((options as any).machine_id) {
      try {
        const m = await this.prisma.machine.findUnique({ where: { id: (options as any).machine_id }, select: { machineCode: true, machineName: true } });
        // [No.64] 機械コードと機種名の両方を印字
        // スペース(全角含む)を除いて機械コードと機種名が同じなら機械コードだけ
        if (m) (options as any)._machineName = machineLabel(m);
      } catch {}
    }

    // ── 作業統計集計（repeat_p2 統計フィールド用）──
    // [No.45] 旧システム(フォーム 加工シュミレーション／加工シュミレーションサブ、クエリ 加工シュミレーション、
    //   レポート ﾏｼﾆﾝｸﾞﾌﾟﾘﾝﾄ、関数 OnOffTime / Dw4Up5)と同じ計算にする。
    //   対象: 同じ加工ID(共通登録で結ばれた全MCID)の作業記録のうち、段取時間・加工時間・総時間・
    //         サイクルタイム/1P・段取ワーク数・ワーク数がすべて入っている記録。過去のデータ件数 = その件数(Count(*))
    //   段取: danHM(分)。平均段取 = Int(Avg(danHM)*10)/10、最短段取 = Min(danHM)
    //   脱着(記録ごと): RosTimeM = kakoHM − Int(1個の時間(分)×(ﾜｰｸ数−段取_ﾜｰｸ数))
    //         OnOffTime = ﾜｰｸ数=段取_ﾜｰｸ数 なら RosTimeM÷ﾜｰｸ数、それ以外は RosTimeM÷(ﾜｰｸ数−段取_ﾜｰｸ数)
    //         脱着 = Dw4Up5(OnOffTime, 1)(小数1桁で四捨五入)。平均脱着 = Int(Avg*10)/10、最短脱着 = Min
    //   今の1個の時間 Stime = Int((加工時間H×60＋M＋S÷60)÷加工個数×10)/10 (マシニングの値)
    //   過去の平均値 総時間 = 平均段取 ＋ (Stime ＋ 平均脱着)×今回のワーク数
    //   過去ベスト   総時間 = 最短段取 ＋ (Stime ＋ 最短脱着)×今回のワーク数
    //   表示 = Int(分÷60) 時間、Int(分 − 時間×60) 分(旧と同じ切捨て)。表記は時間表記の統一(No.5/No.39)に合わせ 0h0m0s
    const vbInt = (x: number) => Math.floor(x);                       // VBA の Int(負は小さい方へ)
    const dw4up5 = (x: number, keta: number) => {                      // 旧 MC_func.Dw4Up5
      const p = Math.pow(10, keta);
      const n1 = vbInt(x * p * 10) - vbInt(x * p) * 10;
      return (n1 >= 5 ? vbInt(x * p) + 1 : vbInt(x * p)) / p;
    };
    const fmtStatMin = (min: number | null): string => {
      if (min == null || !Number.isFinite(min)) return '';
      const h = vbInt(min / 60);
      const m = vbInt(min - h * 60);
      const s = vbInt((min - h * 60 - m) * 60 + 1e-9);
      return `${h}h${m}m${s}s`;
    };
    const thisQty: number | null = (options as any).quantity != null && !isNaN(Number((options as any).quantity))
      ? Number((options as any).quantity) : null;
    let stats: { setupAvgHM:string; setupBestHM:string; totalAvgHM:string; totalBestHM:string; workCount:number | null; recordCount:number } | null = null;
    try {
      const wrs = await this.prisma.workRecord.findMany({
        where: {
          mcProgram:        { is: { machiningId: d.machiningId } },
          setupTimeMin:     { not: null },
          machiningTimeMin: { not: null },
          totalTimeMin:     { not: null },
          cycleTimeSec:     { not: null },
          setupWorkCount:   { not: null },
          quantity:         { not: null },
        },
        select: { setupTimeMin: true, machiningTimeMin: true, cycleTimeSec: true, cyclePcs: true, setupWorkCount: true, quantity: true },
      });
      const dan: number[] = [];
      const dt:  number[] = [];
      for (const r of wrs as any[]) {
        dan.push(Number(r.setupTimeMin));
        const W  = Number(r.quantity);
        const Dw = Number(r.setupWorkCount);
        // 旧 ｻｲｸﾙﾀｲﾑ/1P = 1サイクルの時間 ÷ 個/1サイクル(秒は整数で記録されていた)
        const per1Sec = Math.round(Number(r.cycleTimeSec) / (Number(r.cyclePcs) > 0 ? Number(r.cyclePcs) : 1));
        const stMin = per1Sec / 60;
        const ros = Number(r.machiningTimeMin) - vbInt(stMin * (W - Dw));
        const div = W === Dw ? W : (W - Dw);
        if (div === 0) continue;   // 旧では 0 除算のエラーになる記録(脱着の集計から外す)
        dt.push(dw4up5(ros / div, 1));
      }
      const avg = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
      const avgDan  = avg(dan);
      const avgDanR = avgDan  != null ? vbInt(avgDan * 10) / 10 : null;
      const minDan  = dan.length ? Math.min(...dan) : null;
      const avgDt   = avg(dt);
      const avgDtR  = avgDt != null ? vbInt(avgDt * 10) / 10 : null;
      const minDt   = dt.length ? Math.min(...dt) : null;
      const cyc = d.cycleTimeSec != null ? Number(d.cycleTimeSec) : null;
      const kosu = Number(d.machiningQty) > 0 ? Number(d.machiningQty) : null;
      const sTime = cyc != null && kosu != null ? vbInt((cyc / 60) / kosu * 10) / 10 : null;
      const totalAvg  = (avgDanR != null && sTime != null && avgDtR != null && thisQty != null) ? avgDanR + (sTime + avgDtR) * thisQty : null;
      const totalBest = (minDan  != null && sTime != null && minDt  != null && thisQty != null) ? minDan  + (sTime + minDt)  * thisQty : null;
      stats = {
        setupAvgHM:  fmtStatMin(avgDanR),
        setupBestHM: fmtStatMin(minDan),
        totalAvgHM:  fmtStatMin(totalAvg),
        totalBestHM: fmtStatMin(totalBest),
        workCount:   thisQty,          // 今回のワーク数(旧 加工シュミレーション.ワーク数)
        recordCount: wrs.length,       // 過去のデータ件数(旧 Count(*))
      };
    } catch(_statErr: any) {
      console.warn('[repeat_p2 stats] 統計集計失敗:', _statErr?.message);
    }

    const FONT_PATH = '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf';
    const ASSETS    = process.cwd() + '/assets';

    const { PDFDocument: PDFLib, rgb, degrees } = await import('pdf-lib');
    const fontkit = await import('@pdf-lib/fontkit');
    void FONT_PATH;

    // ── DB からフィールド定義を一括取得 ──
    const { Pool } = await import('pg');
    const DB_URL = process.env.DATABASE_URL || 'postgresql://machcore:machcore_pass_change_me@localhost:5440/machcore_dev?schema=public';
    const pool = new Pool({ connectionString: DB_URL });
    const qr = await pool.query(`
      SELECT t.name as tpl_name, f.field_key, f.label, f.x, f.y, f.font_size,
             f.data_source, f.sort_order, f.note, f.is_active
      FROM pdf_templates t
      JOIN pdf_field_definitions f ON f.template_id = t.id
      WHERE t.name IN ('repeat_header','repeat_tooling','repeat_wo','repeat_ip','repeat_p2')
        AND t.is_active = true AND f.is_active = true
      ORDER BY t.id, f.sort_order
    `);
    await pool.end();
    const allFields: any[] = qr.rows;
    const fieldsByTpl = (tpl: string) => allFields.filter((f: any) => f.tpl_name === tpl);

    // ── ヘルパー ──
    const fmtDate = (v: any) => {
      if (!v) return '';
      const dt = new Date(v);
      return `${dt.getFullYear()}/${String(dt.getMonth()+1).padStart(2,'0')}/${String(dt.getDate()).padStart(2,'0')}`;
    };
    const fmtVer = (v: string) => v ? v.replace(/^(\d+)\.(\d{4})$/,(_:any,a:any,b:any)=>a+'.'+b) : '';
    const resolveVal = (src: string): string => {
      if (!src) return '';
      // __stat__ プレフィックスは統計値キー、__option_ は発行前の確認で入力した値(今回使用機械・今回のワーク数・用途)なので通過させる
      // [No.52] 従来は __option_ もここで空文字にしていたため、作業記録ページの今回使用機械・今回のワーク数が印字されなかった
      if (src.startsWith('__') && !src.startsWith('__stat_') && !src.startsWith('__option_')) return '';
      if (src === 'approvedAt')   return fmtDate(d.approvedAt);
      if (src === 'registeredAt') return fmtDate(d.registeredAt);
      if (src === 'version')      return fmtVer(d.version ?? '');
      // (5) cycleTimeSec -> XH YM ZS 形式
      if (src === 'cycleTimeSec') {
        if (d.cycleTimeSec == null) return '';
        const totalSec = Math.round(Number(d.cycleTimeSec));
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        return `${h}h${m}m${s}s`;
      }
      if (src === 'part.partId')  return String(part.partId  ?? '');
      // (4) 加工ID
      if (src === 'machiningId')  return String(d.machiningId ?? '');
      // (4) MCIDは旧MCID(legacyMcid)を表示
      if (src === 'legacyMcid')   return String(d.legacyMcid ?? '');
      if (src === 'id')           return String(d.legacyMcid ?? mcId);
      // (6) ファイル名・フォルダ名
      if (src === 'fileName')  return d.fileName ?? '';
      if (src === 'folder1')   return d.folder1  ?? '';
      if (src === 'folder2')   return d.folder2  ?? '';
      // (7) 作業統計（repeat_p2用）
      if (src === '__stat_setup_avg__')  return (stats as any)?.setupAvgHM  ?? '';
      if (src === '__stat_setup_best__') return (stats as any)?.setupBestHM ?? '';
      if (src === '__stat_total_avg__')  return (stats as any)?.totalAvgHM  ?? '';
      if (src === '__stat_total_best__') return (stats as any)?.totalBestHM ?? '';
      if (src === '__stat_work_count__') return (stats as any)?.workCount   != null ? String((stats as any).workCount)   : '';
      if (src === '__stat_rec_count__')  return (stats as any)?.recordCount != null ? String((stats as any).recordCount) : '';
      // 発行時入力値（フロントから options で渡される）
      if (src === '__option_quantity__') return (options as any).quantity  != null ? String((options as any).quantity)  : '';
      if (src === '__option_machine__')  return (options as any).machine_id != null
        ? (() => { try { return String((options as any)._machineName ?? (options as any).machine_id); } catch { return ''; } })()
        : '';
      if (src === '__option_purpose__')  {
        const p = (options as any).purpose;
        return p === 'setup' ? T('purposeSetup') : p === 'reference' ? T('purposeReference') : p === 'continuous' ? T('purposeContinuous') : '';
      }
      const keys = src.split('.');
      // 機械は「機械コード <機械名>」(同じなら機械コードのみ)で印字する(画面と同じ規則)
      if (keys[0] === 'machine' && d.machine) return machineLabel(d.machine);
      let val: any = d;
      for (const k of keys) { val = val?.[k]; if (val == null) return ''; }
      return String(val ?? '');
    };

    // テンプレートPDFロード
    const loadTpl = async (filename: string) => {
      const p = `${ASSETS}/${filename}`;
      if (!fs.existsSync(p)) return null;
      const doc = await PDFLib.load(fs.readFileSync(p));
      doc.registerFontkit(fontkit.default ?? fontkit);
      (doc as any).__tplName = filename.replace(/\.pdf$/, '');   // 日本語ラベル上書き(ベトナム語)用
      return doc;
    };

    // ── 結合用ドキュメント ──
    const finalDoc = await PDFLib.create();
    finalDoc.registerFontkit(fontkit.default ?? fontkit);
    const finalFont = await embedSheetFont(finalDoc, lang) as any;
    const kit = makePdfTextKit(finalFont);
    let totalPages = 0;

    // 定数
    // [No.80] 余白は左右1cm・上下2cm。本文の座標(x=30〜565、上端=上から36pt)を印刷直前に
    //   SHEET_MARGIN_* の位置へ写す(fitSheetPage)。下端はその換算で下2cmになる位置(下から83pt)
    // [No.106] 上の余白が多いとの指摘で、上だけ1cmに(下は2cmのまま)。上を詰めた分だけ本文の下端を下げ、1ページの行数を増やす
    const SHEET_MARGIN_LR = 28.35, SHEET_MARGIN_TB = 56.7, SHEET_MARGIN_TOP = 28.35, SHEET_BODY_TOP = 36;
    const PAGE_BOTTOM_MARGIN = 55;
    const BLOCK_MARGIN       = 6;
    const ROW_LINE_COLOR     = rgb(0.6, 0.6, 0.6);
    const ROW_LINE_W         = 0.4;
    const BOX_LINE_COLOR     = rgb(0.3, 0.3, 0.3);
    const BOX_LINE_W         = 0.6;
    const LABEL_BG_COLOR     = rgb(0.92, 0.92, 0.92);

    // 現在の作業ページ・Y座標
    let curPage: any = null;
    let curPageH = 0;
    let curY = 0;

    // 新ページ追加（MediaBox/CropBoxをA4に強制設定でサイズ問題解決）
    const A4_W_PT = 595.28, A4_H_PT = 841.89;
    const { PDFName } = await import('pdf-lib');
    const addNewPage = async (tplDoc: any, tplPageIdx = 0) => {
      let pg: any;
      if (tplDoc) {
        [pg] = await finalDoc.copyPages(tplDoc, [tplPageIdx]);
        finalDoc.addPage(pg);
        // MediaBoxとCropBoxを強制的にA4に設定
        // （テンプレートPDFのページサイズに関わらずA4で表示される）
        try {
          const a4box = finalDoc.context.obj([0, 0, A4_W_PT, A4_H_PT]);
          pg.node.set(PDFName.of('MediaBox'), a4box);
          // CropBoxを削除（MediaBoxが優先される）
          pg.node.delete(PDFName.of('CropBox'));
        } catch(_) {}
      } else {
        pg = finalDoc.addPage([A4_W_PT, A4_H_PT]);
      }
      totalPages++;
      curPage  = finalDoc.getPage(finalDoc.getPageCount() - 1);
      if (tplDoc && (tplDoc as any).__tplName) applyTemplateLabels(curPage, (tplDoc as any).__tplName, lang, finalFont);
      curPageH = curPage.getSize().height;
      curY     = curPageH - SHEET_BODY_TOP;
      return curPage;
    };

    // テキスト描画
    const drawTxt = (text: string, x: number, y: number, size: number, color = rgb(0,0,0)) => {
      if (!text || !curPage) return;
      const t = kit.safe(text).replace(/\n/g, ' ');
      if (!t) return;
      try { curPage.drawText(t, { x, y, size, font: finalFont, color }); }
      catch (e: any) { console.warn(`[setupsheet] 印字失敗 mc_id=${mcId}: ${e?.message} text=${t.slice(0, 40)}`); }
    };

    // 水平罫線
    const drawHLine = (x1: number, x2: number, y: number, w = ROW_LINE_W, color = ROW_LINE_COLOR) => {
      if (!curPage) return;
      try { curPage.drawLine({ start:{x:x1,y}, end:{x:x2,y}, thickness:w, color }); } catch(_) {}
    };

    // 矩形描画（枠線のみ・塗りなし）
    const drawRect = (x: number, y: number, w: number, h: number) => {
      if (!curPage) return;
      try { curPage.drawLine({ start:{x,y},       end:{x:x+w,y},       thickness:BOX_LINE_W, color:BOX_LINE_COLOR }); } catch(_) {}
      try { curPage.drawLine({ start:{x,y:y+h},   end:{x:x+w,y:y+h},  thickness:BOX_LINE_W, color:BOX_LINE_COLOR }); } catch(_) {}
      try { curPage.drawLine({ start:{x,y},        end:{x,y:y+h},       thickness:BOX_LINE_W, color:BOX_LINE_COLOR }); } catch(_) {}
      try { curPage.drawLine({ start:{x:x+w,y},   end:{x:x+w,y:y+h},  thickness:BOX_LINE_W, color:BOX_LINE_COLOR }); } catch(_) {}
    };

    // 白塗り矩形（テキスト背景消し用）
    const drawWhiteRect = (x: number, y: number, w: number, h: number) => {
      if (!curPage) return;
      try { curPage.drawRectangle({ x, y, width:w, height:h, color:rgb(1,1,1), borderWidth:0 }); } catch(_) {}
    };

    // ページ残高チェック
    const ensureSpace = async (needPt: number, tplDoc: any = null) => {
      if (!curPage) return;
      if (curY - needPt < PAGE_BOTTOM_MARGIN) {
        await addNewPage(tplDoc);
      }
    };

    // cfg文字列パース: "x=30,w=535,fs=7,label_w=28,min_h=20"
    const parseCfgStr = (s: string): Record<string,number> => {
      const m: Record<string,number> = {};
      (s||'').split(',').forEach(kv => {
        const [k,v] = kv.split('=');
        if (k && v) m[k.trim()] = parseFloat(v.trim());
      });
      return m;
    };

    // ─────────────────────────────────────────────────────
    // ① repeat_header.pdf に基本情報（備考・クランプ除く）を差し込み
    // ─────────────────────────────────────────────────────
    const headerTpl = await loadTpl('repeat_header.pdf');
    await addNewPage(headerTpl);

    // 用途「参考資料」: タイトル横に『参考資料』を印字し、作業記録ページ(template_repeat_p2)は出さない
    const isReferenceSheet = (options as any).purpose === 'reference' || (options as any).is_reference === true;
    const REF_BOX_LEFT = 220, REF_BOX_RIGHT = 540;   // repeat_header.pdf の部品ID〜MCID欄の範囲
    let refBoxStart = REF_BOX_LEFT, refBoxScale = 1;
    if (isReferenceSheet) {
      try {
        const refText = T('purposeReference');
        const refSize = 12;
        const refW = finalFont.widthOfTextAtSize(refText, refSize);
        // [No.63] 従来はタイトル右の固定位置(x=126)に描いており、同じ位置に印字するバージョン番号と重なっていた。
        //   ヘッダーのバージョン番号の項目(data_source='version')の右端を測り、その右に描く。
        const verF = fieldsByTpl('repeat_header').find((f:any) => f.data_source === 'version' && !String(f.field_key).startsWith('__'));
        const verTxt = verF ? resolveVal('version') : '';
        const verEnd = verF && verTxt ? Number(verF.x) + finalFont.widthOfTextAtSize(verTxt, Number(verF.font_size) || 7) : 0;
        const refX = Math.max(126, verEnd + 12);
        const refY = curPageH - 51;
        // [No.73] 『参考資料』が部品ID欄にかかる場合は、部品ID以降(テンプレートの枠と値)を右へ移す。
        //   右端(x=565)を越える分は欄の幅を縮める
        const needStart = refX + refW + 5 + 6;
        if (headerTpl && needStart > REF_BOX_LEFT) {
          refBoxScale = Math.min(1, (565 - needStart) / (REF_BOX_RIGHT - REF_BOX_LEFT));
          refBoxStart = needStart;
          const bottom = curPageH - 57.5, top = curPageH - 34;
          const band = await finalDoc.embedPage(headerTpl.getPage(0), { left: REF_BOX_LEFT - 2, bottom, right: REF_BOX_RIGHT + 2, top });
          curPage.drawRectangle({ x: REF_BOX_LEFT - 2, y: bottom, width: 568 - (REF_BOX_LEFT - 2), height: top - bottom, color: rgb(1,1,1), borderWidth: 0 });
          curPage.drawPage(band, { x: refBoxStart - 2 * refBoxScale, y: bottom, xScale: refBoxScale, yScale: 1 });
          applyTemplateLabels(curPage, 'repeat_header', lang, finalFont, { xMin: REF_BOX_LEFT - 2, xMax: REF_BOX_RIGHT + 2, topMin: curPageH - top - 1, bottomMax: curPageH - bottom + 1, ox: refBoxStart - 2 * refBoxScale, sx: refBoxScale });
        }
        curPage.drawRectangle({ x: refX - 5, y: refY - 5, width: refW + 10, height: refSize + 9,
                                borderColor: rgb(0,0,0), borderWidth: 1.2 });
        curPage.drawText(refText, { x: refX, y: refY, size: refSize, font: finalFont, color: rgb(0,0,0) });
      } catch(_) {}
    }

    const SKIP_KEYS_HEADER = new Set([
      '__note_start_y__', '__clamp_start_y__',
      '__note_cfg__', '__clamp_cfg__', '__header_end_y__', '__page_no__',
      'note', 'clamp_note',
    ]);

    if (headerTpl) {
      // 基本フィールドを差し込み（備考・クランプ・特殊キーは除外）
      for (const f of fieldsByTpl('repeat_header')) {
        if (SKIP_KEYS_HEADER.has(f.field_key)) continue;
        if (f.field_key.startsWith('__')) continue;
        const text = resolveVal(f.data_source);
        if (!text) continue;
        // 値が長くてもページ右端を越えないよう縮小して全文を印字する
        const hfs = Number(f.font_size) || 7;
        // [No.73] 部品ID〜MCID欄を右へ移した場合は値も同じだけ移す
        const inRefBand = refBoxStart !== REF_BOX_LEFT && Number(f.x) >= REF_BOX_LEFT && curPageH - Number(f.y) < 60;
        const hx = inRefBand ? refBoxStart + (Number(f.x) - REF_BOX_LEFT) * refBoxScale : Number(f.x);
        drawTxt(text, hx, Number(f.y), kit.fitFs(text, hfs, 565 - hx, 4));
      }

      // ヘッダ固定部の下端Y: DBの __header_end_y__ の y列（pdf-lib座標=下から）をそのまま curY に使用
      // PDFエディタでフィールドをドラッグするだけで反映される
      const headerEndCfg = fieldsByTpl('repeat_header').find((f:any) => f.field_key === '__header_end_y__');
      // [根本修正] repeat_header.pdf の固定部(NT-欄)の下端は上から217.4pt。備考は必ずその直下から始め、
      //   NT-欄との間に大きな空白を作らない(設定値が固定部と重なる/大きく離れる場合は下端の直下に補正)。
      const HEADER_FIXED_BOTTOM = curPageH - 217.4;
      const cfgY = headerEndCfg ? Number(headerEndCfg.y) : NaN;
      curY = (Number.isFinite(cfgY) && cfgY <= HEADER_FIXED_BOTTOM - 4 && cfgY >= HEADER_FIXED_BOTTOM - 24)
        ? cfgY : (HEADER_FIXED_BOTTOM - 8);
    } else {
      curY = curPageH - 310;
    }

    // ─────────────────────────────────────────────────────────────
    // ①-B 備考ブロック（動的高さ・外枠・ラベル付き）
    // ─────────────────────────────────────────────────────────────
    // NOTE_X: x列から取得, NOTE_FS: font_size列から取得
    // note列: 'w=490,label_w=59,min_h=22' 形式
    const noteCfgF   = fieldsByTpl('repeat_header').find((f:any) => f.field_key === '__note_cfg__');
    const noteCfgOpt = parseCfgStr(noteCfgF?.note || 'w=490,label_w=59,min_h=22');

    const NOTE_X     = noteCfgF ? Number(noteCfgF.x)         : 30;
    const NOTE_W     = noteCfgOpt.w       ?? 535;
    const NOTE_FS    = noteCfgF ? Number(noteCfgF.font_size)  : 7;
    const NOTE_LBL_W = noteCfgOpt.label_w ?? 59;
    const NOTE_MIN_H = noteCfgOpt.min_h   ?? 22;
    // [No.106] 行間を狭くして1ページに入る行数を増やす(文字の大きさは変えない)
    const NOTE_LH    = NOTE_FS * 1.3;
    const NOTE_PAD_V = 4;
    const NOTE_PAD_H = 3;

    const noteText  = d.note      ?? '';
    const clampText = d.clampNote ?? '';

    // テキストを指定幅で折り返して行配列を返す（全角文字幅対応）
    const wrapLines = (text: string, maxW: number, fs: number): string[] => {
      if (!text) return [];
      return kit.wrap(text, maxW, fs);   // 実フォント幅で折返し
    };

    // 備考ブロック描画関数
    // [根本修正] 従来は全行を1枠として一括描画し、ページに入らなければ枠ごと次ページへ送り(前ページ下部が大きく空白)、
    //   1ページを超える分はページ外に描かれて消失していた。入る行数だけ描いて枠を閉じ、残りは次ページに「(続き)」で描く。
    const drawNoteBlock = async (
      label: string, text: string,
      x: number, w: number, fs: number,
      lblW: number, minH: number, lh: number,
      padV: number, padH: number,
    ) => {
      const bodyFs    = Math.max(5, fs - 1);   // 本文フォントサイズ = fs-1
      const lblFs     = Math.max(4, fs - 2);   // ラベルフォントサイズ = fs-2
      const textAreaW = w - lblW - padH * 2;
      const lines     = wrapLines(text, textAreaW, bodyFs);
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();   // 末尾の空行は詰める

      const drawFrame = (lbl: string, chunk: string[], blockH: number) => {
        const blockY = curY - blockH;
        drawRect(x, blockY, w, blockH);
        try {
          curPage.drawRectangle({ x, y: blockY, width: lblW, height: blockH, color: LABEL_BG_COLOR, borderWidth: 0, opacity: 0.5 });
        } catch(_) {}
        try {
          curPage.drawLine({ start: { x: x + lblW, y: blockY }, end: { x: x + lblW, y: blockY + blockH }, thickness: BOX_LINE_W, color: BOX_LINE_COLOR });
        } catch(_) {}
        const lblTextW = kit.width(kit.safe(lbl), lblFs);
        const lblX = x + Math.max(2, (lblW - lblTextW) / 2);
        const lblY = blockY + blockH / 2 - lblFs * 0.36;
        drawTxt(lbl, lblX, lblY, kit.fitFs(lbl, lblFs, lblW - 4, 3.5), rgb(0.15, 0.15, 0.15));
        const txtX0 = x + lblW + padH;
        chunk.forEach((line, i) => {
          const lineY = blockY + blockH - padV - (i + 1) * lh + lh * 0.28;
          drawTxt(line, txtX0, lineY, bodyFs);
        });
      };

      if (lines.length === 0) {
        await ensureSpace(minH + 2);
        drawFrame(label, [], minH);
        curY -= (minH + BLOCK_MARGIN);
        return;
      }
      let idx = 0, part = 0, guard = 0;
      while (idx < lines.length && guard++ < 1000) {
        const rest = lines.length - idx;
        const avail = curY - PAGE_BOTTOM_MARGIN - 2;
        let n = Math.floor((avail - padV * 2) / lh);
        // 1行しか入らない位置で分割すると読みにくいため、2行未満(残り1行なら1行未満)しか入らなければ改ページ
        if (n < Math.min(rest, 2)) { await addNewPage(null); continue; }
        n = Math.min(n, rest);
        const blockH = Math.max((part === 0 && n === rest) ? minH : 0, n * lh + padV * 2);
        drawFrame(part === 0 ? label : `${label}${T('cont')}`, lines.slice(idx, idx + n), blockH);
        curY -= blockH;
        idx += n; part++;
        if (idx < lines.length) await addNewPage(null);
      }
      curY -= BLOCK_MARGIN;
    };

    // 備考
    await drawNoteBlock(
      T('note'), noteText,
      NOTE_X, NOTE_W, NOTE_FS, NOTE_LBL_W, NOTE_MIN_H, NOTE_LH,
      NOTE_PAD_V, NOTE_PAD_H,
    );

    // ─────────────────────────────────────────────────────────────
    // ①-C クランプブロック（備考と同構造）
    // ─────────────────────────────────────────────────────────────
    const clampCfgF   = fieldsByTpl('repeat_header').find((f:any) => f.field_key === '__clamp_cfg__');
    const clampCfgOpt = parseCfgStr(clampCfgF?.note || 'w=490,label_w=59,min_h=22');
    const CLAMP_X     = clampCfgF ? Number(clampCfgF.x)        : NOTE_X;
    const CLAMP_W     = clampCfgOpt.w       ?? NOTE_W;
    const CLAMP_FS    = clampCfgF ? Number(clampCfgF.font_size) : NOTE_FS;
    const CLAMP_LBL_W = clampCfgOpt.label_w ?? NOTE_LBL_W;
    const CLAMP_MIN_H = clampCfgOpt.min_h   ?? NOTE_MIN_H;

    await drawNoteBlock(
      T('clamp'), clampText,
      CLAMP_X, CLAMP_W, CLAMP_FS,
      CLAMP_LBL_W, CLAMP_MIN_H, NOTE_LH,
      NOTE_PAD_V, NOTE_PAD_H,
    );

    curY -= BLOCK_MARGIN; // ブロック後の追加余白

    // ══════════════════════════════════════════════════════════
    // ② ツーリング明細（同ページ連続描画）
    // ══════════════════════════════════════════════════════════
    const tooling: any[] = (options.include_tooling !== false) ? (d.tooling ?? []) : [];
    if (tooling.length > 0) {
      const toolingTplDoc = await loadTpl('repeat_tooling.pdf');
      const tFields   = fieldsByTpl('repeat_tooling');
      const rowCfg    = tFields.find((f:any) => f.field_key === '__row_cfg__');
      const colFields = tFields.filter((f:any) => f.field_key.startsWith('col_'));

      // [No.106] 行間を狭くして1ページの行数を増やす(文字の大きさは変えない)。行の高さは最大12pt、行間の余白なし
      const ROW_H       = Math.min(rowCfg ? parseFloat(rowCfg.font_size) : 12.0, 12.0);
      const ROW_MARGIN  = 0;
      const COL_HDR_H   = ROW_H + 2;
      const EFFECTIVE_ROW_H = ROW_H + ROW_MARGIN;

      const getColX = (key: string, def: number) => {
        const f = colFields.find((c:any) => c.field_key === key);
        return f ? Number(f.x) : def;
      };

      // フォントサイズとカラム幅をDBから取得するヘルパー
      const getColFS = (key: string, def: number) => {
        const f = colFields.find((c:any) => c.field_key === key);
        return f ? Number(f.font_size) : def;
      };
      const getColW = (key: string, def: number) => {
        const f = colFields.find((c:any) => c.field_key === key);
        return f && f.note ? parseFloat(f.note) : def;
      };

      type TCol = { dataKey: string; x: number; label: string; fs: number; w: number };
      const T_COLS: TCol[] = [
        // [BUGFIX 2026-09] No列(col_n)がO1001等の長い値ですぐ折返し、その行全体が
        // 行高化する不具合。col_n幅を倍(20→40)にし、その分T/H/Dを縮小して吸収。
        { dataKey:'toolNo',    x: getColX('col_n',37),         label:'N',       fs: getColFS('col_n',8),         w: getColW('col_n',40)   },
        { dataKey:'toolName',  x: getColX('col_tool_name',68), label:T('tool'),    fs: getColFS('col_tool_name',8), w: getColW('col_tool_name',105) },
        { dataKey:'tNumber',   x: getColX('col_t_no',169.7),   label:'T',       fs: getColFS('col_t_no',8),      w: getColW('col_t_no',20)  },
        { dataKey:'hValue',    x: getColX('col_h_val',223.3),  label:'H',       fs: getColFS('col_h_val',8),     w: getColW('col_h_val',20) },
        { dataKey:'dRegister', x: getColX('col_d_reg',278.4),  label:'D',       fs: getColFS('col_d_reg',8),     w: getColW('col_d_reg',26) },
        { dataKey:'dValue',    x: getColX('col_d_val',320.3),  label:T('dValue'),     fs: getColFS('col_d_val',8),     w: getColW('col_d_val',30) },
        { dataKey:'subPgNo',   x: getColX('col_sub_pg',369.7), label:'SUB',     fs: getColFS('col_sub_pg',8),    w: getColW('col_sub_pg',55) },
        { dataKey:'note',      x: getColX('col_note',423.9),   label:T('comment'), fs: getColFS('col_note',8),     w: getColW('col_note',236) },
      ];
      const LINE_X_START = T_COLS[0].x;
      // LINE_X_END: 最後のカラムX + そのカラムの幅(note列から取得)
      const lastCol = T_COLS[T_COLS.length - 1];
      // 罫線右端: A4幅(595.28)-右マージン(30)=565 を上限とする
      const LINE_X_END = Math.min(lastCol.x + lastCol.w, 565);

      const getTV = (t: any, key: string) => {
        // ①⑩ toolNo: t.toolNoが正しいフィールド(N30,N60等)
        if (key==='toolNo')    return t.toolNo ?? '';
        if (key==='toolName')  return t.toolName ?? '';
        if (key==='tNumber')   return String(t.tNo ?? t.tNumber ?? '');
        if (key==='hValue')    return t.lengthOffsetNo ?? '';
        if (key==='dRegister') return t.diaOffsetNo ?? '';
        // ①⑩ D値: dValueContent が正しいフィールド名
        if (key==='dValue')    return t.dValueContent ?? '';
        if (key==='subPgNo')   return t.subPgNo ?? '';
        if (key==='note')      return t.note ?? '';
        return '';
      };

      // カラムヘッダ描画関数
      const drawColHeader = async () => {
        // [No.72] 改ページ時にテンプレート(見出し入り)を使うと、下の drawTxt の見出しと二重に印字される。白紙ページに見出しを1回だけ描く
        await ensureSpace(COL_HDR_H + EFFECTIVE_ROW_H * 2);
        T_COLS.forEach(col => {
          const hdrY = curY - COL_HDR_H + (COL_HDR_H - col.fs * 0.72) / 2;
          drawTxt(col.label, col.x + 2, hdrY, col.fs);
        });
        drawHLine(LINE_X_START, LINE_X_END, curY - COL_HDR_H);
        curY -= COL_HDR_H;
      };

      await drawColHeader();

      // カラム幅: DBのnote設定値を優先。最終列はLINE_X_END基準で実際のページ幅に合わせる
      const colWidths: number[] = T_COLS.map((col, i) => {
        if (col.w > 0) {
          // 最終列かつ右端を超える場合はLINE_X_END - col.x に制限
          if (i === T_COLS.length - 1) return Math.min(col.w, LINE_X_END - col.x - 2);
          // [No.106] T・H 欄は設定幅(20pt)が狭く「T121」が「T12／1」と2行に折り返していた。
          //   次の欄の手前までは使えるので、設定幅より広ければその幅で折り返す
          return Math.max(col.w, T_COLS[i + 1].x - col.x - 4);
        }
        // w未設定: 次カラムXとの差 or 最終列はLINE_X_END基準
        return i < T_COLS.length - 1 ? T_COLS[i+1].x - col.x - 2 : LINE_X_END - col.x - 2;
      });

      // テキスト折り返し（全角考慮）
      const wrapTxt = (text: string, maxW: number, fs: number): string[] => {
        if (!text) return [];
        const r = kit.wrap(text, maxW, fs);   // 実フォント幅で折返し
        return r.length ? r : [''];
      };

      // [根本修正] 改ページを起こした行を `continue` で読み飛ばしていたため、改ページ箇所のツーリングが
      //   毎回1行消失していた。改ページ後に見出しを描いてから同じ行を描画する。
      //   1ページに収まらない長い行は行の途中で分割し、次ページへ続けて描く。
      const LINE_STEP = Math.max(...T_COLS.map(c => c.fs)) * 1.3;
      const fullPageRoom = () => (curPageH - SHEET_BODY_TOP) - PAGE_BOTTOM_MARGIN - COL_HDR_H - ROW_MARGIN;
      const breakToolingPage = async () => { await addNewPage(null); await drawColHeader(); };
      for (const t of tooling) {
        const colLines = T_COLS.map((col, i) => wrapTxt(getTV(t, col.dataKey), colWidths[i], col.fs));
        const maxLines = Math.max(1, ...colLines.map(l => l.length));
        let li0 = 0, guard = 0;
        while (li0 < maxLines && guard++ < 1000) {
          const rest  = maxLines - li0;
          const restH = Math.max(ROW_H, rest * LINE_STEP);
          const avail = curY - PAGE_BOTTOM_MARGIN - ROW_MARGIN;
          let n: number;
          if (restH <= avail) {
            n = rest;
          } else if (li0 === 0 && restH <= fullPageRoom()) {
            await breakToolingPage();          // 行ごと次ページへ(行は分割しない)
            continue;
          } else {
            n = Math.floor(avail / LINE_STEP);  // 1ページに収まらない長い行のみ分割
            if (n < 1) { await breakToolingPage(); continue; }
          }
          const rowH = n === rest ? restH : n * LINE_STEP;
          T_COLS.forEach((col, ci) => {
            colLines[ci].slice(li0, li0 + n).forEach((line, k) => {
              if (line) drawTxt(line, col.x + 2, curY - col.fs * 1.1 - k * LINE_STEP, col.fs);
            });
          });
          drawHLine(LINE_X_START, LINE_X_END, curY - rowH);
          curY -= (rowH + ROW_MARGIN);
          li0 += n;
          if (li0 < maxLines) await breakToolingPage();
        }
      }
      curY -= BLOCK_MARGIN;
    }


    // ③ WO枠（ワークオフセット）
    // ══════════════════════════════════════════════════════════
    // 方式: curY基準で相対描画（同ページ継続 + スペース不足時のみページ追加）
    // テンプレートの枠・罫線はコードで再現
    // 4レコード横並び。各列はcol_w幅
    // ──────────────────────────────────────────────────────────
    // テンプレートのDB座標（参考値）:
    //   G行: x=103, y=744  X行: x=104, y=731
    //   Y行: x=102.7, y=716  Z行: x=103.3, y=702
    //   A/C行: x=102, y=688.7  R/B行: x=102, y=674
    //   列幅(3列): x=201.3
    //   → 1列値のX=103, ラベル幅≒28, 行高≒(744-674)/5=14, 全体高≒(744-674+14)=84
    // ══════════════════════════════════════════════════════════
    // [No.47] G・X・Y・Z・A/C・R/B がすべて空のワークオフセットは印字しない(空の枠が出ていた)
    const woFilled = (v: any) => v != null && String(v).trim() !== '';
    const workOffsets: any[] = (options.include_work_offsets !== false)
      ? (d.workOffsets ?? []).filter((w: any) => ['gCode','xOffset','yOffset','zOffset','aOffset','rOffset'].some(k => woFilled(w?.[k])))
      : [];
    if (workOffsets.length > 0) {
      const woTplDoc  = await loadTpl('repeat_wo.pdf');
      const woFields  = fieldsByTpl('repeat_wo');

      // 値行フィールド（G行/X行/Y行/Z行/A/C行/R/B行）sort_order順
      const WO_ROW_FIELDS = woFields
        .filter((f:any) => {
          const k = f.field_key;
          if (k.startsWith('__')) return false;
          if (f.label === '\u5217\u5e45(3\u5217)' || k === '\u5217\u5e45(3\u5217)') return false;
          if (f.label === 'WO\u8a2d\u5b9a'  || k === 'WO\u8a2d\u5b9a') return false;
          return true;
        })
        .sort((a:any,b:any) => a.sort_order - b.sort_order);

      const woFs   = WO_ROW_FIELDS.length > 0 ? Number(WO_ROW_FIELDS[0].font_size) : 12;
      const N_ROWS = WO_ROW_FIELDS.length || 6; // G/X/Y/Z/A/C/R/B の行数

      // レイアウト定数（テンプレートDB座標から導出）
      const WO_ROW_H  = 14.0;   // 1行高さ(pt)
      const WO_LBL_W  = 28.0;   // ラベル列幅(pt)
      // 列幅フィールドのx値 = 1列分の幅（3列設計）
      const colWF = woFields.find((f:any) => f.label === '\u5217\u5e45(3\u5217)' || f.label === '__col_w__');
      // ② WO枠レイアウト: 左端30・右端565・4枠・GAP8で均等配置
      const WO_X0    = 30;     // ページ左端マージン固定
      const WO_X_END = 565;    // ページ右端
      const COLS     = 4;      // 横並び枠数
      const WO_GAP   = 8;      // 枠間ギャップ(pt)
      const COL_W    = Math.floor((WO_X_END - WO_X0 - WO_GAP * (COLS - 1)) / COLS); // (535-24)/4=127
      const BLK_H    = N_ROWS * WO_ROW_H + 2; // ブロック高さ（余白2pt含む）

      // 各行の値キー（sort_order順）
      const WO_DATA_KEYS = ['gCode','xOffset','yOffset','zOffset','aOffset','rOffset'];

      // 縦罫線ヘルパー
      const drawVLine = (x: number, yBot: number, yTop: number) => {
        if (!curPage) return;
        try { curPage.drawLine({ start:{x,y:yBot}, end:{x,y:yTop}, thickness:BOX_LINE_W, color:BOX_LINE_COLOR }); } catch(_) {}
      };

      // WOブロック描画関数（curY位置に1ブロック描画）
      const drawWoBlock = (chunk: any[]) => {
        const topY = curY;
        const botY = topY - BLK_H;

        // 各列の枠・罫線・値を描画
        for (let ci = 0; ci < COLS; ci++) {
          const gx    = WO_X0 + ci * (COL_W + WO_GAP);
          const valX  = gx + WO_LBL_W;
          const valW  = COL_W - WO_LBL_W;

          // 列外枠
          drawRect(gx, botY, COL_W, BLK_H);
          // ラベル-値間縦罫線
          drawVLine(valX, botY, topY);

          if (ci >= chunk.length) continue; // データなし列はスキップ
          const wo = chunk[ci];

          // 各行
          for (let ri = 0; ri < N_ROWS; ri++) {
            const rowTopY = topY - ri * WO_ROW_H;
            const rowBotY = rowTopY - WO_ROW_H;
            const txtY    = rowBotY + (WO_ROW_H - woFs * 0.72) / 2;

            // 行下罫線（ラベル列・値列にまたがる）
            if (ri > 0) drawHLine(gx, gx + COL_W, rowTopY);

            // ラベルテキスト（DBのフィールドラベルを使用）
            if (ri < WO_ROW_FIELDS.length) {
              const lbl = WO_ROW_FIELDS[ri].label.replace('\u884c',''); // "G行"→"G"
              drawTxt(lbl, gx + 2, txtY, woFs);
            }

            // 値テキスト
            if (ri < WO_DATA_KEYS.length) {
              const raw = wo[WO_DATA_KEYS[ri]];
              if (raw != null && raw !== '') {
                const rs  = String(raw).trim();
                // 純粋な数値のみ小数3桁(0→0.000)。「54.1P14」「55(MC10)」等の文字を含む値は加工せずそのまま印字
                // (従来はparseFloatで数値部分だけを残し「54.100」「55.000」と印字して情報が欠落していた)
                const val = typeof raw === 'number' ? raw.toFixed(3) : (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(rs) ? parseFloat(rs).toFixed(3) : rs);
                const vfs = kit.fitFs(val, woFs, valW - 4, 4);
                // [No.47] G 以外(X・Y・Z・A/C・R/B)の数値は枠の右端に揃える
                const vx = ri === 0 ? valX + 2 : valX + valW - 3 - finalFont.widthOfTextAtSize(val, vfs);
                drawTxt(val, vx, txtY, vfs);
              }
            }
          }
        }

        curY -= (BLK_H + 4);
      };

      // 4レコードずつチャンクに分割
      const chunks: any[][] = [];
      for (let i = 0; i < workOffsets.length; i += COLS) {
        chunks.push(workOffsets.slice(i, i + COLS));
      }

      for (const chunk of chunks) {
        await ensureSpace(BLK_H + 4, null); // null=白紙ページ（テンプレ使うと枠が二重になる）
        drawWoBlock(chunk);
      }

      curY -= BLOCK_MARGIN;
    }

    // ④ インデックスプログラム（同ページ継続）
    // ══════════════════════════════════════════════════════════
    const indexPrograms: any[] = (options.include_index_programs !== false) ? (d.indexPrograms ?? []) : [];
    if (indexPrograms.length > 0) {
      const ipTplDoc = await loadTpl('repeat_ip.pdf');
      const ipFields = fieldsByTpl('repeat_ip');
      const ipRowCfg = ipFields.find((f:any) => f.field_key === '__row_cfg__');
      const ipCols   = ipFields.filter((f:any) => f.field_key.startsWith('col_'));
      const IP_ROW_H = ipRowCfg ? parseFloat(ipRowCfg.font_size) : 14.0;
      const getIPCX  = (key:string, def:number) => { const f=ipCols.find((c:any)=>c.field_key===key); return f?Number(f.x):def; };

      const getIPCFS = (key:string, def:number) => { const f=ipCols.find((c:any)=>c.field_key===key); return f?Number(f.font_size):def; };
      const getIPCW  = (key:string, def:number) => { const f=ipCols.find((c:any)=>c.field_key===key); return f&&f.note?parseFloat(f.note):def; };

      // IP列: STEP/N=axis0, 第1軸=axis1, 第2軸=axis2
      // sortOrder列(No)は削除 - テンプレートのSTEP/Nにaxis0の値を使う
      // [BUGFIX 2026-09] 「備考」列(note)は入力元フィールドが存在せず常に空欄だったため削除。
      //   空いたスペースはcol_axis2の幅拡張(150→240)で吸収する。
      type IPCol = { dataKey: string; x: number; label: string; fs: number; w: number };
      const IP_COLS: IPCol[] = [
        { dataKey:'axis0', x: getIPCX('col_no',30),     label:'STEP/N', fs: getIPCFS('col_no',8),    w: getIPCW('col_no',80)    },
        { dataKey:'axis1', x: getIPCX('col_axis1',130), label:T('axis1'),  fs: getIPCFS('col_axis1',8), w: getIPCW('col_axis1',190)},
        { dataKey:'axis2', x: getIPCX('col_axis2',320), label:T('axis2'),  fs: getIPCFS('col_axis2',8), w: getIPCW('col_axis2',240)},
      ];
      const IP_LINE_X1 = IP_COLS[0].x;
      const ipLastCol  = IP_COLS[IP_COLS.length - 1];
      const IP_LINE_X2 = Math.min(ipLastCol.x + ipLastCol.w, 565);
      const IP_HDR_H   = IP_ROW_H;

      // テンプレートPDFの実測ヘッダ罫線Y座標(pdfplumber計測: 788.3)
      // ヘッダ罫線のすぐ下からデータ開始
      const ipHdrEndY = 788.3;

      // カラムヘッダ描画関数（改ページ後の白紙ページ用）
      const drawIPHdr = async (useTpl: boolean) => {
        await addNewPage(useTpl ? ipTplDoc : null);
        if (useTpl) {
          // 初回: テンプレートPDFのヘッダ下端Y(ipHdrEndY)をデータ開始位置に直接使用
          // ipHdrEndYはDBのcol_noフィールドのy座標=テンプレートPDF内ヘッダ罫線下端
          curY = ipHdrEndY;
        } else {
          // 改ページ後(白紙): コードでヘッダを描画
          const hdrY = curY - IP_HDR_H + (IP_HDR_H - IP_COLS[0].fs * 0.72) / 2;
          IP_COLS.forEach(col => drawTxt(col.label, col.x + 2, hdrY, col.fs));
          drawHLine(IP_LINE_X1, IP_LINE_X2, curY - IP_HDR_H, 0.6, rgb(0,0,0));
          curY -= IP_ROW_H;
        }
      };

      // 初回: 余裕があれば同ページ継続（コードでヘッダ描画）、不足時のみ新ページ(テンプレ)
      const ipNeeds = IP_HDR_H + IP_ROW_H; // ヘッダ+最低1行分
      if (curPage && curY - ipNeeds >= PAGE_BOTTOM_MARGIN) {
        // 同ページ継続: コードでヘッダ描画
        curY -= BLOCK_MARGIN; // WOからの余白
        const hdrY0 = curY - IP_HDR_H + (IP_HDR_H - IP_COLS[0].fs * 0.72) / 2;
        IP_COLS.forEach(col => drawTxt(col.label, col.x + 2, hdrY0, col.fs));
        drawHLine(IP_LINE_X1, IP_LINE_X2, curY - IP_HDR_H, 0.6, rgb(0,0,0));
        curY -= IP_ROW_H;
      } else {
        await drawIPHdr(true);
      }

      for (let i=0; i<indexPrograms.length; i++) {
        // スペース不足時: 新ページ(白紙)+ヘッダ再描画
        if (curY - IP_ROW_H < PAGE_BOTTOM_MARGIN) {
          await drawIPHdr(false);
        }
        const ip = indexPrograms[i];
        IP_COLS.forEach(col => {
          const val = String((ip as any)[col.dataKey] ?? '');
          if (!val) return;
          const txtY = curY - IP_ROW_H + (IP_ROW_H - col.fs * 0.72) / 2;
          drawTxt(val, col.x + 2, txtY, kit.fitFs(val, col.fs, Math.min(col.w, IP_LINE_X2 - col.x) - 4, 4));
        });
        drawHLine(IP_LINE_X1, IP_LINE_X2, curY - IP_ROW_H);
        curY -= IP_ROW_H;
      }
      curY -= BLOCK_MARGIN;
    }

    // ══════════════════════════════════════════
    // ④-B [No.106] 本文の最後に Ver.／日付(承認日)／承認(承認者)／作成(作成者(シート)) の欄
    //   旧システムのリピート段取シートは本文の末尾にこの欄があった(新では無かった)。
    //   日付・承認・作成の対応は No.21 と同じ(日付=承認日、承認=承認者、作成=作成者(シート))
    // ══════════════════════════════════════════
    {
      const SIG_H = 18, SX0 = 30, SX1 = 565, SFS = 8;
      await ensureSpace(SIG_H + 6, null);
      curY -= 4;
      const sy = curY - SIG_H;
      drawRect(SX0, sy, SX1 - SX0, SIG_H);
      const cells: [string, string, number][] = [
        ['Ver.',            fmtVer(d.version ?? ''),      0.18],
        [T('sigDate'),      fmtDate(d.approvedAt),        0.24],
        [T('sigApprove'),   d.approver?.name ?? '',       0.29],
        [T('sigCreate'),    d.sheetCreatorName ?? '',     0.29],
      ];
      let sx = SX0;
      cells.forEach(([lbl, val, ratio], i) => {
        const w = (SX1 - SX0) * ratio;
        if (i > 0) { try { curPage.drawLine({ start: { x: sx, y: sy }, end: { x: sx, y: sy + SIG_H }, thickness: BOX_LINE_W, color: BOX_LINE_COLOR }); } catch(_) {} }
        const ty = sy + (SIG_H - SFS * 0.72) / 2;
        drawTxt(lbl, sx + 4, ty, SFS);
        const lw = kit.width(kit.safe(lbl), SFS);
        if (val) drawTxt(val, sx + 4 + lw + 8, ty, kit.fitFs(val, SFS + 1, w - lw - 16, 5));
        sx += w;
      });
      curY = sy - BLOCK_MARGIN;
    }

    // ══════════════════════════════════════════
    // ⑤ template_repeat_p2.pdf を最終ページに結合
    // ══════════════════════════════════════════
    const p2Path = `${ASSETS}/template_repeat_p2.pdf`;
    if (!isReferenceSheet && fs.existsSync(p2Path)) {
      const p2Doc  = await PDFLib.load(fs.readFileSync(p2Path));
      // p2Docにembedしない → copyPages後に finalFont で描画
      const [p2pg] = await finalDoc.copyPages(p2Doc, [0]);
      finalDoc.addPage(p2pg);
      applyTemplateLabels(p2pg, 'template_repeat_p2', lang, finalFont);
      totalPages++;
      const p2FinalPage = finalDoc.getPage(finalDoc.getPageCount() - 1);
      // [No.52] 発行前の確認で選んだ「今回使用機械」と入力した「今回のワーク数」(__option_*)は、項目定義の field_key が
      //   「__」で始まっていても印字する。項目定義が無い環境でも、テンプレート(template_repeat_p2.pdf)の
      //   「【今回使用機械】」「今回のワーク数」の欄に必ず印字する(座標はテンプレートの文字位置から求めた値)。
      const p2Fields = fieldsByTpl('repeat_p2');
      const isOptSrc = (ds: any) => String(ds ?? '').startsWith('__option_');
      for (const f of p2Fields.filter((f:any) => !f.field_key.startsWith('__') || isOptSrc(f.data_source))) {
        const text = resolveVal(f.data_source);
        if (!text) continue;
        try { p2FinalPage.drawText(text, { x: Number(f.x), y: Number(f.y), size: Number(f.font_size)||7, font: finalFont, color: rgb(0,0,0) }); } catch(_) {}
      }
      const P2_OPTION_DEFAULTS: { src: string; x: number; y: number; size: number }[] = [
        { src: '__option_machine__',  x: 130, y: 612, size: 10 },   // 【今回使用機械】(ラベル右端 x≈125、上から 220〜232pt)
        { src: '__option_quantity__', x: 506, y: 161, size: 10 },   // 今回のワーク数 (ラベル右端 x≈499、上から 673〜683pt)
      ];
      for (const def of P2_OPTION_DEFAULTS) {
        if (p2Fields.some((f:any) => f.data_source === def.src)) continue;
        const text = resolveVal(def.src);
        if (!text) continue;
        try { p2FinalPage.drawText(text, { x: def.x, y: def.y, size: def.size, font: finalFont, color: rgb(0,0,0) }); } catch(_) {}
      }
    }

    // [No.80] 本文を余白(左右1cm・上下2cm)いっぱいに配置。ページ番号・発行日時は下余白に描くので、この後に描く
    {
      const fitSheetPage = (pg: any, left: number, right: number, top: number) => {
        const { width, height } = pg.getSize();
        const s = (width - SHEET_MARGIN_LR * 2) / (right - left);
        pg.scaleContent(s, s);
        pg.translateContent(SHEET_MARGIN_LR - left * s, (height - SHEET_MARGIN_TOP) - (height - top) * s);
      };
      const sheetPages = finalDoc.getPages();
      sheetPages.forEach((pg: any, i: number) => {
        // 作業記録ページ(template_repeat_p2)は枠の範囲が x=42〜555、上端=上から32pt
        if (!isReferenceSheet && fs.existsSync(p2Path) && i === sheetPages.length - 1) fitSheetPage(pg, 42, 555, 32);
        else fitSheetPage(pg, 30, 565, SHEET_BODY_TOP);
      });
    }

    // ── ページ番号 + 発行日時 書き込み ──
    const pnF = fieldsByTpl('repeat_header').find((f:any) => f.field_key === '__page_no__');
    const issuedAt = new Date().toLocaleString(lang === 'vi' ? 'vi-VN' : 'ja-JP', { timeZone:'Asia/Tokyo',
      year:'numeric', month:'2-digit', day:'2-digit',
      hour:'2-digit', minute:'2-digit', second:'2-digit' });
    if (totalPages > 0) {
      // [No.106] 下端から 15pt(約5mm)の位置はプリンタの印刷できない範囲にかかり、発行日時・ページ番号が欠けていた。
      //   下余白(2cm)の中の下から約1cmに描き、ページ番号の文字も大きくする
      const pnX = pnF ? Number(pnF.x) : 500;
      const pnY = Math.max(pnF ? Number(pnF.y) : 30, 30);
      const pnSz = Math.max(pnF ? (Number(pnF.font_size) || 9) : 9, 9);
      const dtSz = 9;
      // 発行日時はページ番号の左隣（x=30, y=pnY）
      const dtX = 30;
      finalDoc.getPages().forEach((pg, pi) => {
        try {
          // ページ番号
          pg.drawRectangle({ x: pnX-2, y: pnY-2, width: 65, height: pnSz*1.8+4, color: rgb(1,1,1), borderWidth: 0 });
          pg.drawText(`${pi+1} / ${totalPages}`, { x: pnX, y: pnY, size: pnSz, font: finalFont, color: rgb(0,0,0) });
          // 発行日時
          const dtText = kit.safe(`${T('issued')}: ${issuedAt}`);
          pg.drawRectangle({ x: dtX-1, y: pnY-1, width: kit.width(dtText, dtSz) + 4, height: dtSz*1.8+2, color: rgb(1,1,1), borderWidth: 0 });
          pg.drawText(dtText, { x: dtX, y: pnY, size: dtSz, font: finalFont, color: rgb(0.2,0.2,0.2) });
        } catch(_) {}
      });
    }

    // ── 「図を含める」: 段取シートの後に全ての図(DRAWING)を続けて印刷 ──
    if (options.include_drawings === true) {
      const drawFiles = await this.prisma.mcFile.findMany({
        where:   { mcProgramId: mcId, fileType: 'DRAWING', isDeleted: false },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select:  { filePath: true, mimeType: true, originalName: true },
      });
      const added = await appendDrawingPages(finalDoc, drawFiles);
      console.log(`[setupsheet] 図を追加 mc_id=${mcId}: ${drawFiles.length}ファイル → ${added}ページ`);
    }

    // ── プレビュー透かし ──
    // is_preview(真の意味でのプレビュー)またはforce_watermark(記録は残すが
    // 直接印刷ではないブラウザプレビュー)のいずれかがtrueなら必ず描画する。
    if ((options as any).is_preview === true || (options as any).force_watermark === true) {
      try {
        const { degrees: degs } = await import('pdf-lib');
        for (const page of finalDoc.getPages()) {
          const { width, height } = page.getSize();
          for (const pos of [{x:width*0.15,y:height*0.25},{x:width*0.35,y:height*0.55},{x:width*0.55,y:height*0.75}]) {
            page.drawText(T('preview'), { x:pos.x, y:pos.y, size:60, font:finalFont, color:rgb(0.75,0.75,0.75), rotate:degs(35), opacity:0.35 });
          }
        }
      } catch(_) {}
    }

    const pdfBytes = await finalDoc.save({ useObjectStreams: true });
    const pdfBuffer = Buffer.from(pdfBytes);

    if (!(options as any).is_preview) {
      // ── 段取シートPDF永続保存（ISO トレーサビリティ）──
      let savedPdfPath: string | null = null;
      try {
        const setting2 = await this.prisma.companySetting.findFirst({ select: { mcStoragePath: true, uploadBasePath: true } });
        const basePath = setting2?.mcStoragePath ?? setting2?.uploadBasePath ?? '/mnt/mc_files/MC/files';
        // SMBマウント失敗時フォールバック: ローカルパスに保存
        let ssDir = require('path').join(basePath, 'setupsheet', String(mcId));
        try {
          if (!require('fs').existsSync(ssDir)) require('fs').mkdirSync(ssDir, { recursive: true });
          // 書き込みテスト
          require('fs').accessSync(ssDir, require('fs').constants.W_OK);
        } catch(_smbErr: any) {
          console.warn(`[setupsheet] SMBパス書込不可(${ssDir}): ${_smbErr?.message} → ローカルフォールバック`);
          ssDir = require('path').join('/var/tmp/machcore_setupsheet', String(mcId));
          if (!require('fs').existsSync(ssDir)) require('fs').mkdirSync(ssDir, { recursive: true });
        }
        console.log(`[setupsheet] 保存先: ${ssDir}`);
        const now = new Date();
        const ts = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}_${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}${String(now.getSeconds()).padStart(2,'0')}`;
        const fileName = `setup_${mcId}_${ts}.pdf`;
        savedPdfPath = require('path').join(ssDir, fileName);
        require('fs').writeFileSync(savedPdfPath, pdfBuffer);
      } catch(e: any) {
        console.warn('[setupsheet] PDF保存失敗:', e?.message);
        savedPdfPath = null;
      }
      await this.prisma.mcSetupSheetLog.create({
        data: { mcProgramId: mcId, operatorId, version: data.version ?? null,
                pdfPath: savedPdfPath,
                // 参考資料は回収対象外(旧システムでも参考出力は回収済み扱い)。未回収一覧・段取シートバックに出さない
                ...(isReferenceSheet ? { isReference: true, workCollected: true }
                    : (typeof (options as any).is_reference !== 'undefined' ? { isReference: (options as any).is_reference } : {})),
                sheetType: 'REPEAT',
                printMethod: (options as any).print_method ?? null,
                quantity:     (options as any).quantity    ?? null,
                machineIdLog: (options as any).machine_id  ?? null,
                purpose:      (options as any).purpose     ?? null,
              } }).catch((e: any) => console.warn('McSetupSheetLog insert failed:', e?.message));
    }

    return pdfBuffer;
  }

  // ══════════════════════════════════════════
  // 保存済み段取シートPDF取得（log_id指定）
  // ══════════════════════════════════════════
  async getSetupSheetPdf(logId: number): Promise<{ buffer: Buffer; fileName: string }> {
    const log = await this.prisma.mcSetupSheetLog.findUnique({ where: { id: logId } });
    if (!log) throw new NotFoundException(`setup_sheet_log ${logId} が存在しません`);
    // pdf_path が未設定（旧データ）またはファイル不在の場合は 404 のみ返す
    // 原本性の原則: 保存されていないPDFは再生成禁止
    if (!log.pdfPath) {
      throw new NotFoundException(`発行No.${logId} の原本PDFは保存されていません（この発行はシステム移行前のデータです）`);
    }
    if (!require('fs').existsSync(log.pdfPath)) {
      throw new NotFoundException(`発行No.${logId} の原本PDFファイルが見つかりません（保存先: ${log.pdfPath}）`);
    }
    const buffer = require('fs').readFileSync(log.pdfPath) as Buffer;
    const fileName = require('path').basename(log.pdfPath);
    return { buffer, fileName };
  }

  // ══════════════════════════════════════════
  async directPrint(
    mcId: number,
    operatorId: number,
    options: {
      include_tooling?:        boolean;
      include_clamp?:          boolean;
      include_drawings?:       boolean;
      include_work_offsets?:   boolean;
      include_index_programs?: boolean;
    },
  ): Promise<{ message: string; print_method: PrintMethod; pdf_base64?: string }> {
    // 出力方式(マスタ): MANUAL はプリンタへ送らず、発行した段取シートを画面に返す
    const printMode = await getPrintMode(this.prisma);
    if (printMode === 'MANUAL') {
      const pdfManual = await this.generateSetupSheetPdf(mcId, operatorId, { ...options, print_method: 'MANUAL' } as any);
      logPrintOutput(this.prisma, 'INFO', `MC direct-print 手動印刷(画面表示)で発行: mc_id=${mcId}`,
        { mcId, operatorId, printMethod: 'MANUAL', sheetType: 'NEW' });
      return manualPrintResult(pdfManual, MANUAL_PRINT_MESSAGE);
    }
    const setting = await this.prisma.companySetting.findFirst({ select: { printerName: true, mcPrinter: true, duplexPrint: true } });
    const printerName = setting?.mcPrinter || setting?.printerName;
    if (!printerName) throw new Error('MCプリンタが設定されていません。管理画面のシステム設定でMCチーム用プリンタを設定してください。');
    const pdfBuffer = await this.generateSetupSheetPdf(mcId, operatorId, { ...options, print_method: 'DIRECT' } as any);
    const tmpPath = `/tmp/machcore-mc-print-${mcId}-${Date.now()}.pdf`;
    fs.writeFileSync(tmpPath, pdfBuffer);
    const duplexOpt = (setting as any)?.duplexPrint ? ' -o sides=two-sided-long-edge' : '';
    const lpCmdDirect = `lp -d ${printerName} -o media=A4${duplexOpt} "${tmpPath}"`;
    console.log(`[DUPLEX-DEBUG][MC][direct-print] mc_id=${mcId} printer=${printerName} duplexPrint(DB)=${(setting as any)?.duplexPrint} cmd=${lpCmdDirect}`);
    this.prisma.systemLog.create({ data: { level: 'DEBUG', category: 'PRINT', message: `MC direct-print lp実行: ${lpCmdDirect}`, detail: { mcId, printerName, duplexPrint: (setting as any)?.duplexPrint } } }).catch(() => {});
    try {
      const lpOutDirect = execSync(lpCmdDirect, { timeout: 15000 });
      console.log(`[DUPLEX-DEBUG][MC][direct-print] lp成功 stdout=${lpOutDirect?.toString()?.trim()}`);
    } catch (lpErrDirect: any) {
      console.error(`[DUPLEX-DEBUG][MC][direct-print] lp失敗 message=${lpErrDirect?.message} stderr=${lpErrDirect?.stderr?.toString?.()}`);
      this.prisma.systemLog.create({ data: { level: 'ERROR', category: 'PRINT', message: `MC direct-print lp失敗: ${lpErrDirect?.message}`, detail: { mcId, printerName, stderr: lpErrDirect?.stderr?.toString?.() } } }).catch(() => {});
      throw lpErrDirect;
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /**/ }
    }
    logPrintOutput(this.prisma, 'INFO', `MC direct-print 直接印刷で発行: mc_id=${mcId} printer=${printerName}`,
      { mcId, operatorId, printMethod: 'DIRECT', sheetType: 'NEW', printerName });
    return { message: `${printerName} に送信しました`, print_method: 'DIRECT' };
  }


}