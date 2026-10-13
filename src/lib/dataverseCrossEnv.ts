import { MicrosoftDataverseService } from '../generated/services/MicrosoftDataverseService';
import type { IOperationResult } from '@microsoft/power-apps/data';
import type { IGetOptions, IGetAllOptions } from '../generated/models/CommonModels';

/**
 * The code app is deployed to a different environment than the one holding
 * the Dataverse tables. The per-table generated services (XxxService.create,
 * etc.) always write to the app's own home environment regardless of which
 * connection is used, so every CRUD operation instead goes through the
 * generic Dataverse connector's *WithOrganization methods, which take the
 * target environment explicitly at call time. This is the only environment
 * data ever reads from or writes to.
 */
export const TARGET_ORGANIZATION_URL = 'https://org19eaa06a.crm4.dynamics.com/';
// export const TARGET_ORG = 'https://org319b4ea9.crm4.dynamics.com';

/** Requests annotations (lookup `_field_value@...FormattedValue` etc.) the way
 *  the runtime's own retrieveRecordAsync/retrieveMultipleRecordsAsync do by default. */
const PREFER_READ = 'odata.include-annotations="*"';
const PREFER_WRITE = 'return=representation';
const ACCEPT = 'application/json';

export interface CrossEnvTableService<TFull extends object> {
  create(record: Record<string, unknown>): Promise<IOperationResult<TFull>>;
  update(id: string, changedFields: Record<string, unknown>): Promise<IOperationResult<TFull>>;
  delete(id: string): Promise<void>;
  get(id: string, options?: IGetOptions): Promise<IOperationResult<TFull>>;
  getAll(options?: IGetAllOptions): Promise<IOperationResult<TFull[]>>;
}

export interface EntityMetadataResult {
  ManyToOneRelationships?: Array<{ ReferencedEntity?: string; ReferencingAttribute?: string }>;
  OneToManyRelationships?: Array<{ ReferencedEntity?: string; ReferencingAttribute?: string }>;
  ManyToManyRelationships?: Array<Record<string, unknown>>;
}

export interface GetMetadataOptions {
  metadata?: string[];
  schema?: { columns?: 'all' | string[]; oneToMany?: boolean; manyToOne?: boolean; manyToMany?: boolean };
}

/**
 * Builds a drop-in replacement for a generated per-table service
 * (`XxxService.create/update/delete/get/getAll`), backed by the shared
 * connector-level MicrosoftDataverseService, always targeting
 * `TARGET_ORGANIZATION_URL`.
 */
export function createCrossEnvTableService<TFull extends object>(
  entityName: string,
): CrossEnvTableService<TFull> {
  return {
    async create(record) {
      const result = await MicrosoftDataverseService.CreateRecordWithOrganization(
        PREFER_WRITE,
        ACCEPT,
        TARGET_ORGANIZATION_URL,
        entityName,
        record as Record<string, unknown>,
      );
      return result as unknown as IOperationResult<TFull>;
    },

    async update(id, changedFields) {
      const result = await MicrosoftDataverseService.UpdateRecordWithOrganization(
        PREFER_WRITE,
        ACCEPT,
        TARGET_ORGANIZATION_URL,
        entityName,
        id,
        changedFields,
      );
      return result as unknown as IOperationResult<TFull>;
    },

    async delete(id) {
      const result = await MicrosoftDataverseService.DeleteRecordWithOrganization(
        TARGET_ORGANIZATION_URL,
        entityName,
        id,
      );
      if (!result.success) throw new Error(result.error?.message || 'Delete failed.');
    },

    async get(id, options) {
      const result = await MicrosoftDataverseService.GetItemWithOrganization(
        PREFER_READ,
        ACCEPT,
        TARGET_ORGANIZATION_URL,
        entityName,
        id,
        undefined,
        undefined,
        options?.select?.join(','),
      );
      return result as unknown as IOperationResult<TFull>;
    },

    async getAll(options) {
      const result = await MicrosoftDataverseService.ListRecordsWithOrganization(
        TARGET_ORGANIZATION_URL,
        entityName,
        PREFER_READ,
        ACCEPT,
        undefined,
        undefined,
        options?.select?.join(','),
        options?.filter,
        options?.orderBy?.join(','),
        undefined,
        undefined,
        options?.top,
        options?.skipToken,
      );
      if (!result.success) {
        return { success: false, data: [], error: result.error } as IOperationResult<TFull[]>;
      }
      const raw = result.data as unknown as { value?: TFull[] } | undefined;
      return { success: true, data: raw?.value ?? [] };
    },
  };
}

/** Mirrors the runtime's own EntityDefinitions($expand=...) metadata lookup
 *  (see `getMetadata` on the generated services), but against the target
 *  environment instead of the app's home environment. */
export async function getCrossEnvMetadata(
  entityName: string,
  options: GetMetadataOptions = {},
): Promise<IOperationResult<EntityMetadataResult>> {
  const selects = new Set(options.metadata ?? []);
  selects.add('LogicalName');
  const expands: string[] = [];
  if (options.schema?.manyToOne) expands.push('ManyToOneRelationships');
  if (options.schema?.oneToMany) expands.push('OneToManyRelationships');
  if (options.schema?.manyToMany) expands.push('ManyToManyRelationships');

  const result = await MicrosoftDataverseService.GetMetadataForGetEntityWithOrganization(
    TARGET_ORGANIZATION_URL,
    entityName,
    [...selects].join(','),
    expands.join(','),
  );
  return result as unknown as IOperationResult<EntityMetadataResult>;
}
