import {
  Controller, Get, Post, Put, Patch, Delete, Param, Query,
  ParseIntPipe, Body, UseGuards, Req, Res, BadRequestException, UnauthorizedException,
} from "@nestjs/common";
import { Roles } from "../common/decorators/roles.decorator";
import { RolesGuard } from "../common/guards/roles.guard";
import { ProgramSessionGuard } from "../common/guards/program-session.guard";
import { UpdateWorkRecordDto } from "./dto/update-work-record.dto";
import { PrintNcDto } from "./dto/print-nc.dto";
import { SavePgFileDto } from "./dto/save-pg-file.dto";
import type { FastifyReply } from "fastify";
import { AuthGuard } from "@nestjs/passport";
import { NcService } from "./nc.service";
import { OperationLogService } from "../common/operation-log.service";
import { CreateNcDto } from "./dto/create-nc.dto";
import { UpdateNcDto } from "./dto/update-nc.dto";
import { CreateWorkRecordDto } from "./dto/create-work-record.dto";
import { FinalizeNcDto } from "./dto/finalize-nc.dto";
import { SaveNcToolingDto } from "./dto/save-nc-tooling.dto";
import { NcFilesService } from "./nc-files.service";
import { UploadTicketService } from "../mc/upload-ticket.service";
import { RegisterCommonNcPartDto } from "./dto/register-common-nc-part.dto";
import { ApproveNcDto } from "./dto/approve-nc.dto";

@Controller("nc")
export class NcController {
  constructor(
    private readonly nc: NcService,
    private readonly opLog: OperationLogService,
    private readonly ncFiles: NcFilesService,
    private readonly tickets: UploadTicketService,
  ) {}

  @Get("search")
  search(
    @Query("key") key: string,
    @Query("q") q: string,
    @Query("limit") limit: string,
    @Query("offset") offset: string,
    @Query("client_name") clientName: string,
    @Query("machine_id") machineId: string,
    @Query("machine_code") machineCode: string,
  ) {
    const mid = machineId ? parseInt(machineId) : NaN;
    return this.nc.search(key, q, parseInt(limit) || 50, parseInt(offset) || 0, clientName,
      isNaN(mid) ? undefined : mid, machineCode || undefined);
  }

  // ══════════════════════════════════════════
  // [新規登録フロー実装] 部品マスタ直接検索 (MC側 GET /mc/parts-search と同方式)
  // ══════════════════════════════════════════
  @Get("parts-search")
  searchPartsNc(
    @Query("key") key: string,
    @Query("q") q: string,
    @Query("limit") limit: string,
    @Query("offset") offset: string,
  ) {
    return this.nc.searchParts(key, q, parseInt(limit) || 50, parseInt(offset) || 0);
  }

  // ══════════════════════════════════════════
  // [新規登録フロー実装] 次のK_id(加工ID)候補プレビュー (MC側 GET /mc/next-machining-id と同方式)
  // ══════════════════════════════════════════
  @Get("next-machining-id")
  nextMachiningIdNc() {
    return this.nc.nextMachiningId();
  }

  // [v087] 共通部品(MC側 common-group/common-parts と同等機能のNC版)
  // ── 共通加工グループ ────────────────────────
  @Get("common-group/:machining_id")
  commonGroupNc(@Param("machining_id", ParseIntPipe) machiningId: number) {
    return this.nc.getCommonGroup(machiningId);
  }

  // ── 共通部品検索 ─────────────────────────────
  @Get("common-parts/search")
  searchCommonPartsNc(
    @Query("drawing_no")   drawingNo?:    string,
    @Query("name")         name?:         string,
    @Query("main_model")   mainModel?:    string,
    @Query("client_id")    clientId?:     string,
    @Query("part_id")      partIdStr?:    string,
    @Query("nc_id")        ncIdQ?:        string,
    @Query("machining_id") machiningIdQ?: string,
    @Query("page")         page?:         string,
    @Query("limit")        limit?:        string,
  ) {
    return this.nc.searchCommonParts({
      drawing_no:   drawingNo   || undefined,
      name:         name        || undefined,
      main_model:   mainModel   || undefined,
      client_id:    clientId    ? parseInt(clientId)    : undefined,
      part_id_str:  partIdStr   || undefined,
      nc_id:        ncIdQ       ? parseInt(ncIdQ)        : undefined,
      machining_id: machiningIdQ? parseInt(machiningIdQ): undefined,
      page:         page        ? parseInt(page)        : 1,
      limit:        limit       ? parseInt(limit)       : 50,
    });
  }

  // ── 共通部品登録（供用） ─────────────────────
  @UseGuards(AuthGuard("jwt"), RolesGuard)
  @Roles("OPERATOR", "ADMIN")
  @Post("common-parts/register")
  registerCommonPartNc(@Body() dto: RegisterCommonNcPartDto, @Req() req: any) {
    return this.nc.registerCommonPart({
      target_part_id:      dto.target_part_id,
      source_machining_id: dto.source_machining_id,
      note:                dto.note,
    }, req.user.id);
  }

  // ── 共通部品登録解除 ─────────────────────────
  @UseGuards(AuthGuard("jwt"), RolesGuard)
  @Roles("OPERATOR", "ADMIN")
  @Delete("common-parts/:nc_program_id")
  unregisterCommonPartNc(
    @Param("nc_program_id", ParseIntPipe) ncProgramId: number,
    @Req() req: any,
  ) {
    return this.nc.unregisterCommonPart(ncProgramId, req.user.id);
  }

  @Get("client-names")
  async clientNames() {
    const rows = await this.nc.getClientNames();
    return rows;
  }

  @Get("recent")
  recent() { return this.nc.recent(); }

  /** 同部品の工程一覧 */
  @Get("by-part/:part_db_id")
  byPart(@Param("part_db_id", ParseIntPipe) partDbId: number) {
    return this.nc.byPart(partDbId);
  }

  @Get(":nc_id/change-history")
  changeHistory(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.changeHistory(id);
  }

  @Get(":nc_id/setup-sheet-logs")
  setupSheetLogs(
    @Param("nc_id", ParseIntPipe) id: number,
    @Query("uncollected") uncollected?: string,
  ) {
    return this.nc.setupSheetLogs(id, uncollected === "1" || uncollected === "true");
  }

  /** 段取シート回収完了（work_collected=true） */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Put(":nc_id/setup-sheet-logs/:log_id/collect")
  async collectSetupSheet(
    @Param("nc_id", ParseIntPipe) ncId: number,
    @Param("log_id", ParseIntPipe) logId: number,
  ) {
    return this.nc.collectSetupSheet(logId);
  }

  /** 段取シートバック: legacy_nc_id で未回収シート検索 */
  @Get("uncollected-by-legacy/:legacy_ncid")
  uncollectedByLegacy(@Param("legacy_ncid", ParseIntPipe) legacyNcId: number) {
    return this.nc.uncollectedByLegacy(legacyNcId);
  }

  /** 保存済み段取シートPDF取得（ログIDで原本を返す） */
  @Get("setup-sheet-logs/:log_id/pdf")
  async getSetupSheetPdf(
    @Param("log_id", ParseIntPipe) logId: number,
    @Res() reply: FastifyReply,
  ) {
    const { buffer, fileName } = await this.nc.getSetupSheetPdf(logId);
    reply.header("Content-Type",        "application/pdf");
    reply.header("Content-Disposition", `inline; filename="${fileName}"`);
    reply.header("Content-Length",      String(buffer.length));
    return reply.send(buffer);
  }

  @Get(":nc_id/work-records")
  workRecords(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.workRecords(id);
  }

  /** 操作ログ一覧 */
  @Get(":nc_id/operation-logs")
  operationLogs(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.operationLogs(id);
  }

  /** FIL-01: ファイル一覧 */
  @Get(":nc_id/files")
  listFiles(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.listFiles(id);
  }

  // ── Ridoc図面プロキシ（TN=サムネ / ORG=原寸）MC側と同方式 ──
  @Get(":nc_id/drawing-image")
  async drawingImage(
    @Param("nc_id", ParseIntPipe) ncId: number,
    @Query("imgType") imgType: string = "TN",
    @Res() reply: FastifyReply,
    @Query("index") indexStr?: string,
  ) {
    if (imgType !== "TN" && imgType !== "ORG") {
      reply.status(400).send({ error: "imgType は TN または ORG を指定してください" });
      return;
    }
    const prog = await this.nc.findPartDrawingNo(ncId);
    if (!prog) { reply.status(404).send({ error: "NC レコードが見つかりません" }); return; }
    if (!prog.drawingNo) { reply.status(404).send({ error: "図面番号が登録されていません" }); return; }
    const ridocUrl = process.env.RIDOC_API_URL;
    if (!ridocUrl) { reply.status(503).send({ error: "RIDOC_API_URL が設定されていません" }); return; }
    // index 指定: 文書名一致の複数登録図面のうち index 番目（RidocImageAPI /v1/DrawingImages）
    const index = indexStr !== undefined && indexStr !== "" ? Number(indexStr) : null;
    if (index !== null && (!Number.isInteger(index) || index < 0)) {
      reply.status(400).send({ error: "index は 0 以上の整数を指定してください" });
      return;
    }
    const url = index === null
      ? `${ridocUrl}/v1/DrawingImage?docId=${encodeURIComponent(prog.drawingNo)}&imgType=${imgType}`
      : `${ridocUrl}/v1/DrawingImages?docId=${encodeURIComponent(prog.drawingNo)}&imgType=${imgType}&index=${index}`;
    try {
      const upstream = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!upstream.ok) { reply.status(upstream.status).send(await upstream.text()); return; }
      const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (["image/tiff", "image/tif", "image/bmp", "application/octet-stream"].includes(contentType)) {
        const sharp = (await import("sharp")).default;
        const jpeg = await sharp(buf).jpeg({ quality: 90 }).toBuffer();
        reply.header("Content-Type", "image/jpeg");
        reply.header("Cache-Control", "public, max-age=3600");
        return reply.send(jpeg);
      }
      reply.header("Content-Type", contentType);
      reply.header("Cache-Control", "public, max-age=3600");
      return reply.send(buf);
    } catch (e) {
      reply.status(502).send({ error: "RidocImageAPI への接続に失敗しました" });
    }
  }

  // ── Ridoc図面 候補一覧（文書名が図面番号と一致する登録図面すべて）──
  @Get(":nc_id/drawing-images")
  async drawingImages(
    @Param("nc_id", ParseIntPipe) ncId: number,
    @Res() reply: FastifyReply,
  ) {
    const prog = await this.nc.findPartDrawingNo(ncId);
    if (!prog) { reply.status(404).send({ error: "NC レコードが見つかりません" }); return; }
    if (!prog.drawingNo) { reply.status(404).send({ error: "図面番号が登録されていません" }); return; }
    const ridocUrl = process.env.RIDOC_API_URL;
    if (!ridocUrl) { reply.status(503).send({ error: "RIDOC_API_URL が設定されていません" }); return; }
    const url = `${ridocUrl}/v1/DrawingImages/search?docId=${encodeURIComponent(prog.drawingNo)}`;
    try {
      const upstream = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!upstream.ok) { reply.status(upstream.status).send(await upstream.text()); return; }
      const body: any = await upstream.json();
      const candidates = Array.isArray(body?.candidates) ? body.candidates : [];
      reply.header("Cache-Control", "no-store");
      return reply.send({
        drawingNo: prog.drawingNo,
        totalCount: candidates.length,
        keywordHitCount: typeof body?.keywordHitCount === "number" ? body.keywordHitCount : null,
        candidates: candidates.map((c: any) => ({
          index: Number(c?.index ?? 0),
          name: String(c?.name ?? ""),
          extension: String(c?.extension ?? ""),
          size: Number(c?.size ?? 0),
        })),
      });
    } catch (e) {
      reply.status(502).send({ error: "RidocImageAPI への接続に失敗しました" });
    }
  }

  // ── UploadAgent連携: ワンタイムアップロードチケット発行（MC側と同方式） ──
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN")
  @Post(":nc_id/files/upload-ticket")
  async issueUploadTicket(
    @Param("nc_id", ParseIntPipe) ncId: number,
    @Body() body: { file_type?: "PHOTO" | "DRAWING" | "PROGRAM"; replace_file_id?: number },
    @Req() req: any,
  ) {
    // ★USB自動アップロード対応(MC側と同方式): PROGRAM種別の場合のみ、機械マスタ
    //   (Machine.pgIsFolder)に基づく権威的なファイル名/フォルダ名をここで解決し、
    //   レスポンスに含める。UploadAgent側はこの名前でUSB取込元フォルダ内の実在確認
    //   のみを行い、OSのファイル/フォルダ選択ダイアログは表示しない。
    let expectedFileName: string | null = null;
    let expectedFolderName: string | null = null;
    let isFolderTarget = false;
    if (body.file_type === "PROGRAM") {
      const detail = await this.nc.findOne(ncId);
      const machiningId = (detail as any)?.machiningId;
      if (!machiningId) throw new BadRequestException("machiningId が取得できません");
      const naming = await this.ncFiles.getExpectedUploadTarget(machiningId);
      isFolderTarget = naming.isFolder;
      expectedFileName = naming.isFolder ? null : naming.fileName;
      expectedFolderName = naming.isFolder ? naming.folderName : null;
    }

    const ticket = this.tickets.issue({
      mcId: ncId,
      machiningId: ncId,
      userId: req.user.id,
      fileType: body.file_type,
      replaceFileId: body.replace_file_id,
      isFolderUpload: isFolderTarget,
      system: "NC",
    });
    return {
      ticket: ticket.ticket, expires_in_sec: 60, nc_id: ncId, upload_path: "/api/nc/files/upload-by-ticket",
      expected_file_name: expectedFileName, expected_folder_name: expectedFolderName, is_folder: isFolderTarget,
    };
  }

  // ── UploadAgent連携: チケット式アップロード受理（MC側と同方式） ──
  @Post("files/upload-by-ticket")
  async uploadByTicket(@Req() req: any) {
    let fileBuffer:  Buffer | null = null;
    let fileFilename = "";
    let fileMimetype = "application/octet-stream";
    let ticketId     = "";
    let folderNameField = "";

    for await (const part of req.parts()) {
      if ("file" in part && (part as any).file) {
        const chunks: Buffer[] = [];
        for await (const chunk of (part as any).file) chunks.push(chunk as Buffer);
        fileBuffer  = Buffer.concat(chunks);
        fileFilename = (part as any).filename ?? "";
        fileMimetype = (part as any).mimetype ?? "application/octet-stream";
      } else if ((part as any).fieldname === "ticket") {
        ticketId = (part as any).value ?? "";
      } else if ((part as any).fieldname === "folder_name") {
        folderNameField = (part as any).value ?? "";
      }
    }

    if (!fileBuffer) throw new BadRequestException("ファイルがありません");
    if (!ticketId)   throw new BadRequestException("ticket が必要です");

    const payload = this.tickets.consume(ticketId);
    if (!payload || payload.system !== "NC") throw new UnauthorizedException("チケットが無効、または期限切れです");

    // ★重複登録バグ防止(MC側と同方式): PROGRAM種別のアップロードでは、このチケットで
    //   まだ既存ファイルのpurgeを行っていない場合のみpurgeExisting=trueを渡す。
    //   フォルダアップロード用チケットは同一チケットを使い回して複数ファイルを順次
    //   アップロードするため、1回目でpurgeした後は2回目以降purgeしない。
    const isFolderUpload = payload.isFolderUpload === true;
    const purgeExisting  = payload.fileType === "PROGRAM" && !payload.programPurged;

    const result = await this.ncFiles.upload(
      payload.mcId, payload.userId,
      { filename: fileFilename, mimetype: fileMimetype, data: fileBuffer },
      payload.fileType as any,
      isFolderUpload,
      folderNameField || undefined,
      purgeExisting,
    );

    if (purgeExisting) payload.programPurged = true;

    return { ...result, nc_id: payload.mcId, mode: "create" };
  }


  /** WR-単件: 作業記録1件取得（編集モード用） */
  @Get(":nc_id/work-records/:record_id")
  findWorkRecord(
    @Param("nc_id",     ParseIntPipe) ncId:     number,
    @Param("record_id", ParseIntPipe) recordId: number,
  ) {
    return this.nc.findWorkRecord(ncId, recordId);
  }

  /** WR-02: 作業記録 新規登録 */
  @UseGuards(AuthGuard("jwt"), RolesGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Post(":nc_id/work-records")
  createWorkRecord(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: CreateWorkRecordDto,
    @Req() req: any,
  ) {
    return this.nc.createWorkRecord(id, dto, req.user.id);
  }

    /** WR-03: 作業記録 更新 */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Put(":nc_id/work-records/:record_id")
  updateWorkRecord(
    @Param("nc_id", ParseIntPipe) ncId: number,
    @Param("record_id", ParseIntPipe) recordId: number,
    @Body() dto: UpdateWorkRecordDto,
    @Req() req: any,
  ) {
    return this.nc.updateWorkRecord(ncId, recordId, dto, req.user.id);
  }

  /** WR-04: 作業記録 削除 */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN")
  @Delete(":nc_id/work-records/:record_id")
  deleteWorkRecord(
    @Param("nc_id", ParseIntPipe) ncId: number,
    @Param("record_id", ParseIntPipe) recordId: number,
    @Req() req: any,
  ) {
    return this.nc.deleteWorkRecord(ncId, recordId, req.user.id);
  }

  @Get(":nc_id")
  findOne(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.findOne(id);
  }

  /** NC-04: 新規登録 */
  @UseGuards(AuthGuard("jwt"), RolesGuard)
  @Roles("OPERATOR", "ADMIN")
  @Post()
  create(@Body() dto: CreateNcDto, @Req() req: any) {
    return this.nc.create(dto, req.user.id);
  }

  /** [仮登録破棄] 「作業完了（登録）」を経ずに新規登録(仮登録)画面を離脱した際に、
   *  未確定(PROVISIONAL)の登録を破棄し採番したK_idを解放する。
   *  [FIX] 「変更・登録」タブでの認証(パスワード入力)を行う前に離脱するケースが
   *  あるため、あえて認証不要とする(nc.service.ts側でPROVISIONAL状態のものしか
   *  削除できない安全策があるため、認証なしで公開しても実害がない)。 */
  @Delete(":nc_id/abandon-provisional")
  abandonProvisional(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.abandonProvisional(id);
  }

  /** NC-05: 更新 */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN")
  @Put(":nc_id")
  update(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: UpdateNcDto,
    @Req() req: any,
  ) {
    this.opLog.log({
      actionType:  'EDIT_SAVE',
      userId:      req.user?.sub,
      ncProgramId: id,
      sessionId:   req.user?.session_id,
      ipAddress:   req.ip,
      metadata:    { target: 'nc_data' },
    });
    return this.nc.update(id, dto, req.user.id);
  }

  /** NC-05b: 終了確認（バージョンインクリ + 変更履歴登録） */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN")
  @Post(":nc_id/finalize")
  finalize(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: FinalizeNcDto,
    @Req() req: any,
  ) {
    return this.nc.finalize(id, dto.change_type, dto.change_detail, req.user.id);
  }

  /** NC-05c: 変更キャンセル（CHANGING → 前の状態に戻す） */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN")
  @Patch(":nc_id/revert")
  revert(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.revert(id);
  }

  /** NC-06: 承認
   * [v094] MC同様、編集セッションと切り離し承認者本人のID+パスワードをその場で検証する。 */
  @Post(":nc_id/approve")
  approve(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: ApproveNcDto,
  ) {
    return this.nc.approve(id, dto.operator_id, dto.password);
  }

  // ── ツーリング ──────────────────────────────
  @Get(":nc_id/tooling")
  getTooling(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.getTooling(id);
  }

  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN")
  @Put(":nc_id/tooling")
  saveTooling(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: SaveNcToolingDto,
    @Req() req: any,
  ) {
    return this.nc.saveTooling(id, dto, req.user.id);
  }

  /** NC-07: 段取シートデータ取得（認証不要） */
  @Get(":nc_id/print-data")
  getPrintData(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.getPrintData(id);
  }

  /** NC-08b: ダイレクト印刷（JWT必須） */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Post(":nc_id/direct-print")
  async directPrint(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: PrintNcDto,
    @Req() req: any,
  ) {
    const r = await this.nc.directPrint(id, req.user.id, dto);
    this.opLog.log({ actionType: 'SETUP_PRINT', userId: req.user?.id, ncProgramId: id, sessionId: req.user?.session_id,
      ipAddress: req.ip, metadata: { print_method: r.print_method, sheet_type: 'NEW' } });
    return r;
  }

  /** NC-08: 段取シートPDF生成（ブラウザプレビュー、新規・JWT必須） */
  //  [v113] MC側と同一パターン: ブラウザプレビューは常に透かし入り・DB記録なしとする
  //  (is_preview常時true。クライアント指定値は信用せずサーバー側で強制する)。
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Post(":nc_id/print")
  async generatePrint(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: PrintNcDto,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    const pdf = await this.nc.generateSetupSheetPdf(id, req.user.id, { ...dto, is_preview: true, sheet_type: 'NEW' } as any);
    this.opLog.log({
      actionType:  'SETUP_PRINT',
      userId:      req.user?.sub,
      ncProgramId: id,
      sessionId:   req.user?.session_id,
      ipAddress:   req.ip,
    });
    reply.header("Content-Type",        "application/pdf");
    reply.header("Content-Disposition", `inline; filename="setup-sheet-${id}.pdf"`);
    reply.header("Content-Length",      String(pdf.length));
    return reply.send(pdf);
  }

  /** NC-08b: リピート段取シートPDF（プレビュー、JWT必須） — MC側repeat-printと同一パターン */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Post(":nc_id/repeat-print")
  async repeatPrint(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: PrintNcDto,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    // [バグ修正] プレビュー(単にPDFイメージを表示するだけで、プリンタへの本番出力ではない)は
    // 未回収段取シートの履歴として残してはならない。is_preview:true でDB記録をスキップする
    // (実際にプリンタへ出力する repeat-direct-print だけが履歴に残る。MC側と同一パターン)。
    // force_watermarkで透かしだけは常に描画する。
    const opts = { ...dto, is_preview: true, force_watermark: true, sheet_type: 'REPEAT' };
    const pdf = await this.nc.generateSetupSheetPdf(id, req.user.id, opts as any);
    reply.header("Content-Type",        "application/pdf");
    reply.header("Content-Disposition", `inline; filename="nc-repeat-sheet-${id}.pdf"`);
    reply.header("Content-Length",      String(pdf.length));
    return reply.send(pdf);
  }

  /** NC-08c: リピート段取シート ダイレクト印刷（JWT必須） */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Post(":nc_id/repeat-direct-print")
  async repeatDirectPrint(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: PrintNcDto,
    @Req() req: any,
  ) {
    const r = await this.nc.directPrint(id, req.user.id, { ...dto, sheet_type: 'REPEAT' } as any);
    this.opLog.log({ actionType: 'SETUP_PRINT', userId: req.user?.id, ncProgramId: id, sessionId: req.user?.session_id,
      ipAddress: req.ip, metadata: { print_method: r.print_method, sheet_type: 'REPEAT' } });
    return r;
  }

  /** NC-06: PGファイル読込（JWT必須） */
  @UseGuards(AuthGuard("jwt"), ProgramSessionGuard)
  @Get(":nc_id/pg-file")
  getPgFile(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.getPgFile(id);
  }

  /** [No.92] 参照専用: nc_files にプログラムが無いとき、ファイル名から従来の格納先を読む(書き込みなし)。
   *  無ければ 404 とその理由(ファイル名・確認したパス)を返し、PGビューアに表示する */
  @Get(":nc_id/pg-file-view")
  getPgFileView(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.getPgFile(id);
  }

  /** [v066] プログラムファイル一覧(nc_filesベース) */
  @Get(":nc_id/pg-files-list")
  listPgFilesNc(@Param("nc_id", ParseIntPipe) id: number) {
    return this.nc.listPgFilesNc(id);
  }

  /** [v076] UploadAgent連携: PG→USB専用チケット発行(MC側と同方式) */
  @UseGuards(AuthGuard("jwt"), RolesGuard, ProgramSessionGuard)
  @Roles("OPERATOR", "ADMIN", "TRAINEE")
  @Post(":nc_id/pg-to-usb-ticket")
  async issuePgToUsbTicketNc(
    @Param("nc_id", ParseIntPipe) ncId: number,
    @Req() req: any,
  ) {
    const info = await this.nc.getPgFileInfoNc(ncId);
    if (!info || !info.files || info.files.length === 0) {
      throw new BadRequestException("プログラムファイルが登録されていません");
    }
    const ticket = this.tickets.issue({
      mcId: ncId,
      machiningId: ncId,
      userId: req.user.id,
      isPgToUsb: true,
      system: "NC",
    });
    return { ticket: ticket.ticket, expires_in_sec: 60, nc_id: ncId };
  }

  /** [v076] UploadAgent連携: PG→USB専用 ファイル情報取得(チケット認証・NC) */
  @Get("files/pg-info-by-ticket")
  async getPgInfoByTicketNc(@Query("ticket") ticketId: string) {
    if (!ticketId) throw new BadRequestException("ticket が必要です");
    const payload = this.tickets.peek(ticketId);
    if (!payload || !payload.isPgToUsb) {
      throw new UnauthorizedException("チケットが無効、または期限切れです");
    }
    const info = await this.nc.getPgFileInfoNc(payload.mcId);
    return { ...info, nc_id: payload.mcId };
  }

  /** [v076] UploadAgent連携: PG→USB完了通知(チケット破棄・NC) */
  @Post("files/pg-to-usb-complete")
  async completePgToUsbNc(@Body() body: { ticket: string }) {
    if (!body?.ticket) throw new BadRequestException("ticket が必要です");
    this.tickets.invalidate(body.ticket);
    return { ok: true };
  }

  /** [v066] 個別プログラムファイルの内容取得(nc_filesベース) */
  @Get(":nc_id/pg-files/:file_id/content")
  getPgFileContentByIdNc(@Param("file_id", ParseIntPipe) fileId: number) {
    return this.nc.getPgFileContentByIdNc(fileId);
  }

  /** [v066] 個別プログラムファイルへの保存(nc_filesベース) */
  @UseGuards(AuthGuard("jwt"), ProgramSessionGuard)
  @Put(":nc_id/pg-files/:file_id/content")
  savePgFileContentByIdNc(
    @Param("file_id", ParseIntPipe) fileId: number,
    @Body() body: { content: string },
  ) {
    return this.nc.savePgFileContentByIdNc(fileId, body.content);
  }

  /** NC-06b: PGファイル保存（JWT必須） */
  @UseGuards(AuthGuard("jwt"), ProgramSessionGuard)
  @Put(":nc_id/pg-file")
  async savePgFile(
    @Param("nc_id", ParseIntPipe) id: number,
    @Body() dto: SavePgFileDto,
    @Req() req: any,
  ) {
    const result = await this.nc.savePgFile(id, dto.content, dto.encoding, dto.lineEnding);
    this.opLog.log({
      actionType:  'EDIT_SAVE',
      userId:      req.user?.sub,
      ncProgramId: id,
      sessionId:   req.user?.session_id,
      ipAddress:   req.ip,
      metadata:    { target: 'pg_file', encoding: dto.encoding },
    });
    return result;
  }

  /** NC-07: PGファイルダウンロード（JWT必須） */
  @UseGuards(AuthGuard("jwt"), ProgramSessionGuard)
  @Get(":nc_id/download")
  async downloadPgFile(
    @Param("nc_id", ParseIntPipe) id: number,
    @Req() req: any,
    @Res() reply: FastifyReply,
  ) {
    const { buffer, fileName } = await this.nc.downloadPgFile(id);
    this.opLog.log({
      actionType:  'USB_DOWNLOAD',
      userId:      req.user?.sub,
      ncProgramId: id,
      sessionId:   req.user?.session_id,
      ipAddress:   req.ip,
      metadata:    { fileName },
    });
    reply.header("Content-Type",        "application/octet-stream");
    reply.header("Content-Disposition", `attachment; filename="${encodeURIComponent(fileName)}"`);
    reply.header("Content-Length",      String(buffer.length));
    return reply.send(buffer);
  }


}