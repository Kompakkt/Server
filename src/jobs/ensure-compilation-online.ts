import { ObjectId } from 'mongodb';
import { Collection, type ICompilation, type IEntity } from '@kompakkt/common';
import { err, log } from 'src/logger';
import {
  compilationCollection,
  entityCollection,
  migrationCollection,
  Migrations,
} from 'src/mongo';
import { HookManager } from 'src/routers/modules/api.v1/hooks';
import { exploreCache } from 'src/redis';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

const extractContainedEntityIds = (compilation: {
  entities: Record<string, unknown>;
}): ObjectId[] => {
  const ids: ObjectId[] = [];
  for (const entry of Object.values(compilation.entities)) {
    if (typeof entry !== 'object' || entry === null || !('_id' in entry)) continue;
    const raw = (entry as { _id: string | ObjectId })._id;
    if (typeof raw === 'string' && ObjectId.isValid(raw)) ids.push(new ObjectId(raw));
    else if (raw instanceof ObjectId) ids.push(raw);
  }
  return ids;
};

/**
 * An entity is publicly visible when it is listed in explore: published and finished.
 * See `src/routers/modules/api.v2/explore.ts`.
 */
const hasPublicEntity = async (compilation: ServerDocument<ICompilation>): Promise<boolean> => {
  const ids = extractContainedEntityIds(compilation);
  if (ids.length === 0) return false;
  const publicEntity = await entityCollection.findOne(
    { _id: { $in: ids }, online: true, finished: true },
    { projection: { _id: 1 } },
  );
  return !!publicEntity;
};

/**
 * Unpublishes a compilation when none of its contained entities is publicly
 * visible anymore. Only ever flips `online` from true to false; publishing a
 * compilation is always an explicit action by its owner.
 * Returns true when the compilation was unpublished.
 */
export const ensureCompilationOnline = async (
  compilation: ServerDocument<ICompilation>,
): Promise<boolean> => {
  if (compilation.online !== true) return false;
  if (await hasPublicEntity(compilation)) return false;

  const updateResult = await compilationCollection.updateOne(
    { _id: compilation._id, online: true },
    { $set: { online: false } },
  );
  if (updateResult.modifiedCount === 0) return false;

  log(
    `Compilation ${compilation._id.toString()} has no publicly visible entities, unpublishing it`,
  );
  void exploreCache.flush();
  // TODO: Notify the owner in the frontend that their compilation was unpublished; needs a notification pattern
  return true;
};

/** Unpublishes every parent compilation of an entity that has no publicly visible entity left. */
export const updateParentCompilationsOnline = async (entity: ServerDocument<IEntity>) => {
  const compilations = await compilationCollection
    .find({ [`entities.${entity._id.toString()}`]: { $exists: true }, online: true })
    .toArray();
  for (const compilation of compilations) {
    await ensureCompilationOnline(compilation).catch(error => {
      err(
        `Failed to ensure online state of compilation ${compilation._id.toString()} after entity ${entity._id.toString()} save:`,
        error,
      );
    });
  }
};

HookManager.addHook({
  collection: Collection.entity,
  type: 'afterSave',
  callback: async (entity: ServerDocument<IEntity>) => {
    queueMicrotask(() => {
      updateParentCompilationsOnline(entity).catch(error => {
        err(
          `Failed to update parent compilations online state after entity ${entity._id.toString()} save:`,
          error,
        );
      });
    });
    return entity;
  },
});

/**
 * Unpublishes all existing online compilations that contain no publicly visible entity.
 */
export const migrateCompilationOnlineFromContents = async () => {
  const migrated = await migrationCollection.findOne({
    name: Migrations.migrateCompilationOnlineFromContents,
  });
  if (migrated) return;

  let unpublished = 0;
  const cursor = compilationCollection.find({ online: true });
  for await (const compilation of cursor) {
    const changed = await ensureCompilationOnline(compilation).catch(error => {
      err(`Failed to migrate online state of compilation ${compilation._id.toString()}:`, error);
      return false;
    });
    if (changed) unpublished += 1;
  }

  log(`Unpublished ${unpublished} compilations without publicly visible entities`);
  await migrationCollection.insertOne({
    name: Migrations.migrateCompilationOnlineFromContents,
    completedAt: Date.now(),
  });
};
