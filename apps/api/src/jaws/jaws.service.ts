import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OperationLogService } from '../common/operation-log.service';

/**
 * NAMA-TUME(生爪・治具) 旧ACCESS NAMA-TUME.mdb の移植
 *   kind=NT: T-NT_ID / T-JAW_ID / T-USE_ID
 *   kind=J : T-J_ID  / T-J_JAW_ID / T-J_USE_ID
 */
export type JawKind = 'NT' | 'J';
export const JAW_STATUS = ['A', 'D', 'M'] as const;

export type SaveRow = {
  jawId?: number | null;   // 既存行の JAW_ID。新規行は null
  del?: boolean;           // 削除
  dia?: number | null;
  depth?: number | null;
  io?: boolean;
  remarks?: string | null;
  uses?: number[];         // この JAW_ID を使う K_ID (NT のみ)
};
export type SaveBody = {
  no?: number;             // 新規時の NT_ID / J_ID
  chuck?: string | null;
  address?: number | null;
  status?: string;
  rows?: SaveRow[];
  juses?: number[];        // J_ID を使う K_ID (J のみ)
};

const toKind = (k: string): JawKind => {
  const u = String(k ?? '').toUpperCase();
  if (u !== 'NT' && u !== 'J') throw new BadRequestException('kind は NT か J です');
  return u as JawKind;
};
const numOrNull = (v: unknown): number | null => {
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new BadRequestException(`数値ではありません: ${String(v)}`);
  return n;
};
const intList = (v: unknown): number[] => {
  if (!Array.isArray(v)) return [];
  const out: number[] = [];
  for (const x of v) {
    const n = Number(x);
    if (!Number.isInteger(n) || n <= 0) throw new BadRequestException(`K_ID が不正です: ${String(x)}`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
};

@Injectable()
export class JawsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opLog: OperationLogService,
  ) {}

  kind(k: string) { return toKind(k); }

  /** 一覧(検索は画面側で行う。NT 約1,300件・J 約300件と小さいため全件を返す) */
  async list(kindStr: string) {
    const kind = toKind(kindStr);
    const [sets, steps, uses] = await Promise.all([
      this.prisma.mcJawSet.findMany({ where: { kind }, orderBy: { no: 'asc' } }),
      this.prisma.mcJawStep.findMany({ where: { kind, setId: { not: null } }, orderBy: { jawId: 'asc' } }),
      this.prisma.mcJawUsage.findMany({ where: { kind }, orderBy: [{ kId: 'asc' }], include: { step: { select: { jawId: true } } } }),
    ]);
    const noOf = new Map(sets.map(s => [s.id, s.no]));
    return {
      kind,
      // [NT_ID, CHUCK, ADDRESS, 状態]
      sets: sets.map(s => [s.no, s.chuck, s.address, s.status]),
      // [JAW_ID, NT_ID, DIA, DEPTH, IO(0/1), REMARKS]
      steps: steps.map(t => [t.jawId, noOf.get(t.setId!) ?? null, t.dia, t.depth, t.io ? 1 : 0, t.remarks ?? '']),
      // [NT_ID, K_ID, JAW_ID]
      uses: uses.map(u => [noOf.get(u.setId) ?? null, u.kId, u.step?.jawId ?? null]),
      maxJawId: (await this.prisma.mcJawStep.aggregate({ where: { kind }, _max: { jawId: true } }))._max.jawId ?? 0,
    };
  }

  /** 加工ID(K_ID) → 図番・部品名・工程・機械・MC詳細へのリンク先 */
  async machiningInfo(kIds: number[]) {
    const ids = [...new Set(kIds)].filter(n => Number.isInteger(n));
    if (!ids.length) return {};
    const progs = await this.prisma.mcProgram.findMany({
      where: { machiningId: { in: ids } },
      orderBy: { id: 'asc' },
      include: {
        part: { select: { drawingNo: true, name: true } },
        machining: { select: { mcProcessNo: true, machine: { select: { machineCode: true, machineName: true } } } },
      },
    });
    const out: Record<number, any> = {};
    for (const p of progs) {
      if (out[p.machiningId]) continue;
      out[p.machiningId] = {
        mc_id: p.id,
        drawing_no: p.part?.drawingNo ?? null,
        part_name: p.part?.name ?? null,
        process_no: p.machining?.mcProcessNo ?? null,
        machine_code: p.machining?.machine?.machineCode ?? null,
        machine_name: p.machining?.machine?.machineName ?? null,
      };
    }
    return out;
  }

  /** 1件の詳細(加工IDの結合表示付き) */
  async detail(kindStr: string, no: number) {
    const kind = toKind(kindStr);
    const set = await this.prisma.mcJawSet.findUnique({
      where: { kind_no: { kind, no } },
      include: {
        steps: { orderBy: { jawId: 'asc' } },
        usages: { orderBy: { kId: 'asc' }, include: { step: { select: { jawId: true } } } },
      },
    });
    if (!set) throw new NotFoundException(`${kind === 'NT' ? 'NT_ID' : 'J_ID'} ${no} はありません`);
    const info = await this.machiningInfo(set.usages.map(u => u.kId));
    return {
      kind, no: set.no, chuck: set.chuck, address: set.address, status: set.status,
      status_reason: set.statusReason, status_note: set.statusNote, updated_at: set.updatedAt,
      steps: set.steps.map(t => ({ jaw_id: t.jawId, dia: t.dia, depth: t.depth, io: t.io, remarks: t.remarks ?? '' })),
      uses: set.usages.map(u => ({ k_id: u.kId, jaw_id: u.step?.jawId ?? null, mc: info[u.kId] ?? null })),
    };
  }

  /** 加工ID(K_ID) を登録している NT_ID / J_ID (MC詳細のカード・MC変更・登録の選択済み表示) */
  async byK(k: number) {
    const uses = await this.prisma.mcJawUsage.findMany({
      where: { kId: k },
      orderBy: [{ id: 'asc' }],
      include: { set: true, step: true },
    });
    return uses.map(u => ({
      kind: u.kind, no: u.set.no, chuck: u.set.chuck, address: u.set.address, status: u.set.status,
      jaw_id: u.step?.jawId ?? null, dia: u.step?.dia ?? null, depth: u.step?.depth ?? null,
      io: u.step?.io ?? null, remarks: u.step?.remarks ?? null,
    }));
  }

  /**
   * 必須チェック。旧ACCESSのデータは J(治具)の CHUCK・DIA がほぼ空欄、NT にも空欄が少しあるため、
   * NT の新規・元々値があった項目だけを必須にする(J は必須なし)。
   */
  private validateHeader(kind: JawKind, body: SaveBody, existingChuck?: string | null) {
    const chuck = body.chuck == null ? '' : String(body.chuck).trim();
    const chuckRequired = kind === 'NT' && (existingChuck === undefined || existingChuck != null);
    if (!chuck && chuckRequired) throw new BadRequestException('CHUCK を選んでください');
    if (chuck.length > 10) throw new BadRequestException('CHUCK が長すぎます');
    const status = body.status ?? 'A';
    if (!(JAW_STATUS as readonly string[]).includes(status)) throw new BadRequestException('状態が不正です');
    const address = numOrNull(body.address);
    if (address != null && !Number.isInteger(address)) throw new BadRequestException('ADDRESS は整数で入力してください');
    return { chuck: chuck || null, status, address };
  }

  private validateRows(kind: JawKind, rows: SaveRow[], existingDia?: Map<number, number | null>) {
    return rows.map(r => {
      const dia = numOrNull(r.dia);
      const diaRequired = kind === 'NT' && (r.jawId == null || existingDia?.get(Number(r.jawId)) != null);
      if (!r.del && dia == null && diaRequired) throw new BadRequestException('DIA を入力してください');
      return {
        jawId: r.jawId == null ? null : Number(r.jawId),
        del: !!r.del,
        dia,
        depth: numOrNull(r.depth),
        io: !!r.io,
        remarks: r.remarks == null ? null : String(r.remarks),
        uses: intList(r.uses),
      };
    });
  }

  /** 登録する(新規) */
  async create(kindStr: string, body: SaveBody, userId: number) {
    const kind = toKind(kindStr);
    const h = this.validateHeader(kind, body);
    const rows = this.validateRows(kind, body.rows ?? []).filter(r => !r.del);
    const no = Number(body.no);
    if (!Number.isInteger(no) || no <= 0) throw new BadRequestException(`${kind === 'NT' ? 'NT_ID' : 'J_ID'} を入力してください`);
    return this.prisma.$transaction(async tx => {
      const dup = await tx.mcJawSet.findUnique({ where: { kind_no: { kind, no } } });
      if (dup) throw new ConflictException(`${kind === 'NT' ? 'NT_ID' : 'J_ID'} ${no} は既に登録されています`);
      const set = await tx.mcJawSet.create({
        data: { kind, no, chuck: h.chuck, address: kind === 'NT' ? h.address : null, status: h.status, updatedBy: userId },
      });
      let maxJaw = (await tx.mcJawStep.aggregate({ where: { kind }, _max: { jawId: true } }))._max.jawId ?? 0;
      const added: number[] = [];
      for (const r of rows) {
        const st = await tx.mcJawStep.create({
          data: { kind, jawId: ++maxJaw, setId: set.id, dia: r.dia, depth: r.depth, io: r.io, remarks: r.remarks },
        });
        added.push(st.jawId);
        if (kind === 'NT') for (const k of r.uses) await tx.mcJawUsage.create({ data: { kind, setId: set.id, stepId: st.id, kId: k } });
      }
      if (kind === 'J') for (const k of intList(body.juses)) await tx.mcJawUsage.create({ data: { kind, setId: set.id, kId: k } });
      await tx.mcJawHistory.create({ data: { setId: set.id, userId, action: 'create', detail: { chuck: h.chuck, address: h.address, status: h.status, added } } });
      this.opLog.log({ actionType: 'MC_EDIT_SAVE', userId, metadata: { target: 'NAMA-TUME', action: 'create', kind, no } });
      return { kind, no, message: `${kind === 'NT' ? 'NT_ID' : 'J_ID'} ${no} を登録しました` };
    });
  }

  /** 更新(上の段 + JAW_ID の表 + 加工ID をまとめて保存) */
  async update(kindStr: string, no: number, body: SaveBody, userId: number) {
    const kind = toKind(kindStr);
    return this.prisma.$transaction(async tx => {
      const set = await tx.mcJawSet.findUnique({ where: { kind_no: { kind, no } }, include: { steps: true, usages: true } });
      if (!set) throw new NotFoundException(`${kind === 'NT' ? 'NT_ID' : 'J_ID'} ${no} はありません`);
      const h = this.validateHeader(kind, body, set.chuck);
      const rows = this.validateRows(kind, body.rows ?? [], new Map(set.steps.map(t => [t.jawId, t.dia])));
      const changes: Record<string, unknown> = {};
      const before = { chuck: set.chuck, address: set.address, status: set.status };
      const after = { chuck: h.chuck, address: kind === 'NT' ? h.address : set.address, status: h.status };
      if (JSON.stringify(before) !== JSON.stringify(after)) changes.header = { before, after };
      await tx.mcJawSet.update({
        where: { id: set.id },
        data: {
          ...after, updatedBy: userId,
          ...(h.status !== set.status && h.status === 'A' ? { statusReason: null, statusNote: null } : {}),
        },
      });
      const byJaw = new Map(set.steps.map(s => [s.jawId, s]));
      let maxJaw = (await tx.mcJawStep.aggregate({ where: { kind }, _max: { jawId: true } }))._max.jawId ?? 0;
      const mod: unknown[] = [], add: number[] = [], del: number[] = [];
      for (const r of rows) {
        if (r.jawId != null) {
          const cur = byJaw.get(r.jawId);
          if (!cur) throw new BadRequestException(`JAW_ID ${r.jawId} はこの ${kind === 'NT' ? 'NT_ID' : 'J_ID'} にありません`);
          if (r.del) {
            await tx.mcJawUsage.deleteMany({ where: { stepId: cur.id } });
            await tx.mcJawStep.delete({ where: { id: cur.id } });
            del.push(cur.jawId);
            continue;
          }
          const b = { dia: cur.dia, depth: cur.depth, io: cur.io, remarks: cur.remarks ?? '' };
          const a = { dia: r.dia, depth: r.depth, io: r.io, remarks: r.remarks ?? '' };
          if (JSON.stringify(a) !== JSON.stringify(b)) {
            await tx.mcJawStep.update({ where: { id: cur.id }, data: { ...a, remarks: r.remarks } });
            mod.push({ jaw_id: cur.jawId, before: b, after: a });
          }
          if (kind === 'NT') {
            const old = set.usages.filter(u => u.stepId === cur.id).map(u => u.kId);
            const rm = old.filter(k => !r.uses.includes(k)), ad = r.uses.filter(k => !old.includes(k));
            if (rm.length) await tx.mcJawUsage.deleteMany({ where: { stepId: cur.id, kId: { in: rm } } });
            for (const k of ad) await tx.mcJawUsage.create({ data: { kind, setId: set.id, stepId: cur.id, kId: k } });
            if (rm.length || ad.length) mod.push({ jaw_id: cur.jawId, k_id_removed: rm, k_id_added: ad });
          }
        } else if (!r.del) {
          const st = await tx.mcJawStep.create({
            data: { kind, jawId: ++maxJaw, setId: set.id, dia: r.dia, depth: r.depth, io: r.io, remarks: r.remarks },
          });
          add.push(st.jawId);
          if (kind === 'NT') for (const k of r.uses) await tx.mcJawUsage.create({ data: { kind, setId: set.id, stepId: st.id, kId: k } });
        }
      }
      if (kind === 'J' && body.juses !== undefined) {
        const want = intList(body.juses);
        const old = set.usages.map(u => u.kId);
        const rm = old.filter(k => !want.includes(k)), ad = want.filter(k => !old.includes(k));
        if (rm.length) await tx.mcJawUsage.deleteMany({ where: { setId: set.id, kId: { in: rm } } });
        for (const k of ad) await tx.mcJawUsage.create({ data: { kind, setId: set.id, kId: k } });
        if (rm.length || ad.length) changes.k_id = { removed: rm, added: ad };
      }
      if (mod.length) changes.modified = mod;
      if (add.length) changes.added = add;
      if (del.length) changes.deleted = del;
      await tx.mcJawHistory.create({ data: { setId: set.id, userId, action: 'update', detail: changes as any } });
      this.opLog.log({ actionType: 'MC_EDIT_SAVE', userId, metadata: { target: 'NAMA-TUME', action: 'update', kind, no } });
      return { kind, no, message: `${kind === 'NT' ? 'NT_ID' : 'J_ID'} ${no} を更新しました` };
    });
  }

  /** 廃棄にする(追加機能)。データは消さずに状態だけ変える */
  async setStatus(kindStr: string, no: number, body: { status?: string; reason?: string; note?: string }, userId: number) {
    const kind = toKind(kindStr);
    const status = body.status ?? 'D';
    if (!(JAW_STATUS as readonly string[]).includes(status)) throw new BadRequestException('状態が不正です');
    const set = await this.prisma.mcJawSet.findUnique({ where: { kind_no: { kind, no } } });
    if (!set) throw new NotFoundException(`${kind === 'NT' ? 'NT_ID' : 'J_ID'} ${no} はありません`);
    await this.prisma.$transaction([
      this.prisma.mcJawSet.update({
        where: { id: set.id },
        data: { status, statusReason: body.reason ?? null, statusNote: body.note ?? null, updatedBy: userId },
      }),
      this.prisma.mcJawHistory.create({
        data: { setId: set.id, userId, action: 'status', detail: { before: set.status, after: status, reason: body.reason ?? null, note: body.note ?? null } },
      }),
    ]);
    this.opLog.log({ actionType: 'MC_EDIT_SAVE', userId, metadata: { target: 'NAMA-TUME', action: 'status', kind, no, status } });
    return { kind, no, status };
  }

  /**
   * MC 変更・登録: この加工ID(K_ID)で使う NT_ID / J_ID を置き換える。
   * 選んだ順の NT_ID 先頭4件を mc_machining_details.nt1〜nt4 (段取シートの NT 欄) に入れる。
   */
  async setForK(k: number, items: { kind: string; no: number; jaw_id?: number | null }[], userId: number) {
    if (!Number.isInteger(k) || k <= 0) throw new BadRequestException('K_ID が不正です');
    if (!Array.isArray(items)) throw new BadRequestException('items がありません');
    return this.prisma.$transaction(async tx => {
      const resolved: { kind: JawKind; setId: number; stepId: number | null; no: number }[] = [];
      for (const it of items) {
        const kind = toKind(it.kind);
        const set = await tx.mcJawSet.findUnique({ where: { kind_no: { kind, no: Number(it.no) } } });
        if (!set) throw new BadRequestException(`${kind === 'NT' ? 'NT_ID' : 'J_ID'} ${it.no} はありません`);
        let stepId: number | null = null;
        if (kind === 'NT' && it.jaw_id != null) {
          const st = await tx.mcJawStep.findUnique({ where: { kind_jawId: { kind, jawId: Number(it.jaw_id) } } });
          if (!st || st.setId !== set.id) throw new BadRequestException(`JAW_ID ${it.jaw_id} は NT_ID ${it.no} にありません`);
          stepId = st.id;
        }
        if (!resolved.some(r => r.setId === set.id && r.stepId === stepId)) resolved.push({ kind, setId: set.id, stepId, no: set.no });
      }
      const old = await tx.mcJawUsage.findMany({ where: { kId: k } });
      const keep = new Set<number>();
      for (const r of resolved) {
        const hit = old.find(o => o.setId === r.setId && o.stepId === r.stepId);
        if (hit) keep.add(hit.id);
        else await tx.mcJawUsage.create({ data: { kind: r.kind, setId: r.setId, stepId: r.stepId, kId: k } });
      }
      const rm = old.filter(o => !keep.has(o.id)).map(o => o.id);
      if (rm.length) await tx.mcJawUsage.deleteMany({ where: { id: { in: rm } } });
      const nts = [...new Set(resolved.filter(r => r.kind === 'NT').map(r => String(r.no)))].slice(0, 4);
      const mach = await tx.mcMachiningDetail.findUnique({ where: { machiningId: k } });
      if (mach) {
        await tx.mcMachiningDetail.update({
          where: { machiningId: k },
          data: { nt1: nts[0] ?? null, nt2: nts[1] ?? null, nt3: nts[2] ?? null, nt4: nts[3] ?? null },
        });
      }
      this.opLog.log({ actionType: 'MC_EDIT_SAVE', userId, metadata: { target: 'NAMA-TUME', action: 'set-for-k', k_id: k, items } });
      return { k_id: k, count: resolved.length, nt: nts };
    });
  }
}
