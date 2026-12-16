import { z } from 'zod';
import { ProjectResourceImportChooseRequestSchema, ProjectResourceImportChooseResponseSchema } from './project-resource-import-api';

export const ResourceLibraryVersionSchema = z.strictObject({ id: z.uuid(), publishedAt: z.iso.datetime() });
export const ResourceLibraryEntrySchema = z.strictObject({
  id: z.uuid(), kind: z.literal('character'), name: z.string().trim().min(1).max(200),
  category: z.string().trim().max(80), tags: z.array(z.string().trim().min(1).max(60)).max(24),
  favorite: z.boolean(), sourceProjectId: z.uuid(), definitionId: z.uuid(),
  versions: z.array(ResourceLibraryVersionSchema).min(1),
});
export type ResourceLibraryEntry = z.infer<typeof ResourceLibraryEntrySchema>;
export const ResourceLibraryFiltersSchema = z.strictObject({
  search: z.string().trim().max(200).optional(), category: z.string().trim().max(80).optional(),
  tag: z.string().trim().max(60).optional(), favoriteOnly: z.boolean().optional(),
});
export const ResourceLibraryPatchSchema = ResourceLibraryEntrySchema.pick({
  name: true, category: true, tags: true, favorite: true,
}).partial();
const Browse = z.strictObject({ kind: z.literal('browse'), filters: ResourceLibraryFiltersSchema.optional() });
const Publish = z.strictObject({ kind: z.literal('publish'),
  characterId: z.uuid(), entryId: z.uuid().optional(), category: ResourceLibraryEntrySchema.shape.category.optional(),
  tags: ResourceLibraryEntrySchema.shape.tags.optional() });
const Edit = z.strictObject({ kind: z.literal('edit'), entryId: z.uuid(), patch: ResourceLibraryPatchSchema });
const Select = z.strictObject({ kind: z.literal('select'), entryId: z.uuid(), versionId: z.uuid().optional() });
export const ResourceLibraryOperationSchema = z.discriminatedUnion('kind', [Browse, Publish, Edit, Select]);
const NativeScope = { libraryToken: z.uuid() };
export const ResourceLibraryNativeRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('choose') }),
  Browse.extend(NativeScope),
  Publish.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  Edit.extend(NativeScope),
  Select.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
]);
export type ResourceLibraryOperation = z.infer<typeof ResourceLibraryOperationSchema>;
export const ResourceLibraryNativeResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('cancelled') }),
  z.strictObject({ status: z.literal('error'), message: z.string().max(1000) }),
  z.strictObject({ status: z.literal('catalog'), libraryToken: z.uuid(), directoryName: z.string(),
    entries: z.array(ResourceLibraryEntrySchema) }),
  z.strictObject({ status: z.literal('entry'), entry: ResourceLibraryEntrySchema }),
  z.strictObject({ status: z.literal('source'), selection: ProjectResourceImportChooseResponseSchema }),
]);
export type ResourceLibraryNativeRequest = z.infer<typeof ResourceLibraryNativeRequestSchema>;
export type ResourceLibraryNativeResponse = z.infer<typeof ResourceLibraryNativeResponseSchema>;
