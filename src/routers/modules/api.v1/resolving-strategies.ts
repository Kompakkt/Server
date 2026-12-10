import { type Collection as DbCollection, ObjectId } from 'mongodb';
import {
  Collection,
  type IAnnotation,
  type ICompilation,
  type IDigitalEntity,
  type IDocument,
  type IEntity,
  isAnnotation,
  isCompilation,
  isDigitalEntity,
  isDocument,
  isEntity,
  isUnresolved,
} from '@kompakkt/common';
import { err, log } from 'src/logger';
import {
  annotationCollection,
  compilationCollection,
  digitalEntityCollection,
  entityCollection,
} from 'src/mongo';
import { entitiesCache } from 'src/redis';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import { HookManager, type HookOptions } from './hooks';

type Resolvable<T> = ServerDocument<IDocument | T> | string | ObjectId;
type ResolveFn<T> = (
  obj: Resolvable<T>,
  depth: number,
  options?: HookOptions,
) => Promise<ServerDocument<T> | undefined>;

/**
 * Defines the maximum depth, if we ever need to pass the depth argument for full-depth resolving.
 * The maximum resolve depth possible is:
 * Compilation -> Entity -> DigitalEntity
 * With a depth of 10, we are safely above the actual maximum possible depth of 3.
 */
export const RESOLVE_FULL_DEPTH = 10;

const withStringId = <T extends { _id: string | ObjectId }>(entity: T): { _id: string } & T => ({
  ...entity,
  _id: entity._id.toString(),
});

/**
 * Resolves properties of an object and removes any properties that are falsy
 * @param obj
 * @param resolverFn
 * @param typeGuard
 */
const resolveObjectProperties = async <T>(
  obj: { [key: string]: unknown },
  resolverFn: ResolveFn<T>,
  typeGuard: (item: any) => item is T,
  depth: number,
): Promise<void> => {
  for (const [id, undetermined] of Object.entries(obj)) {
    if (!undetermined) continue;

    let item =
      typeof undetermined === 'object' && undetermined !== null && isDocument(undetermined)
        ? (undetermined as ServerDocument<T>)
        : undefined;

    item ??=
      typeof undetermined === 'string' || undetermined instanceof ObjectId
        ? ({ _id: new ObjectId(undetermined.toString()) } as ServerDocument<T>)
        : undefined;

    if (!item) continue;

    const resolved = await resolverFn(item, depth);
    if (resolved && typeGuard(resolved)) {
      obj[id] = withStringId(resolved);
    } else {
      delete obj[id];
    }
  }
};

/**
 * Resolves a document if it is unresolved
 * @param obj
 * @param collection
 * @param isTypeGuard
 * @returns
 */
const resolveDocument = async <T extends ServerDocument<T>>(
  obj: ServerDocument<IDocument | T>,
  collection: DbCollection<T>,
  isTypeGuard: (obj: any) => obj is T,
): Promise<ServerDocument<T> | undefined> => {
  const entity = isUnresolved(obj)
    ? await collection.findOne({ _id: new ObjectId(obj._id) } as any) // TODO: Figure out type error
    : isTypeGuard(obj)
      ? obj
      : undefined;
  if (!entity) {
    /*log(
      `Resolve diagnostics: resolveDocument(${collection.collectionName}, ${JSON.stringify(obj)}) resolved to nothing`,
    );*/
  }
  return entity || undefined;
};

/**
 * Creates a resolver for a specific collection.
 * @param collection
 * @param isTypeGuard
 * @param additionalProcessing
 * @returns
 */
const createResolver = <T extends ServerDocument<T>>(
  collection: DbCollection<T>,
  isTypeGuard: (obj: unknown) => obj is T,
  additionalProcessing?: (entity: ServerDocument<T>, depth: number) => Promise<T | undefined>,
): ResolveFn<T> => {
  // @ts-expect-error Unsure of correct typing, but it works
  return async (
    obj: ServerDocument<T>,
    depth: number = RESOLVE_FULL_DEPTH,
    options?: HookOptions,
  ) => {
    const skipCache = options?.skipWikibaseCache === true;
    const cachedEntity =
      obj?._id && !skipCache
        ? await entitiesCache
            .get<ServerDocument<T>>(`${collection.collectionName}::${obj._id}`)
            .catch(error => {
              err(`Error fetching entity from cache: ${error.toString()}`);
              return undefined;
            })
        : undefined;
    const entity =
      cachedEntity ??
      (await resolveDocument(obj, collection, isTypeGuard).catch(error => {
        err(`Error resolving document: ${error.toString()}`);
        return undefined;
      }));

    if (!entity) {
      /*log(
        `Resolve diagnostics: createResolver(${collection.collectionName}) returning undefined for ${JSON.stringify(obj)}`,
        );*/
      return undefined;
    }

    await entitiesCache.set(`${collection.collectionName}::${entity._id}`, entity).catch(error => {
      err(`Error caching document: ${error.toString()}`);
      return undefined;
    });

    const transformed = await HookManager.runHooks(
      collection.collectionName as Collection,
      'onResolve',
      entity,
      undefined,
      options,
    );
    transformed._id = entity._id; // Ensure _id remains of type ObjectId

    if (additionalProcessing && depth > 0) {
      return await additionalProcessing(transformed, depth - 1).catch(error => {
        err(`Failed running additional processing on entity: ${error.toString()}`);
        return undefined;
      });
    }

    return transformed;
  };
};

export const resolveAnnotation: ResolveFn<IAnnotation> = createResolver(
  annotationCollection,
  isAnnotation,
);

export const resolveDigitalEntity: ResolveFn<IDigitalEntity> = createResolver(
  digitalEntityCollection,
  isDigitalEntity,
);

export const resolveEntity: ResolveFn<IEntity> = createResolver(
  entityCollection,
  isEntity,
  async (entity, depth) => {
    await resolveObjectProperties(entity.annotations, resolveAnnotation, isAnnotation, depth);
    const seperateAnnotations = await annotationCollection
      .find({
        'target.source.relatedEntity': entity._id.toString(),
        '$or': [
          { 'target.source.relatedCompilation': { $exists: false } },
          { 'target.source.relatedCompilation': '' },
        ],
      })
      .toArray();
    for (const annotation of seperateAnnotations) {
      entity.annotations[annotation._id.toString()] = annotation as IAnnotation;
    }
    if (entity.relatedDigitalEntity && !isDigitalEntity(entity.relatedDigitalEntity)) {
      const resolved = await resolveDigitalEntity(entity.relatedDigitalEntity, depth);
      if (resolved) entity.relatedDigitalEntity = withStringId(resolved);
    }
    return entity;
  },
);

export const resolveCompilation: ResolveFn<ICompilation> = createResolver(
  compilationCollection,
  isCompilation,
  async (entity, depth) => {
    const seperateAnnotations = await annotationCollection
      .find({ 'target.source.relatedCompilation': entity._id.toString() })
      .toArray();
    for (const annotation of seperateAnnotations) {
      entity.annotations[annotation._id.toString()] = annotation as IAnnotation;
    }
    await resolveObjectProperties(entity.entities, resolveEntity, isEntity, depth);
    return entity;
  },
);

export const resolveAny = async <T extends Collection>(
  collection: T,
  obj: Parameters<ResolveFn<unknown>>[0],
  depth: number = RESOLVE_FULL_DEPTH,
): Promise<ServerDocument<IDocument> | undefined> => {
  switch (collection) {
    case Collection.entity:
      return resolveEntity(obj, depth);
    case Collection.annotation:
      return resolveAnnotation(obj, depth);
    case Collection.compilation:
      return resolveCompilation(obj, depth);
    case Collection.digitalentity:
      return resolveDigitalEntity(obj, depth);
    default:
      return undefined;
  }
};
