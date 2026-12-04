import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiServiceUnavailableResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { PrismaService } from '../prisma/prisma.service.js';

const statusSchema = (value: string) => ({
  type: 'object' as const,
  required: ['status'],
  properties: { status: { type: 'string', enum: [value] } },
});

@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOkResponse({
    description: 'Database reachable',
    schema: statusSchema('ok'),
  })
  @ApiServiceUnavailableResponse({
    description: 'Database unreachable',
    schema: statusSchema('unavailable'),
  })
  async check(@Res({ passthrough: true }) response: Response) {
    if (await this.prisma.isReachable()) {
      return { status: 'ok' };
    }
    response.status(HttpStatus.SERVICE_UNAVAILABLE);
    return { status: 'unavailable' };
  }
}
