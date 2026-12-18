import { Elysia, t } from 'elysia';
import { ObjectId } from 'mongodb';
import {
  Collection,
  CreatorFieldSchema,
  IDigitalEntitySchema,
  type IEntity,
  type IUserData,
  UserRank,
} from '@kompakkt/common';
import { err } from 'src/logger';
import { changelogCollection, digitalEntityCollection, entityCollection } from 'src/mongo';
import configServer from 'src/server.config';
import { authService } from 'src/routers/handlers/auth.service';
import { PermissionHelper } from 'src/routers/handlers/permission.service';
import { checkIsOwner } from 'src/routers/modules/user-management/users';
import { RouterTags } from 'src/routers/tags';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import { revertChangelogEntries } from 'src/util/changelog-replay';

const ChangelogActionSchema = t.Union([t.Literal('update'), t.Literal('delete')]);

const ChangelogListEntrySchema = t.Object({
  _id: t.String({ description: 'Changelog entry id, usable to reconstruct that state.' }),
  action: ChangelogActionSchema,
  timestamp: t.Number({ description: 'Timestamp of the change in epoch milliseconds.' }),
  editor: CreatorFieldSchema,
});

type EntityLookup =
  | { ok: true; entity: ServerDocument<IEntity> }
  | { ok: false; status: 400 | 403 | 404; message: string };

const canReadEntity = async (
  entity: ServerDocument<IEntity>,
  userdata: ServerDocument<IUserData> | undefined,
): Promise<boolean> => {
  if (entity.online === true) return true;
  if (!userdata) return false;
  if (userdata.role === UserRank.admin) return true;
  if (await checkIsOwner({ collection: Collection.entity, doc: entity, userdata })) return true;
  return !!(await PermissionHelper.getUserRoleInAccess(entity, userdata));
};

const findReadableEntity = async (
  entityId: string,
  userdata: ServerDocument<IUserData> | undefined,
): Promise<EntityLookup> => {
  if (!ObjectId.isValid(entityId)) {
    return { ok: false, status: 400, message: 'Invalid entity ID' };
  }
  const entity = (await entityCollection.findOne({
    _id: new ObjectId(entityId),
  })) as ServerDocument<IEntity> | null;
  if (!entity) return { ok: false, status: 404, message: 'Entity not found' };
  if (!(await canReadEntity(entity, userdata))) {
    return { ok: false, status: 403, message: 'You do not have access to this entity' };
  }
  return { ok: true, entity };
};

const getDigitalEntityId = (entity: ServerDocument<IEntity>): string | undefined => {
  const related = entity.relatedDigitalEntity as unknown;
  if (!related || typeof related !== 'object' || !('_id' in related)) return undefined;
  const id = (related as { _id?: unknown })._id;
  if (typeof id === 'string') return ObjectId.isValid(id) ? id : undefined;
  if (id instanceof ObjectId) return id.toHexString();
  return undefined;
};

const entityParams = t.Object({
  entityId: t.String({ description: 'Public entity identifier.' }),
});

export const changelogRouter = new Elysia()
  .use(configServer)
  .use(authService)
  .get(
    '/changelog/entity/:entityId',
    async ({ params: { entityId }, userdata, status }) => {
      try {
        const lookup = await findReadableEntity(entityId, userdata);
        if (!lookup.ok) return status(lookup.status, lookup.message);

        const digitalEntityId = getDigitalEntityId(lookup.entity);
        if (!digitalEntityId) return [];

        const entries = await changelogCollection
          .find({ type: Collection.digitalentity, entityId: digitalEntityId })
          .sort({ timestamp: -1, _id: -1 })
          .toArray();

        return entries.map(entry => ({
          _id: entry._id.toString(),
          action: entry.action,
          timestamp: entry.timestamp,
          editor: entry.editor,
        }));
      } catch (error) {
        err(`Failed to load changelog for entity ${entityId}:`, error);
        return status(500, 'Failed to load changelog');
      }
    },
    {
      params: entityParams,
      detail: {
        description:
          'Lists changelog entries for an entity in compact form, newest first. Diffs are omitted.',
        tags: [RouterTags['API V2']],
      },
      response: {
        200: t.Array(ChangelogListEntrySchema),
        400: t.Any(),
        403: t.Any(),
        404: t.Any(),
        500: t.Any(),
      },
    },
  )
  .get(
    '/changelog/entity/:entityId/state/:changelogId',
    async ({ params: { entityId, changelogId }, userdata, status }) => {
      try {
        if (!ObjectId.isValid(changelogId)) {
          return status(400, 'Invalid changelog ID');
        }
        const lookup = await findReadableEntity(entityId, userdata);
        if (!lookup.ok) return status(lookup.status, lookup.message);

        const digitalEntityId = getDigitalEntityId(lookup.entity);
        if (!digitalEntityId) return status(404, 'Digital entity not found');

        const target = await changelogCollection.findOne({
          _id: new ObjectId(changelogId),
          type: Collection.digitalentity,
          entityId: digitalEntityId,
        });
        if (!target) return status(404, 'Changelog entry not found');
        if (target.action === 'delete') {
          return status(404, 'Digital entity does not exist at this changelog entry');
        }

        const current = await digitalEntityCollection.findOne({
          _id: new ObjectId(digitalEntityId),
        });
        if (!current) return status(404, 'Digital entity not found');

        const entriesAfter = await changelogCollection
          .find({
            type: Collection.digitalentity,
            entityId: digitalEntityId,
            $or: [
              { timestamp: { $gt: target.timestamp } },
              { timestamp: target.timestamp, _id: { $gt: target._id } },
            ],
          })
          .sort({ timestamp: 1, _id: 1 })
          .toArray();

        const reconstructed = revertChangelogEntries(current, entriesAfter);
        reconstructed.__updatedAt = target.timestamp;
        return reconstructed;
      } catch (error) {
        err(
          `Failed to reconstruct digital entity for entity ${entityId} at changelog ${changelogId}:`,
          error,
        );
        return status(500, 'Failed to reconstruct digital entity');
      }
    },
    {
      params: t.Object({
        entityId: t.String({ description: 'Public entity identifier.' }),
        changelogId: t.String({ description: 'Changelog entry id representing the state.' }),
      }),
      detail: {
        description:
          'Reconstructs the digital entity as it existed at the given changelog entry, including that entry and all earlier changes.',
        tags: [RouterTags['API V2']],
      },
      response: {
        200: IDigitalEntitySchema,
        400: t.Any(),
        403: t.Any(),
        404: t.Any(),
        500: t.Any(),
      },
    },
  );
