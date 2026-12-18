import { type Collection as DbCollection, ObjectId } from 'mongodb';
import {
  Collection,
  EntityAccessRole,
  type IAnnotation,
  type ICompilation,
  type IDigitalEntity,
  type IDocument,
  type IEntity,
  type IPhysicalEntity,
  type IUserData,
  ProfileType,
  isCompilation,
  isEntity,
  isUnresolved,
} from '@kompakkt/common';
import { recordDigitalEntityUpdate } from 'src/changelog';
import { err, log } from 'src/logger';
import {
  annotationCollection,
  compilationCollection,
  digitalEntityCollection,
  entityCollection,
  physicalEntityCollection,
  profileCollection,
} from 'src/mongo';
import { entitiesCache } from 'src/redis';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import { buildNextDocument } from 'src/util/changelog-diff';
import { MAX_PREVIEW_IMAGE_RESOLUTION, updatePreviewImage } from 'src/util/image-helpers';
import { stripUser } from 'src/util/userdata-transformation';
import { HookManager } from './hooks';
import { saveMetadataFiles } from 'src/util/save-metadata-files';
import type { AccessField, CreatorField, ProfileReference } from '@kompakkt/common';

type TransformFn<T> = (
  obj: ServerDocument<IDocument>,
  user: ServerDocument<IUserData>,
  actingProfile?: ProfileReference,
) => Promise<Partial<T>>;

/**
 * Stamp the acting user's profile reference onto their access entries, and
 * default the access field to the creator as sole owner when absent.
 */
const stampCreatorProfile = (
  access: AccessField | undefined,
  creator: CreatorField,
): AccessField => {
  const entries: AccessField = access?.length
    ? access
    : [
        {
          _id: creator._id,
          fullname: creator.fullname,
          username: creator.username,
          role: EntityAccessRole.owner,
          profile: creator.profile,
        },
      ];
  return entries.map(entry =>
    entry._id === creator._id ? { ...entry, profile: entry.profile ?? creator.profile } : entry,
  );
};

/**
 * Validate an associated-profile reference on a metadata person or institution:
 * the profile must exist and match the expected kind. Invalid references are
 * dropped so a stale link cannot block the save; an absent reference yields
 * null, which explicitly clears a previously stored link ($set never unsets).
 */
const validateProfileReference = async (
  reference: unknown,
  expectedType: ProfileType,
): Promise<ProfileReference | undefined> => {
  if (typeof reference !== 'object' || reference === null) return undefined;
  const { profileId, type } = reference as Partial<ProfileReference>;
  if (typeof profileId !== 'string' || !ObjectId.isValid(profileId) || type !== expectedType) {
    err(`Dropping invalid associated profile reference: ${JSON.stringify(reference)}`);
    return undefined;
  }
  const profile = await profileCollection.findOne(
    { _id: new ObjectId(profileId) },
    { projection: { _id: 1 } },
  );
  if (!profile) {
    err(`Dropping associated profile reference to missing profile ${profileId}`);
    return undefined;
  }
  return { profileId, type };
};

const isDocument = (obj?: unknown) =>
  !!obj && typeof obj === 'object' && !Array.isArray(obj) && Object.hasOwn(obj, '_id');

const flattenRecord = (obj?: Record<string, unknown>): Record<string, IDocument> => {
  if (!obj) return {};
  return Object.fromEntries(
    Object.entries(obj)
      .filter(
        (arr): arr is [string, string | IDocument] =>
          typeof arr[1] === 'string' || isDocument(arr[1]),
      )
      .map(([key, value]) => [key, flattenDocument(value)]),
  );
};

const flattenDocument = (obj: (Record<string, any> & IDocument) | string): IDocument => {
  return { _id: typeof obj === 'string' ? obj : obj._id } satisfies IDocument;
};

const transformAnnotation: TransformFn<IAnnotation> = async (body, user) => {
  const asAnnotation = body as unknown as Partial<IAnnotation>;

  try {
    asAnnotation!.body!.content!.relatedPerspective!.preview = await updatePreviewImage(
      asAnnotation!.body!.content!.relatedPerspective!.preview,
      'annotation',
      asAnnotation._id!,
      MAX_PREVIEW_IMAGE_RESOLUTION,
    );
  } catch (error) {
    err('Error updating preview image:', error);
  }

  return {
    ...asAnnotation,
    __updatedAt: Date.now(),
  };
};

const transformEntity: TransformFn<IEntity> = async (body, user, actingProfile) => {
  const asEntity = body as unknown as Partial<IEntity>;

  const userProfile = user.profiles.find(p => p.type === ProfileType.user)!;
  const profile = actingProfile ?? userProfile;
  const strippedUser: CreatorField = {
    ...stripUser(user),
    profile,
  };

  const digitalEntity = asEntity.relatedDigitalEntity?._id
    ? await digitalEntityCollection.findOne({
        _id: new ObjectId(asEntity.relatedDigitalEntity._id),
      })
    : undefined;

  const isNew = !(await entityCollection.findOne(
    { _id: new ObjectId(asEntity._id) },
    { projection: { _id: 1 } },
  ));
  // Creator stays immutable on edits; new documents are attributed to the caller under the acting profile
  const creator = isNew ? strippedUser : (asEntity.creator ?? strippedUser);
  const access = isNew ? stampCreatorProfile(asEntity.access, strippedUser) : asEntity.access;

  const digitalTitle = digitalEntity?.title?.trim();
  const name = (digitalTitle || asEntity.name || `Temp-${asEntity._id?.toString()}`).trim();

  return {
    __hits: asEntity.__hits ?? 0,
    __createdAt: asEntity.__createdAt ?? new ObjectId(asEntity._id).getTimestamp().getTime(),
    __updatedAt: Date.now(),
    __normalizedName: name.toLowerCase(),
    __annotationCount: Object.keys(asEntity.annotations || {}).length,
    __downloadable: asEntity.options?.allowDownload ?? false,
    __licenses:
      digitalEntity && 'licence' in digitalEntity
        ? [digitalEntity.licence]
        : (asEntity.__licenses ?? []),
    __mediaTypes: asEntity.__mediaTypes ?? (asEntity.mediaType ? [asEntity.mediaType] : []),
    _id: asEntity._id,
    annotations: flattenRecord(asEntity.annotations),
    dataSource: asEntity.dataSource,
    externalFile: asEntity.externalFile,
    files: asEntity.files,
    finished: asEntity.finished,
    mediaType: asEntity.mediaType,
    name: name,
    online: asEntity.online,
    processed: asEntity.processed,
    relatedDigitalEntity: flattenDocument({
      _id: digitalEntity?._id.toString() ?? new ObjectId().toString(),
    }),
    settings: {
      ...asEntity.settings!,
      preview:
        asEntity.settings?.preview && asEntity._id
          ? await updatePreviewImage(
              asEntity.settings?.preview,
              'entity',
              asEntity._id,
              MAX_PREVIEW_IMAGE_RESOLUTION,
            )
          : asEntity.settings?.preview!,
    },
    creator,
    access,
    options: asEntity.options ?? {
      allowDownload: false,
    },
    extensions: asEntity.extensions ?? {},
  };
};

/**
 * Agents (persons, institutions) are stored inline on their owning metadata
 * entity. The only cross-document concern left is their associated-profile
 * reference, which is validated the same way the old standalone transforms did.
 */
const validateAgentProfiles = async <T extends { profile?: ProfileReference | null }>(
  agents: T[] | undefined,
  expectedType: ProfileType,
): Promise<T[]> =>
  Promise.all(
    (agents ?? []).map(async agent => ({
      ...agent,
      profile: (await validateProfileReference(agent.profile, expectedType)) ?? null,
    })),
  );

const transformDigitalEntity: TransformFn<IDigitalEntity> = async body => {
  const asDigitalEntity = body as unknown as Partial<IDigitalEntity>;
  return {
    _id: asDigitalEntity._id,
    __updatedAt: Date.now(),
    biblioRefs: asDigitalEntity.biblioRefs ?? [],
    creation: asDigitalEntity.creation ?? [],
    description: asDigitalEntity.description ?? '',
    externalId: asDigitalEntity.externalId ?? [],
    dimensions: asDigitalEntity.dimensions ?? [],
    discipline: asDigitalEntity.discipline ?? [],
    externalLink: asDigitalEntity.externalLink ?? [],
    files: asDigitalEntity.files ?? [],
    licence: asDigitalEntity.licence ?? '',
    licenceAttribution: asDigitalEntity.licenceAttribution ?? '',
    metadata_files: await saveMetadataFiles(
      asDigitalEntity._id!,
      asDigitalEntity.metadata_files ?? [],
    ),
    objecttype: asDigitalEntity.objecttype ?? '',
    other: asDigitalEntity.other ?? [],
    statement: asDigitalEntity.statement ?? '',
    title: asDigitalEntity.title ?? '',
    type: asDigitalEntity.type ?? '',
    institutions: await validateAgentProfiles(
      asDigitalEntity.institutions,
      ProfileType.organization,
    ),
    persons: await validateAgentProfiles(asDigitalEntity.persons, ProfileType.user),
    tags: asDigitalEntity.tags ?? [],
    extensions: asDigitalEntity.extensions ?? {},
    ...(asDigitalEntity.phyObjs === undefined ? {} : { phyObjs: asDigitalEntity.phyObjs }),
  };
};

const transformCompilation: TransformFn<ICompilation> = async (body, user, actingProfile) => {
  const asCompilation = body as unknown as Partial<ICompilation>;

  // NOTE: We update the filterable properties using hook running in the background after save
  // This means that there might be a slight delay when filtering, but it should not be noticeable
  // and it avoids slowing down the save operation significantly
  // See: `src/jobs/ensure-filterable-properties.ts`

  const userProfile = user.profiles.find(p => p.type === ProfileType.user)!;
  const profile = actingProfile ?? userProfile;
  const strippedUser: CreatorField = {
    ...stripUser(user),
    profile,
  };

  const isNew = !(await compilationCollection.findOne(
    { _id: new ObjectId(asCompilation._id) },
    { projection: { _id: 1 } },
  ));
  const creator = isNew ? strippedUser : (asCompilation.creator ?? strippedUser);
  const access = isNew
    ? stampCreatorProfile(asCompilation.access, strippedUser)
    : asCompilation.access;

  return {
    __hits: asCompilation.__hits ?? 0,
    __createdAt:
      asCompilation.__createdAt ?? new ObjectId(asCompilation._id).getTimestamp().getTime(),
    __updatedAt: Date.now(),
    __normalizedName: asCompilation.name?.trim().toLowerCase() ?? '',
    __annotationCount: Object.keys(asCompilation.annotations || {}).length,
    __downloadable: asCompilation.__downloadable ?? false,
    __licenses: asCompilation.__licenses ?? [],
    __mediaTypes: asCompilation.__mediaTypes ?? [],
    _id: asCompilation._id,
    annotations: flattenRecord(asCompilation.annotations),
    description: asCompilation.description ?? '',
    entities: flattenRecord(asCompilation.entities),
    name: asCompilation.name ?? '',
    creator,
    access,
    online: asCompilation.online ?? true,
  };
};

const transformPhysicalEntity: TransformFn<IPhysicalEntity> = async body => {
  const asPhysicalEntity = body as unknown as Partial<IPhysicalEntity> & {
    _id?: string | ObjectId;
  };
  return {
    _id: asPhysicalEntity._id,
    __updatedAt: Date.now(),
    biblioRefs: asPhysicalEntity.biblioRefs ?? [],
    description: asPhysicalEntity.description ?? '',
    externalId: asPhysicalEntity.externalId ?? [],
    externalLink: asPhysicalEntity.externalLink ?? [],
    metadata_files: await saveMetadataFiles(
      asPhysicalEntity._id!,
      asPhysicalEntity.metadata_files ?? [],
    ),
    other: asPhysicalEntity.other ?? [],
    title: asPhysicalEntity.title ?? '',
    collection: asPhysicalEntity.collection ?? '',
    dimensions: asPhysicalEntity.dimensions ?? [],
    institutions: await validateAgentProfiles(
      asPhysicalEntity.institutions,
      ProfileType.organization,
    ),
    persons: await validateAgentProfiles(asPhysicalEntity.persons, ProfileType.user),
    place: {
      name: asPhysicalEntity.place?.name ?? '',
      geopolarea: asPhysicalEntity.place?.geopolarea ?? '',
      address: asPhysicalEntity.place?.address ?? {
        building: '',
        city: '',
        country: '',
        number: '',
        postcode: '',
        street: '',
      },
    },
    extensions: asPhysicalEntity.extensions ?? {},
  };
};

/**
 * Whether the pushed document is a plain `{ _id }` reference that needs no saving.
 *
 * Returns `boolean` rather than acting as an inline type guard: `isUnresolved`
 * narrows its argument to `IDocument`, i.e. `{ _id: any }`, which
 * `ServerDocument<IDocument>` structurally satisfies — so the negative branch
 * would collapse to `never` and every `obj._id` access below would fail to compile.
 */
const isUnresolvedDocument = (value: unknown): boolean => isUnresolved(value);

const createSaver = <T extends ServerDocument<T>>(
  collection: DbCollection<T>,
  transform: TransformFn<T>,
  additionalProcessing?: (
    obj: ServerDocument<IDocument>,
    userdata: ServerDocument<IUserData>,
    actingProfile?: ProfileReference,
  ) => Promise<unknown>,
  afterSaveObserver?: (context: {
    previousDoc?: T | null;
    savedDoc: T;
    userdata: ServerDocument<IUserData>;
    actingProfile?: ProfileReference;
  }) => unknown,
) => {
  return async (
    obj: ServerDocument<IDocument> | string | undefined,
    userdata: ServerDocument<IUserData>,
    actingProfile?: ProfileReference,
  ) => {
    if (!obj) {
      return false;
    }

    // Assume it is already saved and does not need to be saved
    if (typeof obj === 'string' || isUnresolvedDocument(obj)) {
      return true;
    }

    // If the _id is empty, create a new one
    if (obj._id.toString().length === 0) {
      obj._id = new ObjectId().toString();
    }

    log(`Running Saver for ${obj._id} to ${collection.collectionName}`);
    entitiesCache.del(`${collection.collectionName}::${obj._id}`);

    if (additionalProcessing) {
      log(`Running additional processing on ${collection.collectionName} ${obj._id}`);
      await additionalProcessing(obj, userdata, actingProfile).catch(error => {
        err(
          `Error running additional processing on ${collection.collectionName} ${obj._id}`,
          error,
        );
      });
      log(`Finished additional processing on ${collection.collectionName} ${obj._id}`);
    }
    log(`Transforming ${collection.collectionName} ${obj._id}`);
    const transformedPreHook = await transform(structuredClone(obj), userdata, actingProfile);
    log(`Transformed ${collection.collectionName} ${obj._id}`);

    log(`Running onTransform hooks ${collection.collectionName} ${obj._id}`);
    const transformed = (await HookManager.runHooks(
      collection.collectionName as Collection,
      'onTransform',
      transformedPreHook as T,
      userdata,
    )) as Partial<T>;
    log(`Finished onTransform hooks ${collection.collectionName} ${obj._id}`);

    log(`Saving ${collection.collectionName} ${obj._id}`);
    const previousDoc = afterSaveObserver
      ? ((await collection.findOne({ _id: new ObjectId(obj._id) } as any)) as T | null)
      : undefined;
    transformed._id = undefined;
    delete transformed._id;
    const saved = await collection
      .updateOne({ _id: new ObjectId(obj._id) } as any, { $set: transformed }, { upsert: true })
      .then(result => {
        log(`Saved ${collection.collectionName} ${obj._id}`, result);
        return result.modifiedCount + result.upsertedCount > 0 || result.matchedCount > 0;
      })
      .catch(error => {
        err(`Error saving ${collection.collectionName} ${obj._id}`, error);
        return false;
      });
    if (saved && afterSaveObserver) {
      const savedDoc = {
        ...(previousDoc ? buildNextDocument(previousDoc, transformed as Partial<T>) : transformed),
        _id: previousDoc ? previousDoc._id : obj._id,
      } as T;
      await Promise.resolve(
        afterSaveObserver({ previousDoc, savedDoc, userdata, actingProfile }),
      ).catch(error => {
        err(`Error in afterSave observer ${collection.collectionName} ${obj._id}`, error);
      });
    }
    log(`Running afterSave hooks ${collection.collectionName} ${obj._id}`);
    await HookManager.runHooks(
      collection.collectionName as Collection,
      'afterSave',
      { ...transformed, _id: obj._id } as T,
      userdata,
    );
    log(`Finished afterSave hooks ${collection.collectionName} ${obj._id}`);
    return saved;
  };
};

// TODO: Check strategies against old strategies, to see whats missing from transformers
const annotationSaver = createSaver(annotationCollection, transformAnnotation);

const compilationSaver = createSaver(
  compilationCollection,
  transformCompilation,
  async (obj, userdata, actingProfile) => {
    if (!isCompilation(obj)) return;
    return Promise.all([
      ...Object.values(obj.annotations).map(annotation =>
        annotationSaver(annotation, userdata, actingProfile),
      ),
      ...Object.values(obj.entities).map(entity => entitySaver(entity, userdata, actingProfile)),
    ]);
  },
);

const digitalEntitySaver = createSaver(
  digitalEntityCollection,
  transformDigitalEntity,
  undefined,
  async ({ previousDoc, savedDoc, userdata, actingProfile }) => {
    if (!previousDoc) return;
    await recordDigitalEntityUpdate({
      previousDoc: previousDoc as ServerDocument<IDigitalEntity>,
      nextDoc: savedDoc as ServerDocument<IDigitalEntity>,
      userdata,
      actingProfile,
    });
  },
);

const entitySaver = createSaver(
  entityCollection,
  transformEntity,
  async (obj, userdata, actingProfile) => {
    if (!isEntity(obj)) return;
    return Promise.all([
      ...Object.values(obj.annotations).map(annotation =>
        annotationSaver(annotation, userdata, actingProfile),
      ),
      digitalEntitySaver(obj.relatedDigitalEntity, userdata, actingProfile),
    ]);
  },
);

const physicalEntitySaver = createSaver(physicalEntityCollection, transformPhysicalEntity);

export const saveHandler = async ({
  collection,
  body,
  userdata,
  actingProfile,
}: {
  collection: Collection;
  body: IDocument;
  userdata: ServerDocument<IUserData>;
  actingProfile?: ProfileReference;
}) => {
  switch (collection) {
    case Collection.annotation:
      return annotationSaver(body, userdata, actingProfile);
    case Collection.compilation:
      return compilationSaver(body, userdata, actingProfile);
    case Collection.digitalentity:
      return digitalEntitySaver(body, userdata, actingProfile);
    case Collection.entity:
      return entitySaver(body, userdata, actingProfile);
    case Collection.physicalentity:
      return physicalEntitySaver(body, userdata, actingProfile);
  }
};
