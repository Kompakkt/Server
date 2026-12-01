import { t } from 'elysia';
import {
  Collection,
  isEntity,
  UserRank,
  type ICompilation,
  type IUserData,
} from '@kompakkt/common';
import type { IDocument } from '@kompakkt/common';
import { collectionMap } from 'src/mongo';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import {
  RESOLVE_FULL_DEPTH,
  resolveAny,
  resolveCompilation,
  resolveEntity,
} from './resolving-strategies';
import { checkIsOwner } from '../user-management/users';
import { PermissionHelper } from 'src/routers/handlers/permission.service';
import { log } from 'src/logger';

/**
 * Removes entity entries from a compilation payload that the requesting user
 * cannot access, so private or draft entities are never embedded in the
 * response of a public compilation.
 */
const removeInaccessibleEntities = async (
  compilation: ServerDocument<ICompilation>,
  userdata: ServerDocument<IUserData> | undefined,
) => {
  for (const [id, entry] of Object.entries(compilation.entities)) {
    if (!isEntity(entry)) continue;
    if (entry.online === true && entry.finished === true) continue;
    const hasAccess =
      !!userdata &&
      ((await checkIsOwner({ collection: Collection.entity, doc: entry, userdata })) ||
        !!(await PermissionHelper.getUserRoleInAccess(entry, userdata)));
    if (!hasAccess) delete compilation.entities[id];
  }
};

export const findSingleHandler = async (
  { collection, identifier }: { collection: Collection; identifier: string },
  userdata: ServerDocument<IUserData> | undefined,
) => {
  if (collection !== Collection.entity && collection !== Collection.compilation) {
    return undefined;
  }

  const doc =
    collection === Collection.entity
      ? await resolveEntity({ _id: identifier }, RESOLVE_FULL_DEPTH)
      : await resolveCompilation({ _id: identifier }, RESOLVE_FULL_DEPTH);
  if (!doc) return undefined;
  // Check if user has access to the entity
  const existsInUserdata = userdata ? await checkIsOwner({ collection, doc, userdata }) : false;
  const userRoleInAccess = userdata
    ? await PermissionHelper.getUserRoleInAccess(doc, userdata)
    : undefined;
  const isAdmin = userdata?.role === UserRank.admin;

  const userHasAccess = isAdmin || existsInUserdata || !!userRoleInAccess;
  if (isAdmin && !doc.online)
    log(`Admin ${userdata.username} requested access to ${doc._id.toString()}`);

  if (doc.online) {
    if (collection === Collection.compilation && !userHasAccess) {
      await removeInaccessibleEntities(doc as ServerDocument<ICompilation>, userdata);
    }
    return doc;
  } else {
    return userHasAccess ? doc : undefined;
  }
};

export const findSingleParams = t.Object({
  collection: t.Enum(Collection),
  identifier: t.String(),
});

export const findAll = async ({ collection }: { collection: Collection }) => {
  const allowed = [Collection.person, Collection.institution, Collection.tag] as Collection[];
  if (!allowed.includes(collection)) return [];

  const docs = await collectionMap[collection].find({}).toArray();
  const resolved = await Promise.all(docs.map(doc => resolveAny(collection, doc))).then(arr =>
    arr.filter((v): v is ServerDocument<IDocument> => !!v),
  );

  return resolved;
};

export const findAllParams = t.Object({
  collection: t.Enum(Collection),
});
