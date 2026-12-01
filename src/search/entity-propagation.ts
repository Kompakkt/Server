import {
  Collection,
  isCompilation,
  isEntity,
  type IDigitalEntity,
  type IEntity,
} from '@kompakkt/common';
import { ObjectId } from 'mongodb';
import { err } from 'src/logger';
import { digitalEntityCollection, institutionCollection, personCollection } from 'src/mongo';
import {
  RESOLVE_FULL_DEPTH,
  resolveCompilation,
  resolveEntity,
} from 'src/routers/modules/api.v1/resolving-strategies';
import { searchService } from 'src/search';
import { injectProfileNames } from 'src/search/profile-names';
import { findParentCompilations, findParentEntities } from 'src/util/cascade-helpers';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

const idVariants = (id: string): Array<string | ObjectId> => {
  const variants: Array<string | ObjectId> = [id];
  if (ObjectId.isValid(id)) variants.push(new ObjectId(id));
  return variants;
};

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

const findDigitalEntitiesFor = (key: string, ids: string[]) =>
  digitalEntityCollection
    .find({
      $or: [
        { [key]: { $in: ids.flatMap(idVariants) } },
        { [`phyObjs.${key}`]: { $in: ids.flatMap(idVariants) } },
      ],
    })
    .toArray();

const reindexForDigitalEntities = async (
  digitalEntities: Array<ServerDocument<IDigitalEntity>>,
) => {
  const parentEntities = (
    await Promise.all(digitalEntities.map(digitalEntity => findParentEntities(digitalEntity)))
  ).flat();
  await reindexResolvedEntities(parentEntities);
};

export const reindexEntitiesForPersons = async (personIds: string[]): Promise<void> => {
  if (personIds.length === 0) return;
  try {
    await reindexForDigitalEntities(await findDigitalEntitiesFor('persons._id', personIds));
  } catch (error) {
    err(`Failed to re-index entities for changed persons ${personIds.join(', ')}:`, error);
  }
};

export const reindexEntitiesForInstitutions = async (institutionIds: string[]): Promise<void> => {
  if (institutionIds.length === 0) return;
  try {
    await reindexForDigitalEntities(
      await findDigitalEntitiesFor('institutions._id', institutionIds),
    );
  } catch (error) {
    err(
      `Failed to re-index entities for changed institutions ${institutionIds.join(', ')}:`,
      error,
    );
  }
};

/**
 * Re-indexes all entities whose metadata persons/institutions reference the
 * given profile ids, e.g. after a profile rename or deletion so indexed
 * displayNames stay in sync.
 */
export const reindexEntitiesForProfiles = async (profileIds: string[]): Promise<void> => {
  if (profileIds.length === 0) return;
  try {
    const [persons, institutions] = await Promise.all([
      personCollection
        .find({ 'profile.profileId': { $in: profileIds } }, { projection: { _id: 1 } })
        .toArray(),
      institutionCollection
        .find({ 'profile.profileId': { $in: profileIds } }, { projection: { _id: 1 } })
        .toArray(),
    ]);
    await Promise.all([
      reindexEntitiesForPersons(persons.map(person => person._id.toString())),
      reindexEntitiesForInstitutions(institutions.map(institution => institution._id.toString())),
    ]);
  } catch (error) {
    err(`Failed to re-index entities for changed profiles ${profileIds.join(', ')}:`, error);
  }
};
