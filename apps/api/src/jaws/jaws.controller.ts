import { Body, Controller, Get, Param, ParseIntPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { JawsService } from './jaws.service';
import { JawsEnabledGuard } from './jaws-enabled';
import type { SaveBody } from './jaws.service';

/**
 * NAMA-TUME(生爪・治具)
 *   閲覧・検索は認証不要(MC ダッシュボード・部品検索と同じ)。
 *   登録する・更新・廃棄・加工IDの付け替えは担当者認証(作業セッション)が必要。
 */
@UseGuards(JawsEnabledGuard)
@Controller('jaws')
export class JawsController {
  constructor(private readonly jaws: JawsService) {}

  @Get('by-k/:k')
  byK(@Param('k', ParseIntPipe) k: number) {
    return this.jaws.byK(k);
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('OPERATOR', 'ADMIN')
  @Put('by-k/:k')
  setForK(@Param('k', ParseIntPipe) k: number, @Body() body: any, @Req() req: any) {
    return this.jaws.setForK(k, body?.items, req.user.id);
  }

  @Get('machining-info')
  machiningInfo(@Query('k') k: string) {
    return this.jaws.machiningInfo(String(k ?? '').split(',').map(Number).filter(n => n > 0).slice(0, 500));
  }

  @Get(':kind')
  list(@Param('kind') kind: string) {
    return this.jaws.list(kind);
  }

  @Get(':kind/:no')
  detail(@Param('kind') kind: string, @Param('no', ParseIntPipe) no: number) {
    return this.jaws.detail(kind, no);
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('OPERATOR', 'ADMIN')
  @Post(':kind')
  create(@Param('kind') kind: string, @Body() body: SaveBody, @Req() req: any) {
    return this.jaws.create(kind, body ?? {}, req.user.id);
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('OPERATOR', 'ADMIN')
  @Put(':kind/:no')
  update(@Param('kind') kind: string, @Param('no', ParseIntPipe) no: number, @Body() body: SaveBody, @Req() req: any) {
    return this.jaws.update(kind, no, body ?? {}, req.user.id);
  }

  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('OPERATOR', 'ADMIN')
  @Post(':kind/:no/status')
  setStatus(@Param('kind') kind: string, @Param('no', ParseIntPipe) no: number, @Body() body: any, @Req() req: any) {
    return this.jaws.setStatus(kind, no, body ?? {}, req.user.id);
  }
}
