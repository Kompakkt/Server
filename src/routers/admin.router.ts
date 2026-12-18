import { Elysia, t, type TSchema } from 'elysia';
import { Collection, ObjectId, type Document, type Filter } from 'mongodb';
import { randomBytes } from 'node:crypto';
import {
  IEntitySchema,
  isUserRank,
  IUserDataSchema,
  UserRank,
  UserFlagEnumSchema,
  Collection as EntityCollection,
} from '@kompakkt/common';
import { validateDocuments } from 'src/util/schema-validator';
import { Configuration } from 'src/configuration';
import {
  emailChangedTemplate,
  passwordResetRequestTemplate,
  userroleUpdatedTemplate,
} from 'src/emails';
import { sendReactMail } from 'src/mailer';
import {
  annotationCollection,
  compilationCollection,
  entityCollection,
  userCollection,
  userTokenCollection,
} from 'src/mongo';
import configServer from 'src/server.config';
import { authService, signInBody } from './handlers/auth.service';
import { RESOLVE_FULL_DEPTH, resolveEntity } from './modules/api.v1/resolving-strategies';
import { resolveUsersDataObject } from './modules/user-management/users';
import { updateParentCompilationsOnline } from 'src/jobs/ensure-compilation-online';
import { RouterTags } from './tags';
import { getMailDomainFromPublicURL } from 'src/util/get-mail-domain';
import {
  AccountEventActorKind,
  AccountEventSource,
  AccountEventType,
} from 'src/types/account-events';
import {
  deleteAccountEvent,
  escapeRegExp,
  isValidMail,
  makeAccountEventActor,
  recordAccountEvent,
} from 'src/util/account-events';
import { err, info } from 'src/logger';

const gatherDbCollectionStats = async <T extends Document>(
  collection: Collection<T>,
  filter: Filter<T> = {},
) => {
  const items = await collection.find(filter).toArray();
  const creationDates = items.map(item => new ObjectId(item._id).getTimestamp());

  // Yearly stats
  const byYear = creationDates.reduce(
    (acc, item) => {
      const year = item.getFullYear();
      acc[year] = (acc[year] || 0) + 1;
      return acc;
    },
    {} as Record<number, number>,
  );

  // Year to date
  const currentYear = new Date().getFullYear();
  const currentYearCount = byYear[currentYear] || 0;

  // Past month
  const currentMonth = new Date().getMonth();
  const currentMonthCount = creationDates.filter(date => date.getMonth() === currentMonth).length;

  // Past week
  const currentWeek = Math.floor(new Date().getTime() / (7 * 24 * 60 * 60 * 1000));
  const currentWeekCount = creationDates.filter(
    date => Math.floor(date.getTime() / (7 * 24 * 60 * 60 * 1000)) === currentWeek,
  ).length;

  // Average per year
  const averagePerYear =
    Object.values(byYear).reduce((acc, count) => acc + count, 0) / Object.keys(byYear).length;

  return { byYear, currentYearCount, averagePerYear, currentMonthCount, currentWeekCount };
};

const DbCollectionStatsSchema = t.Object({
  byYear: t.Record(t.Number(), t.Number()),
  currentYearCount: t.Number(),
  averagePerYear: t.Number(),
  currentMonthCount: t.Number(),
  currentWeekCount: t.Number(),
});

const UsageCountSchema = t.Object({
  total: t.Number(),
  online: t.Number(),
  annotations: t.Number(),
});

const gatherUsageCounts = async <T extends Document>(collection: Collection<T>) => {
  const [stats] = await collection
    .aggregate<{ total: number; online: number; annotations: number }>([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          online: { $sum: { $cond: [{ $eq: ['$online', true] }, 1, 0] } },
          annotations: {
            $sum: {
              $cond: [{ $eq: ['$online', true] }, { $ifNull: ['$__annotationCount', 0] }, 0],
            },
          },
        },
      },
    ])
    .toArray();
  if (!stats) return { total: 0, online: 0, annotations: 0 };
  return { total: stats.total, online: stats.online, annotations: stats.annotations };
};

const adminRouter = new Elysia()
  .use(configServer)
  .use(authService)
  .group('/admin', { body: signInBody, isAdmin: true }, group =>
    group
      .post(
        '/digest',
        async ({ query: { from, to, finished, restricted }, status }) => {
          // Check if timespan is larger than 31 days
          if (to - from > 31 * 24 * 60 * 60 * 1000) return status(400, 'Range too large');

          const entities = await entityCollection
            .find({
              __createdAt: { $gte: from, $lte: to },
              ...(finished !== undefined ? { finished: true } : {}),
              ...(restricted !== undefined ? { online: false } : {}),
            })
            .toArray();
          const resolvedEntities = await Promise.all(entities.map(e => resolveEntity(e, 0)));
          return resolvedEntities;
        },
        {
          response: {
            200: t.Array(IEntitySchema),
            400: t.Any(),
          },
          query: t.Object({
            from: t.Number(),
            to: t.Number(),
            finished: t.Optional(t.String()),
            restricted: t.Optional(t.String()),
          }),
          detail: {
            description: 'Get a digest of entities created within a specific time range',
            tags: [RouterTags.Admin],
          },
        },
      )
      .post(
        '/reports/yearly-usage',
        async () => {
          const entities = await gatherDbCollectionStats(entityCollection);
          const finishedEntities = await gatherDbCollectionStats(entityCollection, {
            finished: true,
          });
          const onlineEntities = await gatherDbCollectionStats(entityCollection, { online: true });
          const compilations = await gatherDbCollectionStats(compilationCollection);
          const onlineCompilations = await gatherDbCollectionStats(compilationCollection, {
            online: true,
          });
          const users = await gatherDbCollectionStats(userCollection);
          const annotations = await gatherDbCollectionStats(annotationCollection);

          return {
            entities,
            finishedEntities,
            onlineEntities,
            compilations,
            onlineCompilations,
            users,
            annotations,
          };
        },
        {
          detail: {
            description: 'Get statistics about the database collections by year',
            tags: [RouterTags.Admin],
          },
          response: {
            200: t.Object({
              entities: DbCollectionStatsSchema,
              finishedEntities: DbCollectionStatsSchema,
              onlineEntities: DbCollectionStatsSchema,
              compilations: DbCollectionStatsSchema,
              onlineCompilations: DbCollectionStatsSchema,
              users: DbCollectionStatsSchema,
              annotations: DbCollectionStatsSchema,
            }),
          },
        },
      )
      .post(
        '/reports/total-usage',
        async () => {
          const [users, entities, compilations] = await Promise.all([
            userCollection.countDocuments({}),
            gatherUsageCounts(entityCollection),
            gatherUsageCounts(compilationCollection),
          ]);
          return { users, entities, compilations };
        },
        {
          detail: {
            description:
              'Get usage report: number of registered users, total and online entity/compilation counts, and annotation counts summed from __annotationCount of online entities and compilations',
            tags: [RouterTags.Admin],
          },
          response: {
            200: t.Object({
              users: t.Number(),
              entities: UsageCountSchema,
              compilations: UsageCountSchema,
            }),
          },
        },
      )
      .post(
        '/getusers',
        async ({ status }) => {
          const allAccounts = await userCollection
            .find(
              {},
              {
                projection: {
                  sessionID: 0,
                  rank: 0,
                  prename: 0,
                  surname: 0,
                },
              },
            )
            .toArray()
            .catch(err => {
              info(`Error fetching users for admin`, err);
              return undefined;
            });
          if (!allAccounts) return status(500, 'Internal Server Error');
          return allAccounts;
        },
        {
          detail: {
            description: 'Get all users with limited data',
            tags: [RouterTags.Admin],
          },
          response: {
            200: t.Array(t.Omit(IUserDataSchema, ['sessionID', 'rank', 'prename', 'surname'])),
            500: t.Any(),
          },
        },
      )
      .post(
        '/getuser/:identifier',
        async ({ status, params: { identifier } }) => {
          const user = await userCollection.findOne(
            { _id: new ObjectId(identifier) },
            { projection: { sessionID: 0, rank: 0, prename: 0, surname: 0 } },
          );
          if (!user) return status(404, 'User not found');

          const userWithData = resolveUsersDataObject(user);
          return userWithData;
        },
        {
          params: t.Object({
            identifier: t.String(),
          }),
          detail: {
            description: 'Get a specific user by identifier with limited data',
            tags: [RouterTags.Admin],
          },
          response: {
            200: IUserDataSchema,
            404: t.Any(),
          },
        },
      )
      .post(
        '/promoteuser',
        async ({ status, body: { identifier, role }, userdata }) => {
          if (!userdata) return status(403, 'Forbidden');
          const _id = new ObjectId(identifier);

          const user = await userCollection.findOne({ _id });
          if (!user) return status(404, 'Not Found');

          const event = await recordAccountEvent({
            user,
            eventType: AccountEventType.roleChanged,
            source: AccountEventSource.adminApi,
            actor: makeAccountEventActor(userdata, AccountEventActorKind.admin),
            before: { role: user.role },
            after: { role },
          }).catch(error => {
            err('Failed recording role change event:', error);
            return undefined;
          });
          if (!event) return status(500, 'Internal Server Error');

          const updateResult = await userCollection.updateOne({ _id }, { $set: { role } });
          if (!updateResult.acknowledged) {
            await deleteAccountEvent(event._id);
            return status(500, 'Internal Server Error');
          }

          if (Configuration.Mailer?.Target && isUserRank(user.role)) {
            void sendReactMail({
              from: Configuration.Mailer.Target.contact,
              to: user.mail,
              subject: 'Your Kompakkt status has been updated',
              jsx: userroleUpdatedTemplate({
                prename: user.prename,
                prevRole: user.role,
                newRole: role,
              }),
            });
          }

          return { status: 'OK' };
        },
        {
          body: t.Object({
            identifier: t.String(),
            role: t.Enum(UserRank),
          }),
          detail: {
            description: 'Promote a user to a different role',
            tags: [RouterTags.Admin],
          },
          response: {
            200: t.Object({ status: t.String() }),
            403: t.Any(),
            404: t.Any(),
            500: t.Any(),
          },
        },
      )
      .post(
        '/togglepublished',
        async ({ status, body: { identifier } }) => {
          const _id = new ObjectId(identifier);
          const entity = await entityCollection.findOne({ _id });
          if (!entity) return status(404, 'Not Found');

          const isEntityOnline: boolean = !!entity.online;
          const updateResult = await entityCollection.updateOne(
            { _id },
            {
              $set: { online: !isEntityOnline },
            },
          );
          if (!updateResult) return status(500, 'Internal Server Error');

          void updateParentCompilationsOnline(entity).catch(error => {
            err(
              `Failed to update parent compilations online state after toggling entity ${identifier}:`,
              error,
            );
          });

          return resolveEntity({ _id }, RESOLVE_FULL_DEPTH);
        },
        {
          body: t.Object({
            identifier: t.String(),
          }),
          detail: {
            description: 'Toggle the online/published status of an entity',
            tags: [RouterTags.Admin],
          },
          response: {
            200: IEntitySchema,
            404: t.Any(),
            500: t.Any(),
          },
        },
      )
      .post(
        '/resetpassword/:username',
        async ({ status, params: { username }, userdata }) => {
          if (!userdata) return status(403, 'Forbidden');
          const user = await userCollection.findOne({ username });
          if (!user) return status(404, 'User not found');

          const event = await recordAccountEvent({
            user,
            eventType: AccountEventType.adminPasswordResetRequested,
            source: AccountEventSource.adminApi,
            actor: makeAccountEventActor(userdata, AccountEventActorKind.admin),
            metadata: { requestedByAdministrator: true },
          }).catch(error => {
            err('Failed recording admin password reset event:', error);
            return undefined;
          });
          if (!event) return status(500, 'Internal Server Error');

          const resetToken = randomBytes(32).toString('hex');
          const tokenExpiration = Date.now() + 86400000; // 24 hours

          const updateResult = await userTokenCollection.updateOne(
            { username },
            { $set: { resetToken, tokenExpiration } },
            { upsert: true },
          );
          if (!updateResult.acknowledged) {
            await deleteAccountEvent(event._id);
            return status(500, 'Internal Server Error');
          }

          const success = await sendReactMail({
            from: `noreply@${getMailDomainFromPublicURL()}`,
            to: user.mail,
            subject: 'Kompakkt password reset request',
            jsx: passwordResetRequestTemplate({
              prename: user.prename,
              resetToken,
              requestedByAdministrator: true,
            }),
          });
          if (!success) {
            await deleteAccountEvent(event._id);
            return status(500, 'Internal Server Error');
          }

          return { status: 'OK' };
        },
        {
          params: t.Object({
            username: t.String(),
          }),
          detail: {
            description: 'Request a password reset for a user by username',
            tags: [RouterTags.Admin],
          },
          response: {
            200: t.Object({ status: t.String() }),
            403: t.Any(),
            404: t.Any(),
            500: t.Any(),
          },
        },
      )
      .post(
        '/setuserflags',
        async ({ status, body: { identifier, flags }, userdata }) => {
          if (!userdata) return status(403, 'Forbidden');
          const _id = new ObjectId(identifier);

          const user = await userCollection.findOne({ _id });
          if (!user) return status(404, 'Not Found');

          const event = await recordAccountEvent({
            user,
            eventType: AccountEventType.flagsChanged,
            source: AccountEventSource.adminApi,
            actor: makeAccountEventActor(userdata, AccountEventActorKind.admin),
            before: { flags: user.flags ?? [] },
            after: { flags },
          }).catch(error => {
            err('Failed recording flag change event:', error);
            return undefined;
          });
          if (!event) return status(500, 'Internal Server Error');

          const updateResult = await userCollection.updateOne({ _id }, { $set: { flags } });
          if (!updateResult.acknowledged) {
            await deleteAccountEvent(event._id);
            return status(500, 'Internal Server Error');
          }

          return { status: 'OK' as const };
        },
        {
          body: t.Object({
            identifier: t.String(),
            flags: t.Array(UserFlagEnumSchema),
          }),
          response: {
            200: t.Object({ status: t.Literal('OK') }),
            403: t.Any(),
            404: t.Any(),
            500: t.Any(),
          },
          detail: {
            description: 'Set permission flags for a user',
            tags: [RouterTags.Admin],
          },
        },
      )
      .post(
        '/changeuseremail',
        async ({ status, body: { identifier, mail, reason, ticketRef }, userdata }) => {
          if (!userdata) return status(403, 'Forbidden');
          if (!ObjectId.isValid(identifier)) return status(400, 'Invalid user identifier');

          const _id = new ObjectId(identifier);
          const newMail = mail.trim();
          if (!isValidMail(newMail)) return status(400, 'Invalid email address');

          const user = await userCollection.findOne({ _id });
          if (!user) return status(404, 'User not found');
          if (user.mail.trim().toLowerCase() === newMail.toLowerCase()) {
            return status(400, 'New email matches current email');
          }

          const existingUser = await userCollection.findOne({
            _id: { $ne: _id },
            mail: { $regex: `^${escapeRegExp(newMail)}$`, $options: 'i' },
          });
          if (existingUser) return status(409, 'Email address already in use');

          const event = await recordAccountEvent({
            user,
            eventType: AccountEventType.emailChanged,
            source: AccountEventSource.adminApi,
            actor: makeAccountEventActor(userdata, AccountEventActorKind.admin),
            reason,
            ticketRef,
            before: { mail: user.mail },
            after: { mail: newMail },
          }).catch(error => {
            err('Failed recording email change event:', error);
            return undefined;
          });
          if (!event) return status(500, 'Internal Server Error');

          const updateResult = await userCollection.updateOne({ _id }, { $set: { mail: newMail } });
          if (!updateResult.acknowledged) {
            await deleteAccountEvent(event._id);
            return status(500, 'Internal Server Error');
          }

          const success = await sendReactMail({
            from: `noreply@${getMailDomainFromPublicURL()}`,
            to: newMail,
            subject: 'Your Kompakkt email address has been changed',
            jsx: emailChangedTemplate({ prename: user.prename, mail: newMail }),
          });
          if (!success) return status(500, 'Failed sending notification mail');

          return { status: 'OK' as const };
        },
        {
          body: t.Object({
            identifier: t.String(),
            mail: t.String(),
            reason: t.Optional(t.String()),
            ticketRef: t.Optional(t.String()),
          }),
          detail: {
            description: 'Change the email address of a user and notify the new address',
            tags: [RouterTags.Admin],
          },
          response: {
            200: t.Object({ status: t.Literal('OK') }),
            400: t.Any(),
            403: t.Any(),
            404: t.Any(),
            409: t.Any(),
            500: t.Any(),
          },
        },
      )
      .post(
        '/logoutuser',
        async ({ status, body: { identifier, reason, ticketRef }, userdata }) => {
          if (!userdata) return status(403, 'Forbidden');
          if (!ObjectId.isValid(identifier)) return status(400, 'Invalid user identifier');

          const _id = new ObjectId(identifier);
          const user = await userCollection.findOne({ _id });
          if (!user) return status(404, 'User not found');

          const currentTokenVersion = user.tokenVersion ?? 0;
          const event = await recordAccountEvent({
            user,
            eventType: AccountEventType.sessionInvalidated,
            source: AccountEventSource.adminApi,
            actor: makeAccountEventActor(userdata, AccountEventActorKind.admin),
            reason,
            ticketRef,
            before: { tokenVersion: currentTokenVersion },
            after: { tokenVersion: currentTokenVersion + 1 },
          }).catch(error => {
            err('Failed recording session invalidation event:', error);
            return undefined;
          });
          if (!event) return status(500, 'Internal Server Error');

          const updateResult = await userCollection.updateOne(
            { _id },
            { $inc: { tokenVersion: 1 } },
          );
          if (!updateResult.acknowledged) {
            await deleteAccountEvent(event._id);
            return status(500, 'Internal Server Error');
          }

          return { status: 'OK' as const };
        },
        {
          body: t.Object({
            identifier: t.String(),
            reason: t.Optional(t.String()),
            ticketRef: t.Optional(t.String()),
          }),
          detail: {
            description: 'Invalidate all sessions for a user by incrementing tokenVersion',
            tags: [RouterTags.Admin],
          },
          response: {
            200: t.Object({ status: t.Literal('OK') }),
            400: t.Any(),
            403: t.Any(),
            404: t.Any(),
            500: t.Any(),
          },
        },
      )
      .post('/validate-schema', async ({ body }) => validateDocuments(body), {
        body: t.Object({
          collection: t.Optional(
            t.UnionEnum([
              EntityCollection.annotation,
              EntityCollection.compilation,
              EntityCollection.digitalentity,
              EntityCollection.entity,
              EntityCollection.physicalentity,
            ]),
          ),
          limit: t.Optional(t.Number({ minimum: 1, maximum: 10000 })),
          skip: t.Optional(t.Number({ minimum: 0 })),
          invalidOnly: t.Optional(t.Boolean()),
        }),
        response: {
          200: t.Object({
            totalChecked: t.Number(),
            totalInvalid: t.Number(),
            results: t.Array(
              t.Object({
                collection: t.String(),
                documentId: t.String(),
                valid: t.Boolean(),
                issues: t.Array(
                  t.Object({
                    path: t.String(),
                    message: t.String(),
                    value: t.Optional(t.Any()),
                    expectedType: t.Optional(t.String()),
                  }),
                ),
              }),
            ),
          }),
        },
        detail: {
          description:
            'Read documents from the entitiesrepository database and validate them against the matching TypeBox schema from @kompakkt/common. Returns a per-document list of validation issues. Use the `collection` field to limit the check to one collection; otherwise every entity-related collection is checked. `limit` (default 1000) and `skip` (default 0) support pagination for large collections.',
          tags: [RouterTags.Admin],
        },
      }),
  );

export default adminRouter;
