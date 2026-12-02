import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FdeLead } from './fde-lead.entity';
import { FdeService } from './fde.service';
import { FdeController } from './fde.controller';

@Module({
  imports: [TypeOrmModule.forFeature([FdeLead])],
  providers: [FdeService],
  controllers: [FdeController],
  exports: [FdeService],
})
export class FdeModule {}
