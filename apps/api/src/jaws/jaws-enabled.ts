import { CanActivate, Controller, Get, Injectable, NotFoundException } from '@nestjs/common';

/**
 * NAMA-TUME(生爪・治具)をこのインスタンスで使うか。apps/api/.env の JAWS_ENABLED=false で隠す(既定は使う)。
 * グループ会社(group)インスタンスでは使わない(deploy_14.py が group の .env に JAWS_ENABLED=false を入れる)。
 * データ・テーブルは消さず、画面と API を隠すだけ。
 */
export const jawsEnabled = () => String(process.env.JAWS_ENABLED ?? 'true').toLowerCase() !== 'false';

@Injectable()
export class JawsEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!jawsEnabled()) throw new NotFoundException('この環境では NAMA-TUME を使いません');
    return true;
  }
}

@Controller('jaws-config')
export class JawsConfigController {
  @Get()
  get() {
    return { enabled: jawsEnabled() };
  }
}
