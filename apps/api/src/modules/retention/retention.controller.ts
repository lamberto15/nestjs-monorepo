import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  Put,
  Query,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { z } from 'zod';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { RetentionPolicy } from './retention.policy.js';
import {
  type PreviewRetentionDto,
  previewRetentionSchema,
  retentionPreviewSchema,
  retentionRuleListSchema,
  retentionRuleSchema,
  retentionUnitPolicyListSchema,
  retentionUnitPolicySchema,
  type SetRetentionDto,
  setRetentionSchema,
} from './retention.schemas.js';
import { RetentionService } from './retention.service.js';

const uuidSchema = z.uuid();

/**
 * The retention rules modules declare and the tenant's choice for each
 * (`Access.manageRetention`). The purge runs nightly on the queue.
 */
@ApiTags('retention')
@ApiCookieAuth('user-session')
@ApiBearerAuth('user-token')
@ApiUnauthorizedResponse({ description: 'No session.' })
@ApiForbiddenResponse({ description: 'Not allowed by your permissions.' })
@Controller('retention/rules')
export class RetentionController {
  constructor(private readonly retention: RetentionService) {}

  @Get()
  @Can(RetentionPolicy, 'manageRetention')
  @ApiOperation({
    summary: 'The retention rules and the tenant’s choice for each',
    description:
      'A declared rule does nothing until the tenant turns it on. `days` is the age after which a record is purged or anonymised (`action`); records under a legal hold are always kept.',
  })
  @ApiOkResponse({ standardSchema: retentionRuleListSchema })
  list() {
    return this.retention.list();
  }

  @Get(':name/preview')
  @Can(RetentionPolicy, 'manageRetention')
  @ApiOperation({
    summary: 'A dry run: what the rule would purge or anonymise now',
    description:
      'Counts the due records, those a legal hold keeps and those another record requires, for the days in force or for `?days=` (and optional `?unitId=`). Changes nothing.',
  })
  @ApiOkResponse({ standardSchema: retentionPreviewSchema })
  @ApiBadRequestResponse({
    description:
      'Days below the rule’s minimum, or unitId on a rule without unitColumn.',
  })
  @ApiNotFoundResponse({ description: 'No rule of this name is declared.' })
  preview(
    @Param('name') name: string,
    @Query({ schema: previewRetentionSchema }) query: PreviewRetentionDto,
  ) {
    return this.retention.preview(name, query.days, query.unitId);
  }

  @Put(':name')
  @Can(RetentionPolicy, 'manageRetention')
  @ApiOperation({
    summary: 'Turn a retention rule on or off, and set its days',
    description:
      'Takes effect at the next nightly run (04:10 UTC). Not below the rule’s `minDays`. Audited (`retention.policy-changed`).',
  })
  @ApiOkResponse({ standardSchema: retentionRuleSchema })
  @ApiBadRequestResponse({
    description:
      'An invalid body, or days below the minimum (validation_failed).',
  })
  @ApiNotFoundResponse({ description: 'No rule of this name is declared.' })
  set(
    @CurrentUser() user: RequestPrincipal,
    @Param('name') name: string,
    @Body({ schema: setRetentionSchema }) dto: SetRetentionDto,
    @Ip() ip: string,
  ) {
    return this.retention.set(user, name, dto, ip);
  }

  @Get(':name/units')
  @Can(RetentionPolicy, 'manageRetention')
  @ApiOperation({
    summary: 'Per-unit retention overrides for a rule',
    description:
      'Lists organizational units with their own retention override for this rule.',
  })
  @ApiOkResponse({ standardSchema: retentionUnitPolicyListSchema })
  @ApiBadRequestResponse({
    description: 'The rule does not support per-unit overrides.',
  })
  @ApiNotFoundResponse({ description: 'No rule of this name is declared.' })
  listUnits(@Param('name') name: string) {
    return this.retention.listUnits(name);
  }

  @Put(':name/units/:unitId')
  @Can(RetentionPolicy, 'manageRetention')
  @ApiOperation({
    summary: 'Set a per-unit retention override for a rule',
    description:
      'Overrides the tenant-wide retention rule for records belonging to this organizational unit (including `enabled: false` to exempt it). Audited (`retention.unit-policy-changed`).',
  })
  @ApiOkResponse({ standardSchema: retentionUnitPolicySchema })
  @ApiBadRequestResponse({
    description:
      'Days below the minimum, or the rule does not support per-unit overrides.',
  })
  @ApiNotFoundResponse({ description: 'No rule of this name is declared.' })
  @ApiUnprocessableEntityResponse({
    description: 'No organizational unit with this id in the tenant.',
  })
  setUnit(
    @CurrentUser() user: RequestPrincipal,
    @Param('name') name: string,
    @Param('unitId', { schema: uuidSchema }) unitId: string,
    @Body({ schema: setRetentionSchema }) dto: SetRetentionDto,
    @Ip() ip: string,
  ) {
    return this.retention.setUnit(user, name, unitId, dto, ip);
  }

  @Delete(':name/units/:unitId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Can(RetentionPolicy, 'manageRetention')
  @ApiOperation({
    summary: 'Remove a per-unit retention override',
    description:
      'Removes the override so this unit falls back to the tenant-wide rule. Audited (`retention.unit-policy-removed`).',
  })
  @ApiNoContentResponse({ description: 'Override removed.' })
  @ApiBadRequestResponse({
    description: 'The rule does not support per-unit overrides.',
  })
  @ApiNotFoundResponse({ description: 'No rule or override found.' })
  removeUnit(
    @CurrentUser() user: RequestPrincipal,
    @Param('name') name: string,
    @Param('unitId', { schema: uuidSchema }) unitId: string,
    @Ip() ip: string,
  ) {
    return this.retention.removeUnit(user, name, unitId, ip);
  }
}
