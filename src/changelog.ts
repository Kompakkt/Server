import {
  Collection,
  type IDigitalEntity,
  type IUserData,
  type ProfileReference,
} from '@kompakkt/common';
import { err } from 'src/logger';
import { changelogCollection } from 'src/mongo';
import { HookManager } from 'src/routers/modules/api.v1/hooks';
import {
  buildDigitalEntityDeleteEntry,
  buildDigitalEntityUpdateEntry,
  buildEditor,
} from 'src/util/changelog-diff';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

export const recordDigitalEntityUpdate = async ({
  previousDoc,
  nextDoc,
  userdata,
  actingProfile,
}: {
  previousDoc: ServerDocument<IDigitalEntity>;
  nextDoc: ServerDocument<IDigitalEntity>;
  userdata: ServerDocument<IUserData>;
  actingProfile?: ProfileReference;
}): Promise<boolean> => {
  try {
    const entry = buildDigitalEntityUpdateEntry({
      previousDoc,
      nextDoc,
      editor: buildEditor(userdata, actingProfile),
      timestamp: typeof nextDoc.__updatedAt === 'number' ? nextDoc.__updatedAt : Date.now(),
    });
    if (!entry) return false;
    await changelogCollection.insertOne(entry);
    return true;
  } catch (error) {
    err(
      `Failed to record changelog update for digital entity ${previousDoc._id.toString()}:`,
      error,
    );
    return false;
  }
};

export const recordDigitalEntityDelete = async (
  document: ServerDocument<IDigitalEntity>,
  userdata: ServerDocument<IUserData>,
): Promise<boolean> => {
  try {
    await changelogCollection.insertOne(
      buildDigitalEntityDeleteEntry({
        document,
        editor: buildEditor(userdata),
        timestamp: Date.now(),
      }),
    );
    return true;
  } catch (error) {
    err(`Failed to record changelog delete for digital entity ${document._id.toString()}:`, error);
    return false;
  }
};

HookManager.addHook({
  collection: Collection.digitalentity,
  type: 'onDelete',
  callback: async (digitalEntity: ServerDocument<IDigitalEntity>, userdata) => {
    if (userdata) await recordDigitalEntityDelete(digitalEntity, userdata);
    return digitalEntity;
  },
});
