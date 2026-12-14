import {
  Injectable, UnauthorizedException,
  ForbiddenException, UnprocessableEntityException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import { OperationLogService } from '../common/operation-log.service';

const SESSION_EXPIRES_MS: Record<string, number> = {
  edit:         4 * 60 * 60 * 1000,
  setup_print:  2 * 60 * 60 * 1000,
  work_record:  2 * 60 * 60 * 1000,
  usb_download: 30 * 60 * 1000,
};

const SESSION_EXPIRES_SEC: Record<string, number> = {
  edit:         4 * 3600,
  setup_print:  2 * 3600,
  work_record:  2 * 3600,
  usb_download: 30 * 60,
};

const VALID_SESSION_TYPES = Object.keys(SESSION_EXPIRES_MS);

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly opLog: OperationLogService,
  ) {}

  async createWorkSession(body: {
    operator_id: number;
    password: string;
    session_type: string;
    nc_program_id: number;
    mc_program_id?: number;
  }) {
    if (!VALID_SESSION_TYPES.includes(body.session_type)) {
      throw new UnprocessableEntityException('session_type が不正な値です');
    }

    const user = await this.prisma.user.findFirst({
      where: { id: body.operator_id },
    });

    if (!user)          throw new UnauthorizedException('ユーザが存在しません');
    if (!user.isActive) throw new ForbiddenException('アカウントが無効です');

    const valid = await bcrypt.compare(body.password, user.passwordHash);
    if (!valid) throw new UnauthorizedException('パスワードが違います');

    // [No.100] 研修生は新規登録・変更登録(編集セッション)を開始できない。
    //   段取シートの発行・作業記録・USB出力はできる(各APIの @Roles に TRAINEE を含めている)。
    if ((user.role as string) === 'TRAINEE' && body.session_type === 'edit') {
      throw new ForbiddenException('研修生は新規登録・変更登録はできません（段取シートの発行・作業記録・USBへの出力はできます）');
    }

    const expiresMs  = SESSION_EXPIRES_MS[body.session_type];
    const expiresSec = SESSION_EXPIRES_SEC[body.session_type];
    const expiresAt  = new Date(Date.now() + expiresMs);

    const session = await this.prisma.workSession.create({
      data: {
        userId:      user.id,
        ncProgramId: body.mc_program_id ? null : (body.nc_program_id || null),
        mcProgramId: body.mc_program_id || null,
        sessionType: body.session_type.toUpperCase() as any,
        expiresAt,
      },
    });

    const payload: Record<string, string | number> = {
      sub:          user.id,
      role:         user.role as string,
      session_type: body.session_type,
      session_id:   session.id,
      // セッションが対象とするプログラムIDをトークンに埋め込む。
      // これにより、このトークンが他の mc_id / nc_id に対して
      // 誤って使用されることを API 側 (ProgramSessionGuard) で検出できる。
      ...(body.mc_program_id ? { mc_program_id: body.mc_program_id } : {}),
      ...(!body.mc_program_id && body.nc_program_id ? { nc_program_id: body.nc_program_id } : {}),
    };

    const token = this.jwt.sign(payload, { expiresIn: expiresSec });

    this.opLog.log({
      actionType:  'SESSION_START',
      userId:      user.id,
      ncProgramId: body.nc_program_id,
      sessionId:   session.id,
      metadata:    { session_type: body.session_type },
    });

    return {
      access_token: token,
      session_type: body.session_type,
      operator:     { id: user.id, name: user.name, role: user.role },
      expires_at:   expiresAt,
    };
  }

  async login(employeeCode: string, password: string) {
    const user = await this.prisma.user.findFirst({ where: { employeeCode, isActive: true } });
    if (!user) throw new UnauthorizedException('ユーザが存在しません');
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) throw new UnauthorizedException('パスワードが違います');
    if (user.role !== 'ADMIN') throw new ForbiddenException('管理者権限が必要です');
    const token = this.jwt.sign({ sub: user.id, role: user.role }, { expiresIn: '8h' });
    this.opLog.log({ actionType: 'LOGIN', userId: user.id, metadata: { role: user.role } });
    return { access_token: token, user: { id: user.id, name: user.name, role: user.role } };
  }

  /**
   * [v094] 承認者認証(旧ACCESS「承認します」フォーム相当)
   * 現在ログイン中のセッションとは無関係に、承認を行う本人のID+パスワードを
   * その場で検証する。承認資格(canApprove)を持たないユーザは承認できない。
   */
  async verifyApprover(operatorId: number, password: string) {
    const user = await this.prisma.user.findFirst({ where: { id: operatorId } });
    if (!user)          throw new UnauthorizedException('承認者が存在しません');
    if (!user.isActive) throw new ForbiddenException('アカウントが無効です');
    if (!user.canApprove) throw new ForbiddenException('承認資格がありません');
    // [No.100] 研修生は承認できない
    if ((user.role as string) === 'TRAINEE') throw new ForbiddenException('研修生は承認できません');
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) throw new UnauthorizedException('パスワードが違います');
    return user;
  }

  async endWorkSession(sessionId: string) {
    await this.prisma.workSession.updateMany({
      where: { id: sessionId },
      data:  { isActive: false, endedAt: new Date() },
    });
    this.opLog.log({ actionType: 'SESSION_END', sessionId });
    return { message: 'セッションを終了しました' };
  }
}
