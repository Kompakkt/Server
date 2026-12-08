import { Elysia, t } from 'elysia';
import { ObjectId } from 'mongodb';
import {
  Collection,
  EntityAccessRole,
  ICompilationResolvedSchema,
  ICompilationSchema,
  IEntityResolvedSchema,
  IEntitySchema,
  IEntitySettingsSchema,
  IInstitutionSchema,
  IPersonSchema,
  IPhysicalEntitySchema,
  type IStrippedUserData,
  IStrippedUserDataSchema,
  ProfileType,
  UserRank,
  isAnnotation,
} from '@kompakkt/common';
import { isEntitySettings } from '@kompakkt/common';
import { err, info, log, warn } from 'src/logger';
import { collectionMap, digitalEntityCollection, entityCollection, userCollection } from 'src/mongo';
import { exploreCache } from 'src/redis';
import { ensureCompilationOnline } from 'src/jobs/ensure-compilation-online';
import configServer from 'src/server.config';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import { MAX_PREVIEW_IMAGE_RESOLUTION, updatePreviewImage } from 'src/util/image-helpers';
import { authService, signInBody } from './handlers/auth.service';
import { PermissionHelper, permissionService } from './handlers/permission.service';
import { deleteAny } from './modules/api.v1/deletion-strategies';
import {
  findSingleHandler,
  findSingleParams,
} from './modules/api.v1/find-in-collection';
import { resolveAny } from './modules/api.v1/resolving-strategies';
import { saveHandler } from './modules/api.v1/save-to-collection';
import { increasePopularity } from './modules/api.v2/increase-popularity';
import { makeUserOwnerOf } from './modules/user-management/users';
import { resolveProfileForUser } from './modules/user-management/profile-members';
import { RouterTags } from './tags';
import type {
  AccessField,
  AccessFieldEntry,
  CreatorField,
  IInstitution,
  IPerson,
  ProfileReference,
} from '@kompakkt/common';
import { AllCollectionsSchemaUnion } from 'src/types/schema-unions';

/**
 * Annotations are editable by anyone with access; metadata entities now carry
 * their agents inline, so editing them requires owner/editor rights.
 */
const isEditableType = (_e: unknown) => isAnnotation(_e);

const apiV1Router = new Elysia().use(configServer).group('/api/v1', app =>
  app
    .use(authService)
    .use(permissionService)
    .get(
      '/get/find/:collection/:identifier',
      async ({ params, userdata, request, server, status }) => {
        try {
          const result = await findSingleHandler(params, userdata).catch(error => {
            err(
              `Error finding single handler for ${params.collection} ${params.identifier}: ${error}`,
            );
            return undefined;
          });

          const validCollection =
            params.collection === Collection.entity || params.collection === Collection.compilation;
          if (result && validCollection) {
            try {
              void increasePopularity(result, params.collection, request, server);
            } catch (error) {
              warn(
                `Failed increasing popularity for ${params.collection} ${params.identifier}: ${error}`,
              );
            }
          }
          return result;
        } catch (error) {
          err(
            `Error in find single endpoint for ${params.collection} ${params.identifier}: ${error}`,
          );
          return status(500, 'Internal server error');
        }
      },
      {
        params: findSingleParams,
        detail: {
          description: 'Find a single entity in a collection by its identifier',
          tags: [RouterTags['API V1']],
        },
        response: {
          // While the findSingleHandler theoretically always tries to resolve, on initial upload the relatedDigitalEntity might not exist yet
          // Important: Resolved schema needs to precede unresolved schema, otherwise the resolved properties will be omitted
          200: t.Union([
            t.Undefined(),
            IEntityResolvedSchema,
            IEntitySchema,
            ICompilationResolvedSchema,
            ICompilationSchema,
          ]),
          500: t.Any(),
        },
      },
    )
    .get(
      '/get/agents',
      async ({ userdata, status }) => {
        if (!userdata) return status(401, 'User not authenticated');
        const user = await userCollection.findOne({ _id: new ObjectId(userdata._id) });
        if (!user) return status(404, 'Not Found');

        // Agents live inline on the digital entities of documents the user's
        // profiles can access (or created before profile stamping existed).
        const profileIds = (user.profiles ?? []).map(profile => profile.profileId);
        const userIdVariants = [userdata._id.toString(), new ObjectId(userdata._id)];
        const accessibleEntities = await entityCollection
          .find({
            $or: [
              { 'creator._id': { $in: userIdVariants } },
              { 'creator.profile.profileId': { $in: profileIds } },
              { 'access.profile.profileId': { $in: profileIds } },
              { 'access._id': { $in: userIdVariants } },
            ],
          })
          .project<{ relatedDigitalEntity?: { _id?: unknown } }>({
            'relatedDigitalEntity._id': 1,
          })
          .toArray();
        const digitalEntityIds = accessibleEntities
          .map(entity => entity.relatedDigitalEntity?._id)
          .filter((id): id is string => typeof id === 'string' && ObjectId.isValid(id));
        if (digitalEntityIds.length === 0) return { persons: [], institutions: [] };

        const digitalEntities = await digitalEntityCollection
          .find({ _id: { $in: digitalEntityIds.map(id => new ObjectId(id)) } })
          .project<{ persons?: unknown[]; institutions?: unknown[]; phyObjs?: { persons?: unknown[]; institutions?: unknown[] } | null }>({
            persons: 1,
            institutions: 1,
            'phyObjs.persons': 1,
            'phyObjs.institutions': 1,
          })
          .toArray();

        const seen = new Set<string>();
        const persons: IPerson[] = [];
        const institutions: IInstitution[] = [];
        for (const digitalEntity of digitalEntities) {
          const agentGroups: Array<Array<Record<string, unknown>>> = [
            (digitalEntity.persons ?? []) as Array<Record<string, unknown>>,
            (digitalEntity.institutions ?? []) as Array<Record<string, unknown>>,
            (digitalEntity.phyObjs?.persons ?? []) as Array<Record<string, unknown>>,
            (digitalEntity.phyObjs?.institutions ?? []) as Array<Record<string, unknown>>,
          ];
          for (const group of agentGroups) {
            for (const agent of group) {
              if (!agent || !('_id' in agent)) continue;
              const id = String(agent._id);
              if (seen.has(id)) continue;
              seen.add(id);
              if ('prename' in agent) persons.push(agent as unknown as IPerson);
              else if ('university' in agent) institutions.push(agent as unknown as IInstitution);
            }
          }
        }
        return { persons, institutions };
      },
      {
        detail: {
          description:
            'Get the persons and institutions (inline agents) available to the requesting user, aggregated over the digital entities of their accessible entities',
          tags: [RouterTags['API V1']],
        },
        response: {
          200: t.Object({
            persons: t.Array(IPersonSchema),
            institutions: t.Array(IInstitutionSchema),
          }),
          401: t.Any(),
          404: t.Any(),
        },
      },
    )
    .get(
      '/get/id',
      () => {
        return new ObjectId().toString();
      },
      {
        detail: {
          description: 'Get a new ObjectId',
          tags: [RouterTags['API V1']],
        },
        response: {
          200: t.String(),
        },
      },
    )
    .post(
      '/post/explore',
      async ({ status }) => {
        return status(
          410,
          'This endpoint is deprecated. Please use the API V2 Explore endpoint instead.',
        );
      },
      {
        body: t.Object({}),
        detail: {
          description:
            'Deprecation notice: This endpoint will be removed in the future. Switch to the API V2 Explore endpoint. Explore entities or compilations based on search criteria',
          deprecated: true,
          tags: [RouterTags['API V1']],
        },
        response: {
          410: t.Any(),
        },
      },
    )
    .post(
      '/post/remove/:collection/:identifier',
      async ({ status, params: { collection, identifier }, body: { username }, userdata }) => {
        const _id = ObjectId.isValid(identifier) ? new ObjectId(identifier).toString() : identifier;

        if (!userdata) return status(403, 'User not authenticated');
        const user = await userCollection.findOne({
          _id: new ObjectId(userdata._id),
        });
        if (!user) return status(404, 'Not Found');

        if (user.username !== username) {
          err('Entity removal failed due to username & session not matching');
          return status(403, 'Input username does not match username with current sessionID');
        }

        const success = await deleteAny({ _id, collection, userdata });
        if (!success) {
          const message = 'Entity removal failed';
          err(message);
          return status(500, message);
        }

        // entitiesCache.flush();

        const message = `Deleted ${collection} ${identifier}`;
        info(message);
        return { status: 'OK', message };
      },
      {
        params: t.Object({
          collection: t.Enum(Collection),
          identifier: t.String(),
        }),
        body: signInBody,
        verifyLoginData: true,
        hasRole: EntityAccessRole.owner,
        detail: {
          description: 'Remove an entity from a collection',
          tags: [RouterTags['API V1']],
        },
        response: {
          200: t.Object({ status: t.Literal('OK'), message: t.String() }),
          403: t.Any(),
          404: t.Any(),
          500: t.Any(),
        },
      },
    )
    .guard({ isLoggedIn: true }, app =>
      app
        .get(
          '/get/users',
          () => {
            return userCollection
              .aggregate<CreatorField>([
                {
                  $project: {
                    _id: { $toString: '$_id' },
                    username: 1,
                    fullname: 1,
                    profile: {
                      $first: {
                        $filter: {
                          input: '$profiles',
                          as: 'p',
                          cond: { $eq: ['$$p.type', ProfileType.user] },
                        },
                      },
                    },
                  },
                },
              ])
              .toArray();
          },
          {
            detail: {
              description: 'Get all users with stripped data',
              tags: [RouterTags['API V1']],
            },
            response: {
              200: t.Array(
                t.Intersect([
                  IStrippedUserDataSchema,
                  t.Object({
                    profile: t.Object({
                      type: t.Enum(ProfileType),
                      profileId: t.String(),
                    }),
                  }),
                ]),
              ),
            },
          },
        )
        .post(
          '/post/push/:collection',
          async ({ status, params: { collection }, body, userdata, userRole }) => {
            if (!body || typeof body !== 'object')
              return status(400, 'Body must be a non-null object');
            if (!userdata) return status(401, 'User not authenticated');
            const isDocument = (obj: unknown): obj is { _id: string } => {
              return typeof obj === 'object' && obj !== null && '_id' in obj;
            };
            if (!isDocument(body)) return status(400, 'Body must be an object with an _id field');
            const _id = body._id;
            const isValidObjectId = ObjectId.isValid(_id);
            const doesEntityExist = await (async () => {
              if (!isValidObjectId) return false;
              const result = await collectionMap[collection]?.findOne({
                _id: new ObjectId(_id),
              });
              return !!result;
            })();

            // Optional profile attribution: uploads can be made under one of the user's profiles
            const requestedProfileId = (() => {
              if (typeof body !== 'object' || body === null) return;
              const candidate = (body as Record<string, unknown>).profileId;
              return typeof candidate === 'string' ? candidate : undefined;
            })();
            delete (body as Record<string, unknown>).profileId;
            let actingProfile: ProfileReference | undefined;
            if (requestedProfileId) {
              const resolvedProfile = await resolveProfileForUser(userdata, requestedProfileId);
              if (!resolvedProfile) {
                return status(403, 'You do not have access to the requested profile');
              }
              if (!doesEntityExist && resolvedProfile.role === EntityAccessRole.viewer) {
                return status(403, 'Viewer membership cannot create content under this profile');
              }
              actingProfile = { profileId: resolvedProfile.profileId, type: resolvedProfile.type };
            }

            const canProceed = await (async (): Promise<boolean> => {
              // Creation always allowed here
              if (!doesEntityExist) return true;
              // Editable types can be edited by anyone
              if (isEditableType(body)) return true;
              const isLegacyOwner = PermissionHelper.isUserLegacyOwner(body, userdata);
              log(
                `Checking if user is owner of ${body._id} to ${collection}: { role: ${userRole}, isLegacyOwner: ${isLegacyOwner} }`,
              );
              // Owner can always edit
              if (isLegacyOwner) return true;
              if (userRole === EntityAccessRole.owner) return true;
              // Editors can edit certain collections
              if (
                PermissionHelper.isEditorCollection(collection) &&
                userRole === EntityAccessRole.editor
              )
                return true;

              if (collection === Collection.digitalentity) {
                // For digital entities, we allow editing if the user is an editor of the parent entity
                const parentEntity = await entityCollection.findOne({
                  'relatedDigitalEntity._id': { $in: [_id.toString(), new ObjectId(_id)] },
                });
                const hasParentPermission = await PermissionHelper.isUserMinimumRole(
                  parentEntity,
                  userdata,
                  EntityAccessRole.editor,
                );
                log(
                  `User has parent entity editor permission: ${hasParentPermission}, { parentEntity: ${parentEntity?._id} }`,
                );
                if (hasParentPermission) return true;
              }

              return false;
            })();
            if (!canProceed)
              return status(403, 'User does not have permission to edit this document');

            const saveResult = await saveHandler({
              collection,
              body,
              userdata,
              actingProfile,
            }).catch(error => {
              err(`Push diagnostics: saveHandler threw for ${collection} ${body._id}:`, error);
              return false;
            });
            log(
              `Push diagnostics: saveHandler returned ${saveResult ? 'SUCCESS' : 'FALSE'} for ${collection} ${body._id}`,
            );
            if (!saveResult) return status(500, 'Failed saving document');

            // Re-check derived visibility: a (re-)published compilation without
            // any publicly visible entity is unpublished again
            if (collection === Collection.compilation) {
              const savedCompilation = await collectionMap[collection]
                .findOne({ _id: new ObjectId(_id) })
                .catch(error => {
                  err(`Push diagnostics: failed re-fetching compilation ${_id}:`, error);
                  return undefined;
                });
              if (savedCompilation) {
                void ensureCompilationOnline(savedCompilation).catch(error => {
                  err(`Failed to ensure online state of compilation ${_id} after push:`, error);
                });
              }
            }

            if (!doesEntityExist) {
              log(`Making user owner of ${body._id} to ${collection}`);
              await makeUserOwnerOf({ docs: body, collection, userdata, actingProfile }).catch(
                error => {
                  err(`Error making user owner of ${body._id} to ${collection}`, error);
                },
              );
            }

            log(
              `Push diagnostics: before resolveAny of ${collection} ${body._id} (profileId: ${actingProfile?.profileId ?? 'none'})`,
            );
            const resolveResult = await resolveAny(collection, {
              _id: body._id,
            }).catch(error => {
              err(`Push diagnostics: resolveAny threw for ${collection} ${body._id}:`, error);
              return undefined;
            });
            log(
              `Push diagnostics: resolveAny returned ${resolveResult ? 'a document' : 'UNDEFINED'} for ${collection} ${body._id}`,
            );
            if (!resolveResult) return status(500, 'Failed resolving saved document');

            void exploreCache.flush();

            return resolveResult;
          },
          {
            params: t.Object({
              collection: t.Enum(Collection),
            }),
            body: t.Partial(AllCollectionsSchemaUnion),
            detail: {
              description: 'Push an entity to a collection',
              tags: [RouterTags['API V1']],
            },
            response: {
              200: AllCollectionsSchemaUnion,
              400: t.Any(),
              401: t.Any(),
              403: t.Any(),
              500: t.Any(),
            },
          },
        )
        .post(
          '/post/settings/:identifier',
          async ({ status, params: { identifier }, body, userdata }) => {
            if (!userdata) return status(401, 'User not authenticated');
            if (!body || !isEntitySettings(body)) return status(400, 'Invalid body');
            const { profileId, ...settingsBody } = body as typeof body & {
              profileId?: string;
            };
            const preview = settingsBody.preview;
            const entity = await entityCollection.findOne({
              _id: new ObjectId(identifier),
            });
            if (!entity) return status(404, 'Entity not found');

            const hasAccess =
              userdata.role === UserRank.admin ||
              (await PermissionHelper.isUserMinimumRole(
                entity,
                userdata,
                EntityAccessRole.editor,
                profileId,
              ));

            if (!hasAccess) return status(403, 'User does not have permission to edit this entity');

            // Save preview to file, if not yet done
            const finalImagePath = await updatePreviewImage(
              preview,
              'entity',
              entity._id.toString(),
              MAX_PREVIEW_IMAGE_RESOLUTION,
            );

            // Overwrite old settings
            const settings = { ...settingsBody, preview: finalImagePath };
            const result = await entityCollection.updateOne(
              { _id: new ObjectId(entity._id.toString()) },
              { $set: { settings: { ...entity.settings, ...settings } } },
            );

            if (!result || result.modifiedCount !== 1) return status(500, 'Internal Server Error');

            return settings;
          },
          {
            params: t.Object({
              identifier: t.String(),
            }),
            body: t.Partial(IEntitySettingsSchema),
            response: {
              200: IEntitySettingsSchema,
              400: t.Any(),
              401: t.Any(),
              403: t.Any(),
              404: t.Any(),
              500: t.Any(),
            },
            detail: {
              description: 'Update settings of an entity',
              tags: [RouterTags['API V1']],
            },
            isLoggedIn: true,
          },
        ),
    ),
);

export default apiV1Router;
