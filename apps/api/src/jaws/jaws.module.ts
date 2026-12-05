import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { JawsController } from './jaws.controller';
import { JawsService } from './jaws.service';

@Module({
  imports: [AuthModule],
  controllers: [JawsController],
  providers: [JawsService],
})
export class JawsModule {}
