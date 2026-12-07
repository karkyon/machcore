import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { JawsController } from './jaws.controller';
import { JawsService } from './jaws.service';
import { JawsConfigController, JawsEnabledGuard } from './jaws-enabled';

@Module({
  imports: [AuthModule],
  controllers: [JawsController, JawsConfigController],
  providers: [JawsService, JawsEnabledGuard],
})
export class JawsModule {}
