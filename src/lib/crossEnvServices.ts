/**
 * Drop-in replacements for the per-table generated services
 * (Ipd_patientsService, SystemusersService, etc.), backed by the shared
 * MicrosoftDataverseService connector so every create/update/delete/get/
 * getAll call explicitly targets the Dataverse environment the tables live
 * in (TARGET_ORGANIZATION_URL), instead of the code app's own home
 * environment. See dataverseCrossEnv.ts for why this indirection is
 * necessary.
 *
 * Deliberately kept outside src/generated/ — `pa app add data-source` /
 * `pa app push` regenerate src/generated/index.ts by re-exporting every file
 * under src/generated/services/, which would collide with the original
 * per-table services (same exported names).
 */
import type { IOperationResult } from '@microsoft/power-apps/data';
import { deserializeMultiSelectPicklistFields, serializeMultiSelectPicklistFields } from '@microsoft/power-apps/data';
import { createCrossEnvTableService, getCrossEnvMetadata, type EntityMetadataResult, type GetMetadataOptions } from './dataverseCrossEnv';
import type { Hc_alertses } from '../generated/models/Hc_alertsesModel';
import type { Hc_doctorfollowuptreatmentplans } from '../generated/models/Hc_doctorfollowuptreatmentplansModel';
import type { Hc_nursingshifthandovers } from '../generated/models/Hc_nursingshifthandoversModel';
import type { Hc_vitalses } from '../generated/models/Hc_vitalsesModel';
import type { Ipd_patients } from '../generated/models/Ipd_patientsModel';
import type { Ipd_services } from '../generated/models/Ipd_servicesModel';
import type { Ipd_visits } from '../generated/models/Ipd_visitsModel';
import type { Roles } from '../generated/models/RolesModel';
import type { Systemusers } from '../generated/models/SystemusersModel';
import type { Vrt_visitmgtvisit_ancs } from '../generated/models/Vrt_visitmgtvisit_ancsModel';
import type { Vrt_visitmgtvisits } from '../generated/models/Vrt_visitmgtvisitsModel';
import type { Vrt_visitmgtvisitservice_amhs } from '../generated/models/Vrt_visitmgtvisitservice_amhsModel';
import type { Vrt_visitmgtvisitservice_ancs } from '../generated/models/Vrt_visitmgtvisitservice_ancsModel';

export const Ipd_patientsService = createCrossEnvTableService<Ipd_patients>('ipd_patients');
export const Ipd_visitsService = createCrossEnvTableService<Ipd_visits>('ipd_visits');
export const Vrt_visitmgtvisitsService = createCrossEnvTableService<Vrt_visitmgtvisits>('vrt_visitmgtvisits');
export const Vrt_visitmgtvisit_ancsService = createCrossEnvTableService<Vrt_visitmgtvisit_ancs>('vrt_visitmgtvisit_ancs');
export const Vrt_visitmgtvisitservice_amhsService = createCrossEnvTableService<Vrt_visitmgtvisitservice_amhs>('vrt_visitmgtvisitservice_amhs');
export const Vrt_visitmgtvisitservice_ancsService = createCrossEnvTableService<Vrt_visitmgtvisitservice_ancs>('vrt_visitmgtvisitservice_ancs');
export const Hc_doctorfollowuptreatmentplansService = createCrossEnvTableService<Hc_doctorfollowuptreatmentplans>('hc_doctorfollowuptreatmentplans');
export const Hc_nursingshifthandoversService = createCrossEnvTableService<Hc_nursingshifthandovers>('hc_nursingshifthandovers');
export const Hc_vitalsesService = createCrossEnvTableService<Hc_vitalses>('hc_vitalses');
export const Hc_alertsesService = createCrossEnvTableService<Hc_alertses>('hc_alertses');
export const RolesService = createCrossEnvTableService<Roles>('roles');

const baseIpd_servicesService = createCrossEnvTableService<Ipd_services>('ipd_services');
export const Ipd_servicesService = {
  ...baseIpd_servicesService,
  getMetadata(options: GetMetadataOptions = {}): Promise<IOperationResult<EntityMetadataResult>> {
    return getCrossEnvMetadata('ipd_services', options);
  },
};

const multiSelectPicklistFields = ['and_tag'] as const;
const baseSystemusersService = createCrossEnvTableService<Systemusers>('systemusers');
export const SystemusersService = {
  ...baseSystemusersService,
  async create(record: Record<string, unknown>) {
    const result = await baseSystemusersService.create(serializeMultiSelectPicklistFields(record, multiSelectPicklistFields));
    if (result.data) deserializeMultiSelectPicklistFields(result.data as unknown as Record<string, unknown>, multiSelectPicklistFields);
    return result;
  },
  async update(id: string, changedFields: Record<string, unknown>) {
    const result = await baseSystemusersService.update(id, serializeMultiSelectPicklistFields(changedFields, multiSelectPicklistFields));
    if (result.data) deserializeMultiSelectPicklistFields(result.data as unknown as Record<string, unknown>, multiSelectPicklistFields);
    return result;
  },
  async get(...args: Parameters<typeof baseSystemusersService.get>) {
    const result = await baseSystemusersService.get(...args);
    if (result.data) deserializeMultiSelectPicklistFields(result.data as unknown as Record<string, unknown>, multiSelectPicklistFields);
    return result;
  },
  async getAll(...args: Parameters<typeof baseSystemusersService.getAll>) {
    const result = await baseSystemusersService.getAll(...args);
    result.data?.forEach((record) => deserializeMultiSelectPicklistFields(record as unknown as Record<string, unknown>, multiSelectPicklistFields));
    return result;
  },
};
