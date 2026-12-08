import {
  Collection,
  isCompilation,
  isEntity,
  type IDigitalEntity,
  type IEntity,
} from '@kompakkt/common';
import { err } from 'src/logger';
import { digitalEntityCollection } from 'src/mongo';
import {
  RESOLVE_FULL_DEPTH,
  resolveCompilation,
  resolveEntity,
} from 'src/routers/modules/api.v1/resolving-strategies';
import { searchService } from 'src/search';
import { injectProfileNames } from 'src/search/profile-names';
import { findParentCompilations, findParentEntities } from 'src/util/cascade-helpers';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

const reindexResolvedEntities = async (parentEntities: ServerDocument<IEntity>[]) => {
  const compilationIds = new Set<string>();
  for (const entity of new Map(parentEntities.map(e => [e._id.toString(), e])).values()) {
    const resolved = await resolveEntity(entity, RESOLVE_FULL_DEPTH);
    if (!isEntity(resolved)) continue;
    await injectProfileNames(resolved);
    searchService.updateDocument(Collection.entity, resolved);

    for (const compilation of await findParentCompilations(resolved)) {
      const compilationId = compilation._id.toString();
      if (compilationIds.has(compilationId)) continue;
      compilationIds.add(compilationId);

      const resolvedCompilation = await resolveCompilation(compilation, RESOLVE_FULL_DEPTH);
      if (!isCompilation(resolvedCompilation)) continue;
      await injectProfileNames(resolvedCompilation);
      searchService.updateDocument(Collection.compilation, resolvedCompilation);
    }
  }
};

const reindexForDigitalEntities = async (
  digitalEntities: Array<ServerDocument<IDigitalEntity>>,
) => {
  const parentEntities = (
    await Promise.all(digitalEntities.map(digitalEntity => findParentEntities(digitalEntity)))
  ).flat();
  await reindexResolvedEntities(parentEntities);
};

/**
 * Re-indexes all entities whose metadata persons/institutions reference the
 * given profile ids, e.g. after a profile rename or deletion so indexed
 * displayNames stay in sync.
 */
export const reindexEntitiesForProfiles = async (profileIds: string[]): Promise<void> => {
  if (profileIds.length === 0) return;
  try {
    const digitalEntities = await digitalEntityCollection
      .find({
        $or: [
          { 'persons.profile.profileId': { $in: profileIds } },
          { 'institutions.profile.profileId': { $in: profileIds } },
          { 'phyObjs.persons.profile.profileId': { $in: profileIds } },
          { 'phyObjs.institutions.profile.profileId': { $in: profileIds } },
        ],
      })
      .toArray();
    await reindexForDigitalEntities(digitalEntities);
  } catch (error) {
    err(`Failed to re-index entities for changed profiles ${profileIds.join(', ')}:`, error);
  }
};
