/**
 * Helpers for reading Dataverse lookup fields off records returned by the
 * generated services. The runtime always requests
 * `Prefer: odata.include-annotations="*"`, so lookup fields carry their
 * `_<field>_value` id and a `_<field>_value@OData.Community.Display.V1.FormattedValue`
 * display name annotation — these aren't declared on the generated TS models
 * (which only type real columns), so they're read via a narrow, explicit cast
 * rather than widening the model types.
 */
export function cleanGuid(value?: string | null): string {
  return (value || '').toString().toLowerCase().replace(/[{}]/g, '');
}

export function getLookupId(record: object, baseField: string): string {
  const raw = (record as Record<string, unknown>)[`_${baseField}_value`];
  return cleanGuid(typeof raw === 'string' ? raw : undefined);
}

/** The lookup's primary-name annotation, e.g. the assigned doctor's fullname. */
export function getLookupFormattedValue(record: object, baseField: string): string | undefined {
  const r = record as Record<string, unknown>;
  const annotated = r[`_${baseField}_value@OData.Community.Display.V1.FormattedValue`];
  if (typeof annotated === 'string' && annotated) return annotated;
  return undefined;
}
