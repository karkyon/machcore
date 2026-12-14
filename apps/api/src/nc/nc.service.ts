import { Injectable, NotFoundException, ForbiddenException } from "@nestjs/common";
import { CreateWorkRecordDto } from './dto/create-work-record.dto';
import { PrismaService } from "../prisma/prisma.service";
import { AuthService } from "../auth/auth.service";
import { CreateNcDto } from "./dto/create-nc.dto";
import { UpdateNcDto } from "./dto/update-nc.dto";
import { SaveNcToolingDto } from "./dto/save-nc-tooling.dto";

import * as fs from 'fs';
import { appendDrawingPages } from '../common/drawing-pages';
import { getSheetLang, machineLabel, ncSheetText, notoFontFaceCss, escHtml, SheetLang } from '../common/setup-sheet-i18n';
import { execSync } from 'child_process';
import * as path from 'path';
import * as chardet from 'chardet';
import * as iconv from 'iconv-lite';
import { UpdateWorkRecordDto } from "./dto/update-work-record.dto";
// ★新規登録フロー実装: MC側program-file-naming.utilと同一ロジックを再利用する。
import { calcProgramFileName, calcProgramFolderName, normalizeWpdExt } from "../mc/program-file-naming.util";
import { INITIAL_VERSION, bumpVersion, normalizeVersion } from "../common/version.util";
import { getPrintMode, logPrintOutput, manualPrintResult, MANUAL_PRINT_MESSAGE, PrintMethod } from "../common/print-output.util";
@Injectable()
export class NcService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
  ) {}

  /** NC-01: 部品検索 */
  async search(key: string, q: string, limit = 50, offset = 0, clientName?: string, machineId?: number, machineCode?: string) {
    const where: any = {};
    if (q && q.trim()) {
      const trimQ = q.trim();
      switch (key) {
        case "nc_id": {
          // NC ID(旧NC_id)のみで一致させる。加工ID(旧K_id)は別条件(machining_id)。
          // legacyNcIdが無い行は一覧の表示値(legacyNcId ?? machiningId)と同じく machiningId で一致させる。
          const ncId = parseInt(trimQ);
          if (!isNaN(ncId)) where.OR = [{ legacyNcId: ncId }, { legacyNcId: null, machiningId: ncId }];
          break;
        }
        case "machining_id": {
          // 検索画面で「NC ID(旧NCID)」と「加工ID(旧K_id)」を別項目として
          // 分離するために追加。machiningIdのみの厳密一致。
          const n = parseInt(trimQ);
          if (!isNaN(n)) where.machiningId = n;
          break;
        }
        case "part_id":
          where.part = { partId: trimQ };
          break;
        case "drawing_no":
          where.part = { drawingNo: { contains: trimQ, mode: "insensitive" } };
          break;
        case "name":
          where.part = { name: { contains: trimQ, mode: "insensitive" } };
          break;
        default:
          where.OR = [
            { part: { drawingNo: { contains: trimQ, mode: "insensitive" } } },
            { part: { name:      { contains: trimQ, mode: "insensitive" } } },
          ];
      }
    }
    // 追加フィルタ
    if (clientName) {
      where.part = { ...(where.part ?? {}), clientName: { contains: clientName, mode: "insensitive" } };
    }
    if (machineId) {
      where.machining = { ...(where.machining ?? {}), machineId };
    }
    // 主機種型式(機械コードの部分一致) — MC search()と同じ
    if (machineCode) {
      where.machining = { ...(where.machining ?? {}), machine: { machineCode: { contains: machineCode, mode: "insensitive" } } };
    }

    const [total, data] = await Promise.all([
      this.prisma.ncProgram.count({ where }),
      this.prisma.ncProgram.findMany({
        where,
        take: limit,
        skip: offset,
        select: {
          id: true, status: true, machiningId: true, legacyNcId: true,
          part:     { select: { id: true, partId: true, drawingNo: true, name: true, clientName: true } },
          machining: {
            select: {
              processL: true, version: true, folderName: true,
              fileName: true, machiningTime: true, setupTimeRef: true,
              machine: { select: { machineCode: true } },
            },
          },
        },
        orderBy: [{ part: { drawingNo: "asc" } }, { machining: { processL: "asc" } }],
      }),
    ]);
    return {
      total,
      data: data.map(r => ({
        // [v116] 一覧表示の「NC ID」は詳細画面(NcPartHeader)と同じ
        // legacyNcId ?? machiningId ?? id のフォールバックで統一する。
        // ルーティング/詳細取得には内部PKが必須のため id は別途そのまま返す。
        id: r.id, nc_id: r.legacyNcId ?? r.machiningId ?? r.id,
        part_db_id: r.part.id, part_id: r.part.partId,
        drawing_no: r.part.drawingNo, part_name: r.part.name,
        client_name: r.part.clientName, process_l: r.machining?.processL ?? null,
        machine_code: r.machining?.machine?.machineCode ?? null,
        status: r.status, version: r.machining?.version ?? null,
        folder_name: r.machining?.folderName ?? null, file_name: r.machining?.fileName ?? null,
        machining_time: r.machining?.machiningTime ?? null,
        // 加工時間(秒) = machiningTime(分)×60 + setupTimeRef(秒)。NC詳細画面の「加工時間」と同じ算出
        machining_time_sec: (r.machining?.machiningTime != null || r.machining?.setupTimeRef != null)
          ? (r.machining?.machiningTime ?? 0) * 60 + (r.machining?.setupTimeRef ?? 0) : null,
        // [v104] 共通加工登録(ncApi.registerCommonPart)のsource_machining_idに必要
        machining_id: r.machiningId,
      })),
    };
  }

  /** 納入先一覧（検索フォーム用） */
  async getClientNames(): Promise<string[]> {
    const rows = await this.prisma.part.findMany({
      where: { clientName: { not: null } },
      select: { clientName: true },
      distinct: ["clientName"],
      orderBy: { clientName: "asc" },
    });
    return rows.map(r => r.clientName!).filter(Boolean);
  }

  /** NC-XX: 同部品の工程一覧 */
  async byPart(partDbId: number) {
    const rows = await this.prisma.ncProgram.findMany({
      where: { partId: partDbId },
      select: {
        id: true, status: true,
        machining: {
          select: { processL: true, version: true, machine: { select: { machineCode: true } } },
        },
      },
      orderBy: { machining: { processL: "asc" } },
    });
    return rows.map(r => ({
      nc_id: r.id, process_l: r.machining?.processL ?? null, version: r.machining?.version ?? null,
      status: r.status, machine_code: r.machining?.machine?.machineCode ?? null,
    }));
  }

  /** NC-02: 最近のアクセス10件(MC recent()と同じ件数・項目) */
  async recent() {
    const logs = await this.prisma.operationLog.findMany({
      where:   { ncProgramId: { not: null } },
      take:    10,
      orderBy: { createdAt: "desc" },
      select: {
        actionType: true, createdAt: true,
        user: { select: { name: true } },
        ncProgram: {
          select: {
            id: true, status: true, legacyNcId: true, machiningId: true,
            part:     { select: { partId: true, drawingNo: true, name: true } },
            machining: {
              select: {
                processL: true, version: true,
                machine: { select: { machineCode: true } },
              },
            },
          },
        },
      },
    });
    return logs.map(l => ({
      nc_id: l.ncProgram?.id,
      legacy_nc_id: l.ncProgram ? (l.ncProgram.legacyNcId ?? l.ncProgram.machiningId ?? l.ncProgram.id) : null,
      machining_id: l.ncProgram?.machiningId ?? null,
      part_id: l.ncProgram?.part.partId ?? null,
      drawing_no: l.ncProgram?.part.drawingNo,
      part_name: l.ncProgram?.part.name, process_l: l.ncProgram?.machining?.processL ?? null,
      machine_code: l.ncProgram?.machining?.machine?.machineCode ?? null,
      version: l.ncProgram?.machining?.version ?? null, action_type: l.actionType,
      operator_name: l.user?.name, accessed_at: l.createdAt,
    }));
  }

  /** Ridoc図面プロキシ用: 部品の図番取得（MC側 findPartDrawingNo と同方式） */
  async findPartDrawingNo(ncId: number): Promise<{ drawingNo: string | null } | null> {
    const r = await this.prisma.ncProgram.findUnique({
      where: { id: ncId },
      select: { part: { select: { drawingNo: true } } },
    });
    if (!r) return null;
    return { drawingNo: r.part.drawingNo || null };
  }

  /** NC-03: NC詳細 */
  async findOne(id: number) {
    const r = await this.prisma.ncProgram.findUnique({
      where: { id },
      include: {
        part:     true,
        machining: {
          include: {
            machine: true,
            tools:   { orderBy: { sortOrder: "asc" } },
            creator: { select: { id: true, name: true } },
          },
        },
        registrar: { select: { id: true, name: true } },
        approver:  { select: { id: true, name: true } },
      },
    });
    if (!r) throw new NotFoundException(`NC_id ${id} が存在しません`);
    // フロントエンドのNcDetail型との互換性のためmachining配下フィールドをフラット展開して返す
    return {
      ...r,
      machine:       r.machining?.machine     ?? null,
      tools:         r.machining?.tools        ?? [],
      processL:      r.machining?.processL     ?? null,
      version:       r.machining?.version      ?? '1.0001',
      folderName:    r.machining?.folderName   ?? '',
      fileName:      r.machining?.fileName     ?? '',
      oNumber:       r.machining?.oNumber      ?? null,
      clampNote:     r.machining?.clampNote    ?? null,
      machiningTime: r.machining?.machiningTime ?? null,
      setupTimeRef:  r.machining?.setupTimeRef  ?? null,
      drawingCount:  r.machining?.drawingCount  ?? 0,
      photoCount:    r.machining?.photoCount    ?? 0,
      processingId:  r.machining?.processingId  ?? null,
      // [v096] MC側findOne()との機能パリティのため追加。
      creatorId:      r.machining?.creatorId      ?? null,
      sheetCreatedAt: r.machining?.sheetCreatedAt  ?? null,
      creator:        r.machining?.creator         ?? null,
      // [v101] 掴代(専用フィールド) + 共通部品情報(MC側findOne()と同等)
      clampAllowance: r.machining?.clampAllowance ?? null,
      commonPartCode: r.machining?.commonPartCode ?? null,
      commonGroup:    await this.buildCommonGroup(r.machiningId, r.id),
    };
  }

  // [v101] 共通加工グループ(参照表示のみ、MC側 mc.service.ts の同名ロジックと同等)
  private async buildCommonGroup(machiningId: number, currentNcProgramId: number) {
    const rows = await this.prisma.ncProgram.findMany({
      where:   { machiningId },
      orderBy: { id: 'asc' },
      select: {
        id: true, legacyNcId: true, machiningId: true, status: true,
        part:      { select: { drawingNo: true, name: true, clientName: true, partId: true } },
        machining: { select: { version: true } },
      },
    });
    return rows.map(g => ({
      id:          g.id,
      legacyNcId:  g.legacyNcId ?? null,
      machiningId: g.machiningId,
      status:      g.status,
      version:     g.machining?.version ?? '1.0001',
      part:        g.part,
      isCurrent:   g.id === currentNcProgramId,
    }));
  }

  // ══════════════════════════════════════════
  // [新規登録フロー実装] 部品マスタ直接検索 (MC側 searchParts と同一ロジック)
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
  // [新規登録フロー実装] 次のK_id(加工ID)候補のプレビュー
  // ══════════════════════════════════════════
  // ★MC側calcNextIdと同じ設計: 旧システムのNC_id体系(nc_programs.legacy_nc_id)の
  //   最大値と、現行システムのK_id(nc_machining_details.k_id)の最大値の両方を見て、
  //   どちらの体系に対しても既存IDと衝突しない値を次の候補として返す。
  private async calcNextKId(): Promise<number> {
    const [aggLegacy, aggKid] = await Promise.all([
      this.prisma.ncProgram.aggregate({ _max: { legacyNcId: true } }),
      this.prisma.ncMachiningDetail.aggregate({ _max: { kId: true } }),
    ]);
    return Math.max(aggLegacy._max.legacyNcId ?? 0, aggKid._max.kId ?? 0) + 1;
  }

  async nextMachiningId() {
    const next = await this.calcNextKId();
    return { next_machining_id: next };
  }

  // ★新規登録フロー実装: MC側resolveProgramNamingと同じ考え方で、機械マスタ
  //   (Machine.pgIsFolder)に基づきfolder_name/file_nameを自動算出する。
  //   フロントエンドから明示指定があればそちらを優先する(将来の拡張余地を残す)。
  private async resolveNewRegistrationNaming(
    machineId: number | null | undefined,
    newKid: number,
  ): Promise<{ folderName: string; fileName: string }> {
    let pgIsFolder = false;
    if (machineId) {
      const machine = await this.prisma.machine.findUnique({ where: { id: machineId }, select: { pgIsFolder: true } });
      pgIsFolder = !!machine?.pgIsFolder;
    }
    // ★MC側McMachiningDetail.resolveProgramNamingと完全に同一の命名規則
    //   (calcProgramFileName/calcProgramFolderName)を適用する。
    //   folder_name/file_nameいずれもNOT NULL制約があるため:
    //     - フォルダ単位機械: folder_nameに実際のフォルダ名({K_id}.WPD)を設定
    //       (MC側pgFolderNameと同じ意味)。file_nameはNOT NULL制約を満たす
    //       ためのフォールバック値としてcalcProgramFileNameを設定(実運用では
    //       PGアップロード機能から参照されない)。
    //     - 単体ファイル機械: folder_nameは旧システム互換の固定値"USB"
    //       (媒体種別のレガシー値、実運用では不使用)。file_nameに
    //       calcProgramFileNameの値(MC側fileNameと同じ意味)を設定。
    const fileName = calcProgramFileName(newKid);
    const folderName = pgIsFolder ? calcProgramFolderName(newKid) : "USB";
    return { folderName, fileName };
  }

  /** NC-04: 新規登録 */
  async create(dto: CreateNcDto, operatorId: number) {
    const part = await this.prisma.part.findUnique({ where: { id: dto.part_id } });
    if (!part) throw new NotFoundException(`part_id ${dto.part_id} が存在しません`);

    const nc = await this.prisma.$transaction(async (tx) => {
      // ★MC側calcNextIdと同じ設計(旧システムのNC_id体系も考慮したMAXロジック)。
      //   旧システム(access_NC_spec.html F_誰フォームOK_Click)でも、新規登録(仮登録)
      //   時は Kakou_id = NCsen_id (採番したNC_idをそのままK_idに使う)という挙動
      //   だったため、トランザクション内でも同じMAXロジックで再計算し衝突を防ぐ。
      const [aggLegacyTx, aggKidTx] = await Promise.all([
        tx.ncProgram.aggregate({ _max: { legacyNcId: true } }),
        tx.ncMachiningDetail.aggregate({ _max: { kId: true } }),
      ]);
      const newKid = Math.max(aggLegacyTx._max.legacyNcId ?? 0, aggKidTx._max.kId ?? 0) + 1;

      // ★folder_name/file_nameが明示指定されていない場合、機械マスタに基づき
      //   サーバー側で自動算出する。
      let folderName = normalizeWpdExt(dto.folder_name);
      let fileName = normalizeWpdExt(dto.file_name);
      if (!folderName || !fileName) {
        const naming = await this.resolveNewRegistrationNaming(dto.machine_id, newKid);
        folderName = folderName ?? naming.folderName;
        fileName = fileName ?? naming.fileName;
      }

      await tx.ncMachiningDetail.upsert({
        where: { kId: newKid },
        update: {},
        create: {
          kId:          newKid,
          processL:     dto.process_l,
          machineId:    dto.machine_id     ?? null,
          machiningTime: dto.machining_time ?? null,
          folderName,
          fileName,
          // 新規作成(仮登録)は0.0001。「新規登録」の確定(finalize)で1.0001になる(MCと同じ)
          version:      INITIAL_VERSION,
          clampNote:    dto.clamp_note     ?? null,
          clampAllowance: dto.clamp_allowance ?? null,
        },
      });
      // ★MC側 legacyMcid: dto.machining_id と同じ考え方、かつ旧システムの
      //   Kakou_id = NCsen_id という実際の挙動とも一致させ、legacyNcIdに
      //   採番したnewKid自身をセットする。これにより次回以降のcalcNextKId()が
      //   このIDを正しく認識し、以降の採番と衝突しない。
      const created = await tx.ncProgram.create({
        data: {
          partId:       dto.part_id,
          machiningId:  newKid,
          legacyNcId:   newKid,
          // [仮登録] 「作業完了（登録）」(finalize)が行われるまではPROVISIONAL(未確定)。
          status:       "PROVISIONAL",
          registeredBy: operatorId,
        },
      });
      await tx.changeHistory.create({
        data: {
          ncProgramId:   created.id,
          operatorId,
          changeType:    "NEW_REGISTRATION",
          versionBefore: null,
          versionAfter:  INITIAL_VERSION,
          content:       `新規登録: ${part.drawingNo} L${dto.process_l}`,
        },
      });
      return created;
    });

    return { nc_id: nc.id, message: "新規登録が完了しました" };
  }

  // ══════════════════════════════════════════
  // [仮登録破棄] 新規登録(仮登録)が「作業完了（登録）」(finalize)を経由せずに
  // 離脱された場合に呼ばれる。PROVISIONAL状態のNcProgramと、他に共有していなければ
  // NcMachiningDetail(K_id)自体も削除し、採番したK_idを解放する。
  // 既に確定済み(PROVISIONAL以外)の場合は何もしない(誤って確定済みデータを
  // 消してしまわないための安全策)。
  // ══════════════════════════════════════════
  async abandonProvisional(ncId: number) {
    // [FIX] アップロード済みの写真・図面等は、確定前に離脱してもいきなり削除せず、
    // 他のPROGRAMファイル退避処理(purgeExistingProgramFiles等)と同じくtrash/へ
    // タイムスタンプ付きで退避する。
    const companySetting = await this.prisma.companySetting.findFirst();
    const basePath = companySetting?.uploadBasePath ?? '/mnt/mc_files';

    return this.prisma.$transaction(async (tx) => {
      const nc = await tx.ncProgram.findUnique({
        where:   { id: ncId },
        include: { files: true },
      });
      if (!nc) return { nc_id: ncId, released: false, message: '既に破棄済みです' };
      if (nc.status !== 'PROVISIONAL') {
        // 確定済みデータの誤削除を防ぐ(絶対にthrowで止める。無条件削除は絶対にしない)。
        throw new ForbiddenException('この登録は既に確定済みのため破棄できません。');
      }

      // アップロード済みの物理ファイル(PG/写真/図面等)があればtrash/へ退避する。
      // (DB行自体はNcProgram削除時にonDelete:Cascadeで自動的に削除される)
      const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
      const trashDir = path.join(basePath, 'trash');
      for (const f of nc.files) {
        try {
          if (fs.existsSync(f.filePath)) {
            if (!fs.existsSync(trashDir)) fs.mkdirSync(trashDir, { recursive: true });
            const ext  = path.extname(f.filePath);
            const base = path.basename(f.filePath, ext);
            let dest = path.join(trashDir, `${base}_${ts}${ext}`);
            if (fs.existsSync(dest)) dest = path.join(trashDir, `${base}_${ts}_${Date.now()}${ext}`);
            fs.renameSync(f.filePath, dest);
          }
        } catch { /* 既に無ければ無視 */ }
        // サムネイルは再生成可能なため退避せず削除のみでよい。
        if (f.thumbnailPath) { try { fs.unlinkSync(f.thumbnailPath); } catch { /**/ } }
      }

      // NcFile以外の子テーブルはonDelete未設定(FK制約)のため、先に明示削除する。
      await tx.changeHistory.deleteMany({ where: { ncProgramId: ncId } });
      await tx.operationLog.deleteMany({ where: { ncProgramId: ncId } });
      await tx.workRecord.deleteMany({ where: { ncProgramId: ncId } });
      await tx.setupSheetLog.deleteMany({ where: { ncProgramId: ncId } });
      await tx.workSession.deleteMany({ where: { ncProgramId: ncId } });

      const kId = nc.machiningId;
      await tx.ncProgram.delete({ where: { id: ncId } }); // NcFileはonDelete:Cascadeで自動削除

      // 同じK_id(共通部品)を他のNcProgramが参照していなければ、
      // NcMachiningDetail自体も削除しK_idを完全に解放する(NcToolはonDelete:Cascadeで自動削除)。
      const remaining = await tx.ncProgram.count({ where: { machiningId: kId } });
      if (remaining === 0) {
        await tx.ncMachiningDetail.delete({ where: { kId } });
      }

      return { nc_id: ncId, released_k_id: kId, released: true, message: '仮登録を破棄し、加工ID(K_id)を解放しました' };
    });
  }

  // ══════════════════════════════════════════
  // [v087] 共通部品: 加工グループ取得 (MC側 getCommonGroup と同等)
  // ══════════════════════════════════════════
  async getCommonGroup(machiningId: number) {
    return this.prisma.ncProgram.findMany({
      where:   { machiningId },
      orderBy: { id: 'asc' },
      include: {
        part:      { select: { drawingNo: true, name: true, clientName: true } },
        machining: { select: { version: true, machine: { select: { machineCode: true } } } },
      },
    });
  }

  // ══════════════════════════════════════════
  // [v087] 共通部品: 検索 (MC側 searchCommonParts と同等)
  // ══════════════════════════════════════════
  async searchCommonParts(params: {
    drawing_no?:   string;
    name?:         string;
    main_model?:   string;
    client_id?:    number;
    part_id_str?:  string;
    nc_id?:        number;
    machining_id?: number;
    page?:         number;
    limit?:        number;
  }) {
    const { page = 1, limit = 50 } = params;
    const offset = (page - 1) * limit;

    // 同一machining_id(K_id)に複数のNcProgram行が存在するもの(共通部品)を抽出
    const dupeRaw = await this.prisma.$queryRaw<Array<{ machining_id: bigint }>>`
      SELECT machining_id FROM nc_programs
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
    if (params.nc_id)
      where.id = params.nc_id;
    if (params.machining_id)
      where.machiningId = params.machining_id;

    const [rows, total] = await Promise.all([
      this.prisma.ncProgram.findMany({
        where, skip: offset, take: limit,
        orderBy: { machiningId: 'asc' },
        include: {
          part:      { select: { partId: true, drawingNo: true, name: true, mainModel: true, clientName: true } },
          machining: { select: { version: true, commonPartCode: true } },
        },
      }),
      this.prisma.ncProgram.count({ where }),
    ]);

    // グループ件数付与
    const mIds = [...new Set(rows.map(r => r.machiningId))];
    const groupCounts = mIds.length
      ? await this.prisma.ncProgram.groupBy({ by: ['machiningId'], where: { machiningId: { in: mIds } }, _count: true })
      : [];
    const cntMap: Record<number, number> = {};
    groupCounts.forEach((g: any) => { cntMap[g.machiningId] = g._count; });

    return {
      total, page, limit,
      data: rows.map(r => ({
        ncProgramId:    r.id,
        machiningId:    r.machiningId,
        legacyNcId:     r.legacyNcId  ?? null,
        partId:         r.part.partId ?? null,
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
  // [v087] 共通部品: 登録（供用） (MC側 registerCommonPart と同等)
  // ══════════════════════════════════════════
  async registerCommonPart(dto: {
    target_part_id:      number;
    source_machining_id: number;
    note?:               string;
  }, operatorId: number) {
    const { target_part_id, source_machining_id, note } = dto;

    const mach = await this.prisma.ncMachiningDetail.findUnique({ where: { kId: source_machining_id } });
    if (!mach) throw new NotFoundException(`machining_id ${source_machining_id} が存在しません`);

    const part = await this.prisma.part.findUnique({ where: { id: target_part_id } });
    if (!part) throw new NotFoundException(`part_id ${target_part_id} が存在しません`);

    // 自己参照チェック
    const srcProg = await this.prisma.ncProgram.findFirst({ where: { machiningId: source_machining_id } });
    if (srcProg?.partId === target_part_id)
      throw new Error('供用元と供用先の部品IDが同じです');

    // 重複チェック
    const dup = await this.prisma.ncProgram.findFirst({ where: { partId: target_part_id, machiningId: source_machining_id } });
    if (dup) throw new Error(`部品ID:${target_part_id} にはすでに加工ID:${source_machining_id} が登録されています`);

    const version = mach.version ?? '1.0001';

    return this.prisma.$transaction(async (tx) => {
      // [v087] NC-04(新規登録)と同様、legacyNcId(旧ACC_NC.NC_id)は新規に採番せず
      //   nullのままとする。旧システムのNC_id体系を新規継続する仕様は既存の
      //   NC-04(新規登録)にも存在しないため、既存実装との一貫性を優先した。
      const newProg = await tx.ncProgram.create({
        data: {
          partId:       target_part_id,
          machiningId:  source_machining_id,
          status:       'APPROVED',
          registeredBy: operatorId,
        },
      });

      // common_part_code 未設定なら付与 (MC側と同じ採番規則: CP + K_id 6桁ゼロ埋め)
      if (!mach.commonPartCode) {
        const code = `CP${String(source_machining_id).padStart(6, '0')}`;
        await tx.ncMachiningDetail.update({
          where: { kId: source_machining_id },
          data:  { commonPartCode: code },
        });
      }

      // NcProgramにはnoteカラムが無いため、変更履歴のcontentに含める
      await tx.changeHistory.create({
        data: {
          ncProgramId:   newProg.id,
          changeType:    'CHANGE',
          operatorId,
          versionBefore: null,
          versionAfter:  version,
          content:       `共通登録: 部品ID=${target_part_id} に machining_id=${source_machining_id} を供用${note ? ` (${note})` : ''}`,
        },
      });

      return {
        ncProgramId:    newProg.id,
        machiningId:    source_machining_id,
        targetPartId:   target_part_id,
        version,
        commonPartCode: mach.commonPartCode ?? `CP${String(source_machining_id).padStart(6, '0')}`,
      };
    });
  }

  // ══════════════════════════════════════════
  // [v087] 共通部品: 解除 (MC側 unregisterCommonPart と同等)
  // ══════════════════════════════════════════
  async unregisterCommonPart(ncProgramId: number, operatorId: number) {
    const prog = await this.prisma.ncProgram.findUnique({ where: { id: ncProgramId } });
    if (!prog) throw new NotFoundException(`nc_program_id ${ncProgramId} が存在しません`);

    const groupCount = await this.prisma.ncProgram.count({ where: { machiningId: prog.machiningId } });
    if (groupCount <= 1)
      throw new Error('共通グループの最後の1件は解除できません');

    return this.prisma.$transaction(async (tx) => {
      await tx.changeHistory.create({
        data: {
          ncProgramId,
          changeType:  'CHANGE',
          operatorId,
          content:     `共通登録解除: nc_program_id=${ncProgramId}`,
        },
      });
      await tx.ncProgram.delete({ where: { id: ncProgramId } });
      return { message: '共通登録を解除しました', ncProgramId };
    });
  }

  /** NC-05: 更新（MC方式: ステータスをCHANGINGにするのみ。履歴登録はfinalize()で行う） */
  async update(id: number, dto: UpdateNcDto, operatorId: number) {
    const existing = await this.prisma.ncProgram.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`NC_id ${id} が存在しません`);

    // 既存データのmachining_id取得
    const existingWithMachining = await this.prisma.ncProgram.findUnique({
      where: { id },
      include: { machining: true },
    });
    if (!existingWithMachining) throw new NotFoundException(`NC_id ${id} が存在しません`);
    const existingM = existingWithMachining.machining;

    const updated = await this.prisma.$transaction(async (tx) => {
      // 加工データ(NcMachiningDetail)を更新
      await tx.ncMachiningDetail.update({
        where: { kId: existingWithMachining.machiningId },
        data: {
          machineId:    dto.machine_id     !== undefined ? dto.machine_id     : existingM.machineId,
          machiningTime: dto.machining_time !== undefined ? dto.machining_time : existingM.machiningTime,
          folderName:   normalizeWpdExt(dto.folder_name) ?? existingM.folderName,
          fileName:     normalizeWpdExt(dto.file_name)   ?? existingM.fileName,
          clampNote:    dto.clamp_note     !== undefined ? dto.clamp_note     : existingM.clampNote,
          clampAllowance: dto.clamp_allowance !== undefined ? dto.clamp_allowance : existingM.clampAllowance,
          // [v096] MC側update()との機能パリティのため追加。
          creatorId:      dto.creator_id      !== undefined ? dto.creator_id      : existingM.creatorId,
          sheetCreatedAt: dto.sheet_created_at !== undefined
            ? (dto.sheet_created_at ? new Date(dto.sheet_created_at) : null)
            : existingM.sheetCreatedAt,
        },
      });
      // NcProgramのステータスを更新。
      // [v096] 「入力日」「オペレーター」は実際にこの保存操作を行った
      // 認証済みユーザー・時刻を都度反映する(旧ACCESS仕様準拠、MCと統一)。
      const result = await tx.ncProgram.update({
        where: { id },
        data: {
          status: "CHANGING",
          // [BUGFIX] revert()時に正しい戻り先が分かるよう、CHANGINGへ入る直前の
          // 実際のステータスをスナップショットしておく(MC update()と同じロジック)。
          // 既にCHANGING中の再保存では最初のスナップショットを上書きしない。
          preChangingStatus: existing.status !== "CHANGING" ? existing.status : (existing as any).preChangingStatus,
          registeredBy: operatorId, registeredAt: new Date(),
        },
      });
      // 変更履歴はfinalize()で登録するためupdateでは登録しない（MC方式）
      await tx.operationLog.create({
        data: { userId: operatorId, ncProgramId: id, actionType: "EDIT_SAVE", metadata: { action: "update" } },
      });
      return result;
    });

    return { nc_id: id, version: existingM.version, message: "更新しました" };
  }

  // ══════════════════════════════════════════
  // NC-05b: 終了確認（バージョンインクリ + 変更履歴登録）— MC finalize()のロジックを移植
  // ══════════════════════════════════════════
  async finalize(id: number, changeType: string, changeDetail: string | undefined, operatorId: number) {
    const ncWithMachining = await this.prisma.ncProgram.findUnique({
      where:   { id },
      include: { machining: true },
    });
    if (!ncWithMachining) throw new NotFoundException(`NC_id ${id} が存在しません`);
    const nc = ncWithMachining;

    // MCと同一規則(common/version.util.ts): 大変更/新規登録/試作登録=整数部+1(YYは00)、
    // それ以外=100分の1位+1。旧NCの整数Ver(101等)が残っていても X.YYZZ に読み替えて計算する。
    const verBefore  = normalizeVersion(nc.machining?.version ?? "1.0001", { legacyNcInt: true });
    // [No.74] 「訂正」は入力ミスの訂正なのでバージョンを上げない(履歴には残す)。MCとそろえる
    const newVersion = changeType === "訂正"
      ? verBefore
      : bumpVersion(nc.machining?.version ?? "1.0001", changeType, { legacyNcInt: true });
    const content    = `${changeType}${changeDetail ? " " + changeDetail : ""}`;

    return this.prisma.$transaction(async (tx) => {
      // バージョンはNcMachiningDetail側を更新
      await tx.ncMachiningDetail.update({
        where: { kId: nc.machiningId },
        data:  { version: newVersion },
      });
      // [v093] 編集内容選択(終了確認)完了時は必ず承認待ちに戻す。
      // 旧承認情報は無効化し、再承認を必須とする(旧ACCESS「終了確認」仕様準拠、MC finalize()と統一)。
      // [v096] 「入力日」「オペレーター」も、この終了確認操作を行った
      // 認証済みユーザー・時刻を都度反映する。
      await tx.ncProgram.update({
        where: { id },
        data:  {
          status: "PENDING_APPROVAL", approvedBy: null, approvedAt: null,
          preChangingStatus: null,
          registeredBy: operatorId, registeredAt: new Date(),
        },
      });
      await tx.changeHistory.create({
        data: {
          ncProgramId:   id,
          changeType:    "CHANGE",
          operatorId,
          versionBefore: verBefore,
          versionAfter:  newVersion,
          content,
        },
      });
      return { nc_id: id, version: newVersion, message: `${changeType}として登録しました(承認待ち)` };
    });
  }

  // ══════════════════════════════════════════
  // NC-05c: 変更キャンセル（CHANGING → 前の状態に戻す）— MC revert()のロジックを移植
  // ══════════════════════════════════════════
  async revert(id: number) {
    const nc = await this.prisma.ncProgram.findUnique({ where: { id } });
    if (!nc) throw new NotFoundException(`NC_id ${id} が存在しません`);
    if (nc.status !== "CHANGING") {
      return { nc_id: id, message: "ステータスはCHANGINGではありません", status: nc.status };
    }
    // [BUGFIX] 従来は「承認者(approvedBy)がいればAPPROVED、いなければNEW」という
    // 近似判定だけで戻し先を決めていたが、これだと一度もapproveされていない
    // (だがfinalize済みでPENDING_APPROVALまで正規に育っている)レコードを
    // 編集→保存→キャンセルすると、PENDING_APPROVALではなくNEWまで誤って
    // 巻き戻ってしまっていた(MC revert()で2026-09に修正済みだった不具合が
    // NC側に移植されていなかった)。update()が保存した「編集セッション開始
    // 直前の実際のステータス」(preChangingStatus)があれば最優先でそこへ戻す。
    const snapshot = (nc as any).preChangingStatus as string | null;
    const nextStatus = snapshot ?? (nc.approvedBy ? "APPROVED" : "NEW");
    await this.prisma.ncProgram.update({
      where: { id },
      data:  { status: nextStatus as any, preChangingStatus: null },
    });
    return { nc_id: id, message: "変更をキャンセルしました", status: nextStatus };
  }

  // ══════════════════════════════════════════
  // NC-06: 承認 — MC approve()のロジックを移植
  // ══════════════════════════════════════════
  async approve(id: number, operatorId: number, password: string) {
    // [v094] 承認資格(canApprove)を持つ本人のパスワードをその場で検証する(MCと統一)。
    await this.authService.verifyApprover(operatorId, password);
    const ncApprove = await this.prisma.ncProgram.findUnique({
      where:   { id },
      include: { machining: { select: { version: true } } },
    });
    if (!ncApprove) throw new NotFoundException(`NC_id ${id} が存在しません`);
    if (ncApprove.status === "APPROVED") {
      throw new Error("既に承認済みです");
    }
    const approveVer = ncApprove.machining?.version ?? "1.0001";
    return this.prisma.$transaction(async (tx) => {
      await tx.ncProgram.update({
        where: { id },
        data: {
          status:     "APPROVED",
          approvedBy: operatorId,
          approvedAt: new Date(),
        },
      });
      await tx.changeHistory.create({
        data: {
          ncProgramId:   id,
          changeType:    "APPROVAL",
          operatorId,
          versionBefore: approveVer,
          versionAfter:  approveVer,
          content:       "承認",
        },
      });
      await tx.operationLog.create({
        data: {
          userId:      operatorId,
          ncProgramId: id,
          actionType:  "EDIT_SAVE",
          metadata:    { action: "approve", version: approveVer },
        },
      });
      return { nc_id: id, message: "承認しました", version: approveVer };
    });
  }

  // ══════════════════════════════════════════
  // ツーリングデータ — MC getTooling()/saveTooling()のロジックを移植
  // ══════════════════════════════════════════
  async getTooling(ncId: number) {
    const prog = await this.prisma.ncProgram.findUnique({
      where:  { id: ncId },
      select: { machiningId: true },
    });
    if (!prog) throw new NotFoundException(`NC_id ${ncId} が存在しません`);
    return this.prisma.ncTool.findMany({
      where:   { machiningId: prog.machiningId },
      orderBy: { sortOrder: "asc" },
    });
  }

  async saveTooling(ncId: number, dto: SaveNcToolingDto, operatorId: number) {
    const nc = await this.prisma.ncProgram.findUnique({ where: { id: ncId } });
    if (!nc) throw new NotFoundException(`NC_id ${ncId} が存在しません`);

    const progForTooling = await this.prisma.ncProgram.findUnique({
      where:  { id: ncId },
      select: { machiningId: true },
    });
    if (!progForTooling) throw new NotFoundException(`NC_id ${ncId} が存在しません`);
    const machiningId = progForTooling.machiningId;

    return this.prisma.$transaction(async (tx) => {
      await tx.ncTool.deleteMany({ where: { machiningId } });
      if (dto.items.length > 0) {
        await tx.ncTool.createMany({
          data: dto.items.map(item => ({
            machiningId,
            sortOrder:   item.sort_order,
            processType: item.process_type ?? null,
            chipModel:   item.chip_model   ?? null,
            holderModel: item.holder_model ?? null,
            noseR:       item.nose_r       ?? null,
            tNumber:     item.t_number     ?? null,
            note:        item.note         ?? null,
          })),
        });
      }
      await tx.operationLog.create({
        data: { userId: operatorId, ncProgramId: ncId, actionType: "EDIT_SAVE", metadata: { action: "save_tooling" } },
      });
      return { nc_id: ncId, count: dto.items.length, message: "ツーリングデータを保存しました" };
    });
  }

  /** NC-09: 変更履歴一覧 */
  async changeHistory(ncProgramId: number) {
    const rows = await this.prisma.changeHistory.findMany({
      where:   { ncProgramId },
      orderBy: { changedAt: "desc" },
      include: { operator: { select: { id: true, name: true } } },
    });
    return rows.map(r => ({
      id: r.id, changed_at: r.changedAt, change_type: r.changeType,
      change_detail: r.content, ver_before: r.versionBefore,
      ver_after: r.versionAfter, operator_name: r.operator?.name ?? null,
    }));
  }

  /** NC-10: 印刷履歴一覧 */
  async setupSheetLogs(ncProgramId: number, uncollectedOnly = false) {
    const rows = await this.prisma.setupSheetLog.findMany({
      where: {
        ncProgramId,
        // [バグ修正] uncollectedOnly指定時はisLost(行方不明/回収済み処理)も除外する。
        ...(uncollectedOnly ? { workCollected: false, isLost: false } : {}),
      },
      orderBy: { printedAt: "desc" },
      include: { operator: { select: { id: true, name: true } } },
    });
    // [No.50] 作業記録なしで回収した人(lost_by)の名前も返す(作業記録画面の過去記録に表示)
    const lostByIds = [...new Set(rows.map(r => r.lostBy).filter((v): v is number => v != null))];
    const lostByUsers = lostByIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: lostByIds } }, select: { id: true, name: true } })
      : [];
    const lostByName = new Map(lostByUsers.map(u => [u.id, u.name]));
    return rows.map(r => ({
      id: r.id, printed_at: r.printedAt, version: r.version ?? null,
      operator_name: r.operator?.name ?? null,
      work_collected: r.workCollected,
      // [v113] NC印刷画面MC同一仕様化: リピート発行(用途/数量/使用機械)対応
      is_reference:   (r as any).isReference   ?? false,
      sheet_type:     (r as any).sheetType      ?? null,
      quantity:       (r as any).quantity       ?? null,
      machine_id_log: (r as any).machineIdLog   ?? null,
      purpose:        (r as any).purpose        ?? null,
      print_method:   (r as any).printMethod    ?? null,
      // [v088] MC側と同様、「行方不明にする(mark as lost)」情報を返す。
      //   NC詳細画面側の表示対応は別途(現時点ではNC印刷履歴テーブルに
      //   未回収/紛失バッジ自体がまだ実装されていないため)。
      is_lost:     (r as any).isLost,
      lost_reason: (r as any).lostReason ?? null,
      lost_detail: (r as any).lostDetail ?? null,
      lost_at:     (r as any).lostAt     ?? null,
      lost_by_name: r.lostBy != null ? (lostByName.get(r.lostBy) ?? null) : null,
    }));
  }

  /** 操作ログ一覧（USB_DOWNLOAD/FILE_UPLOAD/FILE_DELETE/SESSION_START/END のみ） */
  async operationLogs(ncProgramId: number) {
    const rows = await this.prisma.operationLog.findMany({
      where: {
        ncProgramId,
        actionType: { in: ['USB_DOWNLOAD', 'FILE_UPLOAD', 'FILE_DELETE', 'SESSION_START', 'SESSION_END'] as any[] },
      },
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { name: true } } },
    });
    return rows.map(r => ({
      id:          r.id,
      action_type: r.actionType,
      user_name:   r.user?.name ?? null,
      session_id:  r.sessionId,
      metadata:    r.metadata,
      created_at:  r.createdAt,
    }));
  }

  /** FIL-01: ファイル一覧 */
  // [v085] 加工ID(machiningId/K_id)を共有する「共通部品」の全ncProgramIdを解決する。
  //   1つのK_idに複数のNcProgram行が存在しうる(共通部品)ため、写真・図面ファイルの
  //   一覧・件数は特定のncProgramIdだけでなく、同じK_idを共有する全ncProgramIdを
  //   またいで扱う必要がある。これを怠ると、共通部品の一部の行からアップロードした
  //   写真・図面が、別の行を開いたときに見えない(＝消えたように見える)不具合が発生する。
  private async resolveSiblingNcProgramIds(ncProgramId: number): Promise<number[]> {
    const prog = await this.prisma.ncProgram.findUnique({
      where:  { id: ncProgramId },
      select: { machiningId: true },
    });
    if (!prog) return [ncProgramId];
    const siblings = await this.prisma.ncProgram.findMany({
      where:  { machiningId: prog.machiningId },
      select: { id: true },
    });
    return siblings.map(s => s.id);
  }

  async listFiles(ncProgramId: number) {
    const ids = await this.resolveSiblingNcProgramIds(ncProgramId);
    const rows = await this.prisma.ncFile.findMany({
      // ★重複登録バグ防止(MC側と同方式): purgeExistingProgramFilesでisDeleted化された
      //   古いPROGRAM系レコードを一覧から除外する。
      where:   { ncProgramId: { in: ids }, isDeleted: false },
      orderBy: { uploadedAt: 'desc' },
      include: { uploader: { select: { name: true } } },
    });
    return rows.map(r => ({
      id:             r.id,
      file_type:      r.fileType,
      original_name:  r.originalName,
      stored_name:    r.storedName,
      mime_type:      r.mimeType,
      file_size:      r.fileSize,
      file_path:      r.filePath,
      thumbnail_path: r.thumbnailPath,
      uploaded_by:    r.uploader?.name ?? null,
      uploaded_at:    r.uploadedAt,
    }));
  }

    /** PRT-03: ダイレクト印刷 */
  async directPrint(
    ncProgramId: number,
    operatorId: number,
    options: { include_tools?: boolean; include_clamp?: boolean; include_drawings?: boolean },
  ): Promise<{ message: string; print_method: PrintMethod; pdf_base64?: string }> {
    const sheetType = (options as any).sheet_type ?? 'NEW';
    // 出力方式(マスタ): MANUAL はプリンタへ送らず、発行した段取シートを画面に返す
    const printMode = await getPrintMode(this.prisma);
    if (printMode === 'MANUAL') {
      const pdfManual = await this.generateSetupSheetPdf(ncProgramId, operatorId, { ...options, print_method: 'MANUAL' } as any);
      logPrintOutput(this.prisma, 'INFO', `NC direct-print 手動印刷(画面表示)で発行: nc_id=${ncProgramId}`,
        { ncProgramId, operatorId, printMethod: 'MANUAL', sheetType });
      return manualPrintResult(pdfManual, MANUAL_PRINT_MESSAGE);
    }

    // プリンタ名取得(NC専用プリンタ設定を優先し、未設定時は共通プリンタ設定にフォールバック。MC側directPrintと同一パターン)
    const setting = await this.prisma.companySetting.findFirst({ select: { printerName: true, ncPrinter: true, duplexPrint: true } });
    const printerName = setting?.ncPrinter || setting?.printerName;
    if (!printerName) throw new Error('NCプリンタが設定されていません。管理画面のシステム設定でNCチーム用プリンタを設定してください。');

    // PDF生成
    const pdfBuffer = await this.generateSetupSheetPdf(ncProgramId, operatorId, { ...options, print_method: 'DIRECT' } as any);

    // 一時ファイルに書き出してlpで印刷
    const tmpPath = `/tmp/machcore-print-${ncProgramId}-${Date.now()}.pdf`;
    fs.writeFileSync(tmpPath, pdfBuffer);
    const duplexOptNc = (setting as any)?.duplexPrint ? ' -o sides=two-sided-long-edge' : '';
    const lpCmdNc = `lp -d ${printerName} -o media=A4${duplexOptNc} "${tmpPath}"`;
    console.log(`[DUPLEX-DEBUG][NC][direct-print] nc_id=${ncProgramId} printer=${printerName} duplexPrint(DB)=${(setting as any)?.duplexPrint} cmd=${lpCmdNc}`);
    this.prisma.systemLog.create({ data: { level: 'DEBUG', category: 'PRINT', message: `NC direct-print lp実行: ${lpCmdNc}`, detail: { ncProgramId, printerName, duplexPrint: (setting as any)?.duplexPrint } } }).catch(() => {});
    try {
      const lpOutNc = execSync(lpCmdNc, { timeout: 15000 });
      console.log(`[DUPLEX-DEBUG][NC][direct-print] lp成功 stdout=${lpOutNc?.toString()?.trim()}`);
    } catch (lpErrNc: any) {
      console.error(`[DUPLEX-DEBUG][NC][direct-print] lp失敗 message=${lpErrNc?.message} stderr=${lpErrNc?.stderr?.toString?.()}`);
      this.prisma.systemLog.create({ data: { level: 'ERROR', category: 'PRINT', message: `NC direct-print lp失敗: ${lpErrNc?.message}`, detail: { ncProgramId, printerName, stderr: lpErrNc?.stderr?.toString?.() } } }).catch(() => {});
      throw lpErrNc;
    } finally {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    logPrintOutput(this.prisma, 'INFO', `NC direct-print 直接印刷で発行: nc_id=${ncProgramId} printer=${printerName}`,
      { ncProgramId, operatorId, printMethod: 'DIRECT', sheetType, printerName });
    return { message: `${printerName} に送信しました`, print_method: 'DIRECT' };
  }

  /** SSL-01: 段取シート回収済みマーク */
  async collectSetupSheet(logId: number) {
    await this.prisma.setupSheetLog.update({
      where: { id: logId },
      data: { workCollected: true },
    });
    return { message: "段取シートを回収済みにしました" };
  }

  /** 段取シートバック: legacy_nc_id で未回収シート一覧取得(MC側uncollectedByLegacyと同一仕様) */
  async uncollectedByLegacy(legacyNcId: number) {
    const programs = await this.prisma.ncProgram.findMany({
      where: { legacyNcId },
      select: {
        id: true, machiningId: true,
        part:      { select: { drawingNo: true, name: true } },
        machining: { select: { processL: true } },
      },
    });
    if (programs.length === 0) {
      return { found: false, programs: [], sheets: [] };
    }
    const programIds = programs.map(p => p.id);
    // [バグ修正] 行方不明/回収済み処理(isLost:true)されたシートが段取シートバックの
    // 選択モーダルに残り続けていた。ダッシュボード本体(dashboard.service.ts)の
    // 未回収判定と同じ条件(workCollected:false かつ isLost:false)に統一する。
    const sheets = await this.prisma.setupSheetLog.findMany({
      where:   { ncProgramId: { in: programIds }, workCollected: false, isLost: false },
      orderBy: { printedAt: "desc" },
      include: { operator: { select: { name: true } } },
    });
    const allSheetCounts = await this.prisma.setupSheetLog.groupBy({
      by: ["ncProgramId"],
      where: { ncProgramId: { in: programIds } },
      _count: { id: true },
    });
    const countMap = new Map(allSheetCounts.map(r => [r.ncProgramId, r._count.id]));
    const sheetTypeMap = new Map<number, string>();
    for (const s of sheets) {
      const st = (s as any).sheetType;
      if (!st) continue;
      const existing = sheetTypeMap.get(s.ncProgramId);
      if (!existing || st === "NEW") sheetTypeMap.set(s.ncProgramId, st);
    }
    return {
      found:    true,
      programs: programs.map(p => ({
        nc_id:        p.id,
        machining_id: p.machiningId,
        process_l:    (p as any).machining?.processL ?? null,
        drawing_no:   p.part.drawingNo,
        part_name:    p.part.name,
        total_sheets: countMap.get(p.id) ?? 0,
        sheet_type:   (sheetTypeMap.get(p.id) ?? ((countMap.get(p.id) ?? 0) <= 1 ? "NEW" : "REPEAT")),
      })),
      sheets: sheets.map(s => ({
        id:             s.id,
        nc_id:          s.ncProgramId,
        printed_at:     s.printedAt,
        version:        s.version ?? null,
        operator_name:  s.operator?.name ?? null,
        work_collected: s.workCollected,
        is_reference:   (s as any).isReference ?? false,
        sheet_type:     (s as any).sheetType ?? null,
        has_pdf:        !!(s.pdfPath && require("fs").existsSync(s.pdfPath)),
        is_lost:        (s as any).isLost ?? false,
        lost_reason:    (s as any).lostReason ?? null,
        lost_detail:    (s as any).lostDetail ?? null,
        lost_at:        (s as any).lostAt ?? null,
      })),
    };
  }

  /** 保存済み段取シートPDF取得（ログIDで原本を返す）(MC側getSetupSheetPdfと同一仕様) */
  async getSetupSheetPdf(logId: number): Promise<{ buffer: Buffer; fileName: string }> {
    const log = await this.prisma.setupSheetLog.findUnique({ where: { id: logId } });
    if (!log) throw new NotFoundException(`setup_sheet_log ${logId} が存在しません`);
    if (!log.pdfPath) {
      throw new NotFoundException(`発行No.${logId} の原本PDFは保存されていません（この発行はシステム移行前のデータです）`);
    }
    if (!require("fs").existsSync(log.pdfPath)) {
      throw new NotFoundException(`発行No.${logId} の原本PDFファイルが見つかりません（保存先: ${log.pdfPath}）`);
    }
    const buffer = require("fs").readFileSync(log.pdfPath) as Buffer;
    const fileName = require("path").basename(log.pdfPath);
    return { buffer, fileName };
  }

  /** WR-01: 作業記録一覧 */
  async workRecords(ncProgramId: number) {
    const rows = await this.prisma.workRecord.findMany({
      where:   { ncProgramId },
      orderBy: { workDate: "desc" },
      include: {
        operator: { select: { name: true } },
        machine:  { select: { machineCode: true } },
        ncSetupSheetLog: { select: { printedAt: true, operator: { select: { name: true } } } },
      },
    });
    return rows.map(r => ({
      id: r.id, work_date: r.workDate, operator_name: r.operator?.name ?? null,
      machine_code: r.machine?.machineCode ?? null,
      machine_id: r.machineId,
      setup_time: r.setupTimeMin, machining_time: r.machiningTimeMin,
      cycle_time_sec: r.cycleTimeSec,
      quantity: r.quantity, note: r.note,
      created_at: r.createdAt,
      setup_sheet_printed_at: (r as any).ncSetupSheetLog?.printedAt ?? null,
      setup_sheet_issued_by:  (r as any).ncSetupSheetLog?.operator?.name ?? null,
      interruption_time_min: r.interruptionTimeMin,
      work_type: r.workType,
      setup_operator_ids:      r.setupOperatorIds,
      production_operator_ids: r.productionOperatorIds,
    }));
  }
 

  /** WR-単件: 作業記録1件取得（編集モード用） */
  async findWorkRecord(ncProgramId: number, recordId: number) {
    const r = await this.prisma.workRecord.findFirst({
      where:   { id: recordId, ncProgramId },
      include: {
        operator: { select: { name: true } },
        machine:  { select: { machineCode: true } },
      },
    });
    if (!r) throw new NotFoundException(`work_record id:${recordId} が存在しません`);
    return {
      id:                   r.id,
      work_date:            r.workDate,
      operator_name:        r.operator?.name ?? null,
      machine_code:         r.machine?.machineCode ?? null,
      machine_id:           r.machineId,
      setup_time:           r.setupTimeMin,
      machining_time:       r.machiningTimeMin,
      cycle_time_sec:       r.cycleTimeSec,
      quantity:             r.quantity,
      interruption_time_min: r.interruptionTimeMin,
      work_type:            r.workType,
      note:                 r.note,
      setup_operator_ids:      r.setupOperatorIds,
      production_operator_ids: r.productionOperatorIds,
    };
  }

  /** WR-02: 作業記録 新規登録 */
  async createWorkRecord(
    ncProgramId: number,
    dto: CreateWorkRecordDto,
    operatorId: number,
  ) {
    // nc_program が存在するか確認
    const nc = await this.prisma.ncProgram.findUnique({
      where: { id: ncProgramId },
    });
    if (!nc) throw new NotFoundException(`NC_id ${ncProgramId} が存在しません`);
    // [仮登録] 「作業完了（登録）」で確定するまで作業記録は登録させない。
    if (nc.status === 'PROVISIONAL') {
      throw new ForbiddenException('この新規登録はまだ確定していません。「変更・登録」で「作業完了（登録）」を行ってください。');
    }
 
    // 使用機械: dto.machine_id → machining.machineId → null の優先順
    const ncWithMachiningForWR = await this.prisma.ncProgram.findUnique({
      where:  { id: ncProgramId },
      select: { machining: { select: { machineId: true } } },
    });
    const machineId = dto.machine_id ?? ncWithMachiningForWR?.machining?.machineId ?? null;

    // [二重登録防止] 同一操作者・同一内容の作業記録が直近60秒以内に作成済みなら新規作成せず既存を返す
    // [No.4] 確認と登録の間に同時に届いた要求が両方とも登録されていたため、NCごとの排他ロック
    //   (トランザクション終了で自動解放)で「重複確認→登録」を直列化する。
    const saved = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${71002}::int, ${ncProgramId}::int)) AS l`;
      const dup = await tx.workRecord.findFirst({
        where: {
          ncProgramId,
          operatorId,
          createdAt:        { gte: new Date(Date.now() - 60 * 1000) },
          setupTimeMin:     dto.setup_time_min     ?? null,
          machiningTimeMin: dto.machining_time_min ?? null,
          cycleTimeSec:     dto.cycle_time_sec     ?? null,
          quantity:         dto.quantity           ?? null,
          note:             dto.note               ?? null,
        },
        orderBy: { id: 'desc' },
      });
      if (dup) return { dup };
 
      const record = await tx.workRecord.create({
        data: {
          ncProgramId,
          operatorId,
          machineId,
          workDate:            (() => { const n = new Date(); const jst = new Date(n.getTime() + 9*60*60*1000); return new Date(`${jst.getUTCFullYear()}-${String(jst.getUTCMonth()+1).padStart(2,'0')}-${String(jst.getUTCDate()).padStart(2,'0')}T00:00:00Z`); })(),
          setupTimeMin:        dto.setup_time_min        ?? null,
          machiningTimeMin:    dto.machining_time_min    ?? null,
          cycleTimeSec:        dto.cycle_time_sec        ?? null,
          quantity:            dto.quantity              ?? null,
          interruptionTimeMin: dto.interruption_time_min ?? null,
          workType:            dto.work_type             ?? null,
          note:                dto.note                  ?? null,
          setupOperatorIds:      dto.setup_operator_ids      ?? [],
          productionOperatorIds: dto.production_operator_ids ?? [],
          ncSetupSheetLogId:     dto.setup_sheet_log_id ?? null,
        },
      });
      return { record };
    });
    if ('dup' in saved && saved.dup) return { id: saved.dup.id, message: '作業記録を登録しました' };
    const record = (saved as any).record;
 
    return {
      id:      record.id,
      message: '作業記録を登録しました',
    };
  }
  /** WR-03: 作業記録 更新 */
  async updateWorkRecord(
    ncProgramId: number,
    recordId: number,
    dto: UpdateWorkRecordDto,
    operatorId: number,
  ) {
    const record = await this.prisma.workRecord.findFirst({
      where: { id: recordId, ncProgramId },
    });
    if (!record) throw new NotFoundException(`work_record id:${recordId} が存在しません`);

    const updated = await this.prisma.workRecord.update({
      where: { id: recordId },
      data: {
        setupTimeMin:        dto.setup_time_min        !== undefined ? dto.setup_time_min        : record.setupTimeMin,
        machiningTimeMin:    dto.machining_time_min    !== undefined ? dto.machining_time_min    : record.machiningTimeMin,
        cycleTimeSec:        dto.cycle_time_sec        !== undefined ? dto.cycle_time_sec        : record.cycleTimeSec,
        quantity:            dto.quantity              !== undefined ? dto.quantity              : record.quantity,
        interruptionTimeMin: dto.interruption_time_min !== undefined ? dto.interruption_time_min : record.interruptionTimeMin,
        workType:            dto.work_type             !== undefined ? dto.work_type             : record.workType,
        note:                dto.note                 !== undefined ? dto.note                  : record.note,
        machineId:           dto.machine_id            !== undefined ? dto.machine_id            : record.machineId,
        // null(画面で全員外した)は空配列にする(MC updateWorkRecordと同じ)
        setupOperatorIds:      dto.setup_operator_ids      !== undefined ? (dto.setup_operator_ids      ?? []) : (record.setupOperatorIds as any ?? []),
        productionOperatorIds: dto.production_operator_ids !== undefined ? (dto.production_operator_ids ?? []) : (record.productionOperatorIds as any ?? []),
      },
    });

    await this.prisma.operationLog.create({
      data: {
        userId:      operatorId,
        ncProgramId,
        actionType:  "EDIT_SAVE",
        metadata:    { action: "update_work_record", recordId },
      },
    });

    return { id: updated.id, message: "作業記録を更新しました" };
  }

  /** WR-04: 作業記録 削除 */
  async deleteWorkRecord(
    ncProgramId: number,
    recordId: number,
    operatorId: number,
  ) {
    const record = await this.prisma.workRecord.findFirst({
      where: { id: recordId, ncProgramId },
    });
    if (!record) throw new NotFoundException(`work_record id:${recordId} が存在しません`);

    await this.prisma.workRecord.delete({ where: { id: recordId } });

    await this.prisma.operationLog.create({
      data: {
        userId:      operatorId,
        ncProgramId,
        actionType:  "EDIT_SAVE",
        metadata:    { action: "delete_work_record", recordId },
      },
    });

    return { message: "作業記録を削除しました" };
  }

  // ── NC-07: 段取シートデータ取得 ─────────────────────────────────
async getPrintData(ncProgramId: number) {
  const nc = await this.prisma.ncProgram.findUnique({
    where: { id: ncProgramId },
    include: {
      part:     true,
      machining: {
        include: {
          machine: true,
          tools:   { orderBy: { sortOrder: 'asc' } },
        },
      },
      registrar: { select: { id: true, name: true } },
      approver:  { select: { id: true, name: true } },
      files: {
        where:   { fileType: 'DRAWING' },
        orderBy: { uploadedAt: 'desc' },
      },
    },
  });
  if (!nc) throw new NotFoundException(`NC_id ${ncProgramId} が存在しません`);
  // [仮登録] 「作業完了（登録）」で確定するまで段取シートは発行させない。
  if (nc.status === 'PROVISIONAL') {
    throw new ForbiddenException('この新規登録はまだ確定していません。「変更・登録」で「作業完了（登録）」を行ってください。');
  }
  // buildSetupSheetHtmlとの互換性のためにフラット展開したオブジェクトを返す
  return {
    ...nc,
    machine:      nc.machining?.machine   ?? null,
    tools:        nc.machining?.tools     ?? [],
    processL:     nc.machining?.processL  ?? null,
    version:      nc.machining?.version   ?? null,
    folderName:   nc.machining?.folderName ?? '',
    fileName:     nc.machining?.fileName  ?? '',
    oNumber:      nc.machining?.oNumber   ?? null,
    clampNote:    nc.machining?.clampNote ?? null,
    clampAllowance: nc.machining?.clampAllowance ?? null,
    machiningTime: nc.machining?.machiningTime ?? null,
    setupTimeRef: nc.machining?.setupTimeRef ?? null,
    processingId: nc.machining?.processingId ?? null,
  };
}

// ── NC-08: 段取シートPDF生成（Puppeteer） ───────────────────────
async generateSetupSheetPdf(
  ncProgramId: number,
  operatorId:  number,
  options:     {
    include_tools?: boolean; include_clamp?: boolean; include_drawings?: boolean;
    is_preview?: boolean; force_watermark?: boolean; is_reference?: boolean;
    sheet_type?: string; quantity?: number; machine_id?: number; purpose?: string;
  },
): Promise<Buffer> {
  const data = await this.getPrintData(ncProgramId);
  const lang: SheetLang = await getSheetLang(this.prisma);   // 言語は画面設定(system_settings.default_language)と共通

  // Puppeteer 動的インポート
  const puppeteer = (await import('puppeteer')).default;
  const browser   = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
  });

  try {
    const page = await browser.newPage();
    // 図は段取シート本文に縮小埋め込み(最大3枚)していたが、全ての図を段取シートの後に
    // 1図1ページで続けて印刷する方式に変更(PDF生成後に appendDrawingPages で追加)
    const drawingBase64s: string[] = [];
    const html = this.buildSetupSheetHtml(data, { ...options, drawingBase64s, lang });
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });

    const pdfUint8 = await page.pdf({
      format:          'A4',
      printBackground: true,
      // [No.83] 余白は左右1cm・上下2cm
      margin: { top: '20mm', bottom: '20mm', left: '10mm', right: '10mm' },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      // [No.87/99] MC 段取シートと同じく左下に「発行: 日時」、右下にページ番号
      footerTemplate: `
        <div style="font-size:9px;width:100%;padding:0 10mm;display:flex;justify-content:space-between;color:#666;font-family:'IPAGothic','IPAPGothic','Noto Sans CJK JP','Noto Sans JP',sans-serif;">
          <span>${ncSheetText(lang, 'issued')}: ${new Date().toLocaleString(lang === 'vi' ? 'vi-VN' : 'ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
          <span><span class="pageNumber"></span> / <span class="totalPages"></span></span>
        </div>`,
    });

    let pdfBuffer = Buffer.from(pdfUint8);

    // ── 「図を含める」: 段取シートの後に全ての図(DRAWING)を続けて印刷 ──
    if (options.include_drawings === true) {
      const drawFiles = await this.prisma.ncFile.findMany({
        where:   { ncProgramId, fileType: 'DRAWING', isDeleted: false },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select:  { filePath: true, mimeType: true, originalName: true },
      });
      if (drawFiles.length > 0) {
        const { PDFDocument } = await import('pdf-lib');
        const doc = await PDFDocument.load(pdfBuffer);
        const added = await appendDrawingPages(doc, drawFiles);
        pdfBuffer = Buffer.from(await doc.save({ useObjectStreams: true }));
        console.log(`[setupsheet] 図を追加 nc_id=${ncProgramId}: ${drawFiles.length}ファイル → ${added}ページ`);
      }
    }

    // SetupSheetLog INSERT（エラーはログのみ）。プレビューの場合はDB記録をスキップする(MC側と同一仕様)。
    if (!(options as any).is_preview) {
      await this.prisma.setupSheetLog.create({
        data: {
          ncProgramId, operatorId,
          version: (data as any)?.machining?.version ?? (data as any)?.version ?? null,
          // 参考資料は回収対象外(旧システムでも参考出力は回収済み扱い)。未回収一覧・段取シートバックに出さない(MCと同じ)
          ...(((options as any).purpose === 'reference' || (options as any).is_reference === true) ? { isReference: true, workCollected: true }
              : (typeof (options as any).is_reference !== 'undefined' ? { isReference: (options as any).is_reference } : {})),
          sheetType:    (options as any).sheet_type    ?? 'NEW',
          quantity:     (options as any).quantity      ?? null,
          machineIdLog: (options as any).machine_id    ?? null,
          purpose:      (options as any).purpose       ?? null,
          printMethod:  (options as any).print_method  ?? null,
        },
      }).catch(e => console.warn('SetupSheetLog insert failed:', e.message));
    }

    return pdfBuffer;
  } finally {
    await browser.close();
  }
}

// ── HTMLテンプレートビルダー ────────────────────────────────────
private buildSetupSheetHtml(data: any, opts: any): string {
  const includeTools    = opts.include_tools    !== false;
  const includeClamp    = opts.include_clamp    !== false;
  const includeDrawings = opts.include_drawings === true;
  const drawingBase64s: string[] = opts.drawingBase64s ?? [];
  const lang: SheetLang = opts.lang === 'vi' ? 'vi' : 'ja';
  const L = (k: string) => ncSheetText(lang, k);
  const E = escHtml;
  // ベトナム語のときだけ Noto Sans(ベトナム語の字形あり・日本語なし)を先頭に置く。日本語の字形は従来どおりIPAゴシックにフォールバック
  const NF  = lang === 'vi' ? '"SheetNotoSans", ' : '';
  const NFC = lang === 'vi' ? notoFontFaceCss() : '';

  const fmtDate = (d: string | null | undefined) => {
    if (!d) return '';
    try { const dt = new Date(d); return `${dt.getFullYear()}/${String(dt.getMonth()+1).padStart(2,'0')}/${String(dt.getDate()).padStart(2,'0')}`; }
    catch { return d; }
  };

  // No = 旧システムのTNo(t3_Tool.No → nc_tools.t_number)。並びは sort_order(旧T_id昇順で採番済み)。
  const toolRows = (includeTools && data.tools && data.tools.length > 0) ? data.tools.map((t: any, i: number) => `
    <tr style="page-break-inside:avoid;">
      <td class="c">${E(t.tNumber || (i + 1))}</td>
      <td>${E(t.processType)}</td>
      <td class="shape">${E(t.chipModel)}</td>
      <td class="holder">${E(t.holderModel)}</td>
      <td class="c">${E(t.noseR)}</td>
      <td>${E(t.note)}</td>
    </tr>`).join('') : `<tr><td colspan="6" class="c" style="color:#aaa;font-size:10.5pt;padding:5px;">${L('noTools')}</td></tr>`;

  const drawingsHtml = (includeDrawings && drawingBase64s.length > 0)
    ? `<div style="margin-top:8px;page-break-inside:avoid;"><div class="sh">${L('drawings')}</div>
       <div style="display:flex;flex-wrap:wrap;gap:8px;">
         ${drawingBase64s.map((src: string, i: number) => `<img src="${src}" alt="${L('drawingN')}${i+1}" style="max-width:49%;height:auto;border:1px solid #ccc;" />`).join('')}
       </div></div>` : '';

  // 旧Accessフォーム(r_NC_Lathe内ラベル32「ﾀｲﾑ」)の実物確認により、
  // 旧ACC_Lathe.Tm(=分)/Ts(=秒)は単一の「タイム」項目であることが確定した。
  // 旧スキーマ設計時は意味未確証としてsetupTimeRefの名前でTsを退避していたが、
  // 値自体は移行時に正しく取り込まれており失われていない。machiningTime(分)と
  // setupTimeRef(秒)を組み合わせて実際の「タイム」を復元する。
  const machM = data.machiningTime ?? 0;
  const machS = data.setupTimeRef ?? 0;
  const machTimeStr = (data.machiningTime != null || data.setupTimeRef != null)
    ? (() => { const t = machM * 60 + machS; return `${Math.floor(t/3600)}h${Math.floor((t%3600)/60)}m${t%60}s`; })() : '—';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8"/>
<style>
  ${NFC}
  * { box-sizing: border-box; margin: 0; padding: 0; }
  /* [バグ修正] Google Fonts(外部ネットワーク)への@importに依存していたため、
     .14(internal)のようにインターネットアクセスが制限された環境でPuppeteerの
     ページ読込がタイムアウトし、段取シート印刷が500エラーになっていた。
     また@import失敗時のフォールバックでOS側の任意のCJKフォント(簡体字系)が
     選ばれ、「フォントが中国語のように見える」問題も併発していた。
     MC側(pdf-lib+fontkit)と同じ、サーバにインストール済みのIPAゴシックを
     第一候補にしたローカルフォントスタックへ変更し、外部依存を排除する。 */
  body { font-family: ${NF}"IPAGothic", "IPAPGothic", "Noto Sans CJK JP", "Noto Sans JP", sans-serif; font-size: 11pt; color: #000; background: #fff; padding: 0; }
  h1.title { font-size: 16pt; font-weight: 700; margin-bottom: 4px; }
  .id-row { font-size: 10pt; color: #444; margin-bottom: 6px; }
  table.info { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
  table.info td { border: 1px solid #999; padding: 3px 6px; font-size: 11pt; vertical-align: middle; }
  table.info td.lbl { background: #e8e8e8; font-weight: 700; width: 80px; white-space: nowrap; }
  table.info td.val { }
  .備考box { background: #f0f0f0; border: 1px solid #ccc; padding: 5px 7px; font-size: 10.5pt;
              white-space: pre-wrap; min-height: 28px; margin-bottom: 4px; }
  table.sign { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
  table.sign td { border: 1px solid #999; padding: 3px 6px; font-size: 10.5pt; }
  table.sign td.lbl { background: #e8e8e8; font-weight: 700; white-space: nowrap; }
  table.work { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
  table.work td { border: 1px solid #999; padding: 4px 6px; font-size: 10.5pt; height: 22px; }
  table.work td.lbl { background: #e8e8e8; font-weight: 700; white-space: nowrap; width: 70px; }
  /* [モノクロ印刷対応] 濃紺(#1e3a5f)は白黒印刷/コピー時にムラや潰れの原因となるため、
     完全な黒系グレースケールに変更する(カラーを一切使わない)。 */
  .sh { font-size: 10.5pt; font-weight: 700; background: #333; color: #fff; padding: 3px 7px; margin-bottom: 1px; }
  table.tools { width: 100%; border-collapse: collapse; }
  table.tools th { background: #333; color: #fff; font-weight: 700; padding: 4px 6px;
                   border: 1px solid #888; font-size: 10.5pt; text-align: left; }
  /* 加工リストは全列(No/加工/ノーズR/備考も)を「0」に点の入らないIPA Pゴシックで印字する */
  table.tools td { border: 1px solid #ccc; padding: 3px 6px; font-size: 10.5pt; vertical-align: top;
                   font-family: ${NF}"IPAPGothic", "IPAGothic", "Noto Sans CJK JP", sans-serif; }
  table.tools tr:nth-child(even) td { background: #f5f5f5; }
  .c { text-align: center; }
  .mono { font-family: 'Courier New', monospace; }
  /* 加工リストの形状(◇△□)とホルダー。従来の 'Courier New', monospace はサーバで等幅の代替フォントになり、
     記号が小さく「0」に点が入って見えていた。日本語フォント(IPA)で記号を大きく・字間を広げて印字する。 */
  table.tools td.shape { font-family: ${NF}"IPAGothic", "IPAPGothic", "Noto Sans CJK JP", sans-serif;
                         font-size: 14pt; letter-spacing: 0.3em; line-height: 1.1; white-space: nowrap; vertical-align: middle; }
  table.tools td.holder { font-family: ${NF}"IPAPGothic", "IPAGothic", "Noto Sans CJK JP", sans-serif;
                          font-size: 11pt; letter-spacing: 0.03em; }
  .foot { margin-top: 8px; padding-top: 4px; border-top: 1px solid #ccc;
          display: flex; justify-content: space-between; font-size: 9pt; color: #666; }
  @media print { body { print-color-adjust: exact; -webkit-print-color-adjust: exact; } }
  .watermark { position: fixed; font-size: 60pt; font-weight: 700; color: rgba(120,120,120,0.30);
               transform: rotate(-35deg); z-index: 999; pointer-events: none; }
  .watermark.w1 { top: 18%; left: 6%; }
  .watermark.w2 { top: 45%; left: 32%; }
  .watermark.w3 { top: 70%; left: 55%; }
</style>
</head>
<body>
  ${(opts.is_preview === true || opts.force_watermark === true) ? `
  <div class="watermark w1">${L('preview')}</div>
  <div class="watermark w2">${L('preview')}</div>
  <div class="watermark w3">${L('preview')}</div>` : ''}
  <!-- タイトル行 -->
  <table style="width:100%;border-collapse:collapse;margin-bottom:6px;">
    <tr>
      <td style="vertical-align:bottom;">
        <h1 class="title">${L('title')}${opts.purpose === 'reference' ? `<span style="display:inline-block;margin-left:12px;padding:1px 8px;border:1.5px solid #000;font-size:13pt;vertical-align:middle;">${L('reference')}</span>` : ''}</h1>
      </td>
      <!-- [No.87/99] 出力日時は MC 段取シートと同じく各ページ左下に「発行: 日時」で印字する(フッター) -->
    </tr>
  </table>

  <!-- ID行 -->
  <!-- [バグ修正] data.idは内部PKであり旧システムのNC_idとは異なる。Web側NcPartHeader.tsxと
       同じ legacyNcId ?? id のフォールバックに統一する。加工idも常にnullのprocessingIdでは
       なく、旧K_id対応のmachiningIdを使う。 -->
  <div class="id-row">
    NC_id <strong>${data.legacyNcId ?? data.id}</strong>
    &nbsp;&nbsp;${L('partId')} <strong>${E(data.part?.partId ?? '—')}</strong>
    &nbsp;&nbsp;${L('machiningId')} <strong>${E(data.machiningId ?? '—')}</strong>
  </div>

  <!-- 部品情報テーブル -->
  <table class="info">
    <tr>
      <td class="lbl">${L('client')}</td>
      <td colspan="3">${E(data.part?.clientName)}</td>
    </tr>
    <tr>
      <td class="lbl">${L('drawingNo')}</td>
      <td>${E(data.part?.drawingNo)}</td>
      <td class="lbl" style="width:70px;">${L('name')}</td>
      <td>${E(data.part?.name)}</td>
    </tr>
    <tr>
      <td class="lbl">${L('mainModel')}</td>
      <td colspan="3">${E(data.part?.mainModel)}</td>
    </tr>
    <tr>
      <td class="lbl">${L('processL')}</td>
      <td style="width:60px;"><strong>${E(data.processL)}</strong></td>
      <td class="lbl">${L('machine')}</td>
      <td>${data.machine ? E(machineLabel(data.machine)) : ''}</td>
    </tr>
    <!-- [No.87/99] 承認ステは MC 段取シートに無いため印字しない(承認者・承認日は下の欄) -->
    <tr>
      <td class="lbl">${L('time')}</td>
      <td colspan="3"><strong>${machTimeStr}</strong></td>
    </tr>
    <tr>
      <td class="lbl">${L('fileName')}</td>
      <td>${E(data.fileName)}</td>
      <td class="lbl">${L('oNumber')}</td>
      <td><strong>${E(data.oNumber)}</strong></td>
    </tr>
    <tr>
      <td class="lbl">${L('folderName')}</td>
      <td colspan="3">${E(data.folderName)}</td>
    </tr>
    <tr>
      <td class="lbl">${L('clampAllow')}</td>
      <td colspan="3">${data.clampAllowance ? `${E(data.clampAllowance)} mm` : ''}</td>
    </tr>
  </table>

  ${includeClamp && data.clampNote ? `
  <!-- 備考 -->
  <div style="margin-bottom:4px;">
    <div class="sh" style="margin-bottom:0;">${L('note')}</div>
    <div class="備考box">${E(data.clampNote ?? '').replace(/\r?\n/g, '<br/>')}</div>
  </div>` : ''}


  ${includeTools ? `
  <!-- 加工リスト -->
  <div class="sh">${L('toolList')}</div>
  <table class="tools">
    <thead>
      <tr>
        <th class="c" style="width:28px;">No</th>
        <th style="width:90px;">${L('colProcess')}</th>
        <th style="width:96px;">${L('colShape')}</th>
        <th>${L('colHolder')}</th>
        <th class="c" style="width:75px;white-space:nowrap;">${L('colNoseR')}</th>
        <th>${L('colNote')}</th>
      </tr>
    </thead>
    <tbody>${toolRows}</tbody>
  </table>` : ''}

  <!-- Ver / 承認者 -->
  <table class="sign">
    <tr>
      <td class="lbl">Ver</td>
      <td style="width:80px;">${E(data.version)}</td>
      <td class="lbl">${L('approver')}</td>
      <td>${E(data.approver?.name)}</td>
      <td class="lbl">${L('approvedAt')}</td>
      <td>${fmtDate(data.approvedAt)}</td>
    </tr>
  </table>

  ${opts.purpose === 'reference' ? '' : `
  <!-- 段取担当 / 量産担当 -->
  <table class="work">
    <tr>
      <td class="lbl">${L('setupOperator')}</td>
      <td style="min-width:100px;">&nbsp;</td>
      <td class="lbl">${L('prodOperator')}</td>
      <td style="min-width:100px;">&nbsp;</td>
      <td class="lbl">${L('qty')}</td>
      <td>&nbsp;</td>
    </tr>
    <tr>
      <td class="lbl">${L('setupTime')}</td>
      <td><span style="color:#aaa;font-size:8pt;">&nbsp;&nbsp;&nbsp;&nbsp;h&nbsp;&nbsp;&nbsp;&nbsp;m</span></td>
      <td class="lbl">${L('prodTime')}</td>
      <td><span style="color:#aaa;font-size:8pt;">&nbsp;&nbsp;&nbsp;&nbsp;h&nbsp;&nbsp;&nbsp;&nbsp;m</span></td>
      <td class="lbl">${L('input')}</td>
      <td>&nbsp;</td>
    </tr>
  </table>

  <!-- 変更届 -->
  <table class="work" style="margin-bottom:4px;">
    <tr>
      <td class="lbl" style="width:60px;">${L('changeNotice')}</td>
      <td>
        ${L('chgSheet')}&nbsp;□&nbsp;&nbsp;
        ${L('chgProgram')}&nbsp;□&nbsp;&nbsp;
        ${L('chgDrawing')}&nbsp;□&nbsp;&nbsp;
        ${L('chgPhoto')}&nbsp;□
      </td>
    </tr>
    <tr>
      <td class="lbl">${L('content')}</td>
      <td>&nbsp;</td>
    </tr>
    <tr>
      <td class="lbl">${L('clampAllow')}</td>
      <td><span style="margin-right:30px;">&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; mm</span>${L('folderName')}&nbsp;&nbsp;&nbsp;${E(data.folderName)}</td>
    </tr>
  </table>`}

  ${drawingsHtml}

  <!-- フッター -->
  <div class="foot">
    <span>${L('footerSystem')}</span>
    <span>${L('footerDrawing')}: ${E(data.part?.drawingNo)} | ${L('footerPart')}: ${E(data.part?.partId)} | NC_id: ${data.legacyNcId ?? data.id}</span>
  </div>
</body>
</html>`;
}

  // ─────────────────────────────────────────────────────────
  // PG ファイル関連  NC-06 / NC-06b
  // ─────────────────────────────────────────────────────────

  /** ファイルパス解決（company_settings.upload_base_path / folderName / fileName） */
  private async resolvePgFilePath(
    nc: { id: number; fileName: string; folderName?: string | null },
  ): Promise<string> {
    const setting = await this.prisma.companySetting.findFirst();
    const base =
      setting?.uploadBasePath ??
      '/home/karkyon/projects/machcore/uploads';
    if (nc.folderName) {
      return path.join(base, '\uff8c\uff9f\uff9b\uff78\uff9e\uff97\uff91', nc.folderName, nc.fileName);
    }
    return path.join(base, 'nc_files', String(nc.id), 'pg', nc.fileName);
  }

  /** NC-06: PGファイル読込（chardet でエンコード自動検出 → UTF-8 変換） */
  async getPgFile(id: number) {
    const ncPg = await this.prisma.ncProgram.findUniqueOrThrow({
      where:  { id },
      include: { machining: { select: { fileName: true, folderName: true } } },
    });
    const nc = { id: ncPg.id, fileName: ncPg.machining?.fileName ?? '', folderName: ncPg.machining?.folderName ?? null };
    const filePath = await this.resolvePgFilePath(nc);

    if (!fs.existsSync(filePath)) {
      throw new NotFoundException(
        `PGファイルが見つかりません: ${nc.fileName}  (確認パス: ${filePath})`,
      );
    }

    const buf = fs.readFileSync(filePath);

    // エンコード検出
    const detected = chardet.detect(buf) ?? 'UTF-8';
    const d = detected.toLowerCase();
    let encoding = 'UTF-8';
    if (d.includes('shift') || d.includes('cp932') || d === 'windows-1252') {
      encoding = 'SJIS';
    } else if (d.includes('euc')) {
      encoding = 'EUC-JP';
    }

    const iconvEnc = encoding === 'SJIS' ? 'CP932' : encoding;
    const content  = iconv.decode(buf, iconvEnc);

    // 改行コード検出
    const lineEnding = content.includes('\r\n')
      ? 'CRLF'
      : content.includes('\r')
      ? 'CR'
      : 'LF';

    return { content, encoding, lineEnding, fileName: nc.fileName };
  }

  /** NC-06b: PGファイル保存（iconv-lite で元エンコードに変換して上書き） */
  async savePgFile(
    id: number,
    content: string,
    encoding = 'UTF-8',
    lineEnding = 'LF',
  ) {
    const ncSavePg = await this.prisma.ncProgram.findUniqueOrThrow({
      where:  { id },
      include: { machining: { select: { fileName: true, folderName: true } } },
    });
    const nc = { id: ncSavePg.id, fileName: ncSavePg.machining?.fileName ?? '', folderName: ncSavePg.machining?.folderName ?? null };
    const filePath = await this.resolvePgFilePath(nc);

    if (!fs.existsSync(filePath)) {
      throw new NotFoundException(`PGファイルが見つかりません: ${nc.fileName}`);
    }

    // 改行コード正規化 → 指定形式に変換
    let text = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (lineEnding === 'CRLF') text = text.replace(/\n/g, '\r\n');
    else if (lineEnding === 'CR')  text = text.replace(/\n/g, '\r');

    // 元エンコードに変換して保存
    const iconvEnc = encoding === 'SJIS' ? 'CP932' : encoding;
    const encoded  = iconv.encode(text, iconvEnc);
    fs.writeFileSync(filePath, encoded);

    return { ok: true };
  }

  /** NC-07: PGファイルダウンロード（バイナリストリーム返却） */
  async downloadPgFile(id: number): Promise<{ buffer: Buffer; fileName: string }> {
    const ncDownPg = await this.prisma.ncProgram.findUniqueOrThrow({
      where:   { id },
      include: { machining: { select: { fileName: true, folderName: true } } },
    });
    const nc = { id: ncDownPg.id, fileName: ncDownPg.machining?.fileName ?? '', folderName: ncDownPg.machining?.folderName ?? null };
    const filePath = await this.resolvePgFilePath(nc);

    if (!fs.existsSync(filePath)) {
      throw new NotFoundException(
        `PGファイルが見つかりません: ${nc.fileName}  (パス: ${filePath})`,
      );
    }

    const buffer = fs.readFileSync(filePath);
    return { buffer, fileName: nc.fileName };
  }



  // ── [v066] ②③ プログラムファイル一覧・個別読み書き(nc_filesテーブル利用) ──
  // 既存のgetPgFile/savePgFile/downloadPgFileは旧resolvePgFilePath方式のまま維持し、
  // こちらはPHASE5で投入済みのnc_filesレコードを直接使う新方式として追加する。
  /** [No.92] NC情報のプログラムファイル。そのNC情報に無いときは、同じ加工ID(K_id)の別のNC情報
   *  (共通部品。新システムで共通登録したNC情報にはファイルが付かない)のファイルを使う。 */
  private async findPgFileRecsNc(ncProgramId: number) {
    const where = { fileType: 'PROGRAM' as any, isDeleted: false };
    const own = await this.prisma.ncFile.findMany({ where: { ...where, ncProgramId }, orderBy: [{ originalName: 'asc' }] });
    if (own.length > 0) return own;
    const prog = await this.prisma.ncProgram.findUnique({ where: { id: ncProgramId }, select: { machiningId: true } });
    if (!prog?.machiningId) return own;
    const shared = await this.prisma.ncFile.findMany({
      where:   { ...where, ncProgram: { machiningId: prog.machiningId } },
      orderBy: [{ originalName: 'asc' }, { id: 'asc' }],
    });
    const seen = new Set<string>();
    return shared.filter(r => (seen.has(r.filePath) ? false : (seen.add(r.filePath), true)));
  }

  async listPgFilesNc(ncProgramId: number) {
    const recs = await this.findPgFileRecsNc(ncProgramId);
    return recs.map(r => ({
      id:            r.id,
      original_name: r.originalName,
      file_path:     r.filePath,
      file_size:     r.fileSize,
      uploaded_at:   r.uploadedAt,
    }));
  }

  async getPgFileContentByIdNc(fileId: number): Promise<{ content: string; original_name: string }> {
    const rec = await this.prisma.ncFile.findFirst({
      where: { id: fileId, fileType: 'PROGRAM' as any, isDeleted: false },
    });
    if (!rec || !fs.existsSync(rec.filePath)) {
      throw new NotFoundException('ファイルが見つかりません');
    }
    const buf = fs.readFileSync(rec.filePath);
    const detected = chardet.detect(buf) ?? 'UTF-8';
    const d = detected.toLowerCase();
    const iconvEnc = (d.includes('shift') || d.includes('cp932')) ? 'CP932' : 'UTF-8';
    const content = iconv.decode(buf, iconvEnc);
    return { content, original_name: rec.originalName };
  }

  async savePgFileContentByIdNc(fileId: number, content: string): Promise<{ message: string }> {
    const rec = await this.prisma.ncFile.findFirst({
      where: { id: fileId, fileType: 'PROGRAM' as any, isDeleted: false },
    });
    if (!rec || !fs.existsSync(rec.filePath)) {
      throw new NotFoundException('ファイルが見つかりません');
    }
    const buf = iconv.encode(content, 'CP932');
    fs.writeFileSync(rec.filePath, buf);
    return { message: '保存しました' };
  }

  // ── [v076] PG→USBチケット発行用のファイル情報取得(listPgFilesNcを利用) ──
  /** UploadAgent連携: USBへPGファイルを書き出す際に渡す情報(MC側getPgFileInfoと完全に同一の
   * 返却形状 { files: [{ name, folderName?, content(base64) }] } にする。
   * [バグ修正] 旧実装は { files: [{id, original_name, file_path}], fileCount } という
   * DBメタデータのみを返しており、file_pathはサーバー(Linux)側の絶対パスのため
   * クライアントPC上で動作するUploadAgent(C#)からは一切アクセスできず、
   * ファイル内容(content)も欠落していたため、USBへの書き出しが常に失敗していた。
   * ファイル内容をbase64エンコードして直接埋め込み、フォルダ単位機械の場合は
   * アップロード時にNcFileへ保存済みのfolderNameをそのまま使う(MC側と同一のフォルダ判定思想)。
   */
  async getPgFileInfoNc(ncProgramId: number): Promise<{ files: Array<{ name: string; folderName?: string; content: string }> } | null> {
    const recs = await this.findPgFileRecsNc(ncProgramId);
    if (recs.length === 0) return null;

    // v094バグ修正: NCにはMC側のような複数ファイルフォルダ構成は存在せず、
    // resolveUploadNamingでisFolderは常にfalseを返す。しかしncFile.folderNameには
    // サーバー内部の保存パス組み立て用の値(NcMachiningDetail.folderName由来)が
    // 常に入るため、これをそのままUploadAgentへ渡すとPG->USB書き出し時に
    // 単体ファイルなのに不要なサブフォルダがUSB側に作られてしまっていた。
    // NCではfolderNameをUploadAgentへ一切渡さない。
    const files: Array<{ name: string; folderName?: string; content: string }> = [];
    for (const rec of recs) {
      if (!fs.existsSync(rec.filePath)) continue;
      const buf = fs.readFileSync(rec.filePath);
      files.push({ name: rec.originalName, content: buf.toString('base64') });
    }
    if (files.length === 0) return null;
    return { files };
  }
}