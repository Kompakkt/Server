import { t, type UnwrapSchema } from 'elysia';
import { Collection, EntityAccessRole } from '@kompakkt/common';

export enum FilterByOptions {
  objects = 'objects',
  collections = 'collections',
  institutions = 'institutions',
}
export const filterByCollection = {
  objects: Collection.entity,
  collections: Collection.compilation,
  // Institutions no longer have their own collection; the entity search index
  // carries the indexed institution fields.
  institutions: Collection.entity,
} as const;

export enum SortOrder {
  name = 'name',
  popularity = 'popularity',
  usage = 'usage',
  annotations = 'annotations',
  newest = 'newest',
}

export enum AnnotationFilter {
  withAnnotations = 'with-annotations',
  withoutAnnotations = 'without-annotations',
}

export enum MiscFilter {
  downloadable = 'downloadable',
  animated = 'animated',
}

export const ExploreRequest = t.Object({
  searchText: t.String(),
  filterBy: t.Enum(FilterByOptions),
  mediaTypes: t.Array(t.String()),
  annotations: t.Array(t.Enum(AnnotationFilter)),
  access: t.Array(t.Enum(EntityAccessRole)),
  licences: t.Array(t.String()),
  misc: t.Array(t.Enum(MiscFilter)),
  offset: t.Number(),
  limit: t.Number(),
  reversed: t.Boolean(),
  sortBy: t.Enum(SortOrder),
});

export type ExploreRequest = UnwrapSchema<typeof ExploreRequest>;
