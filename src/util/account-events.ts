import type { ObjectId } from 'mongodb';
import { accountEventCollection } from 'src/mongo';
import {
  buildAccountEventDocument,
  escapeRegExp,
  isValidMail,
  makeAccountEventActor,
  toObjectId,
} from 'src/util/account-event-helpers';
import type {
  AccountEventActor,
  AccountEventDocument,
  AccountEventSource,
  AccountEventType,
  AccountEventUser,
} from 'src/types/account-events';

export { escapeRegExp, isValidMail, makeAccountEventActor, toObjectId };

export const recordAccountEvent = async ({
  user,
  eventType,
  source,
  actor,
  reason,
  ticketRef,
  before,
  after,
  metadata,
  occurredAt,
}: {
  user: AccountEventUser;
  eventType: AccountEventType;
  source: AccountEventSource;
  actor: AccountEventActor;
  reason?: string;
  ticketRef?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  occurredAt?: number;
}): Promise<AccountEventDocument> => {
  const document = buildAccountEventDocument({
    user,
    eventType,
    source,
    actor,
    reason,
    ticketRef,
    before,
    after,
    metadata,
    occurredAt,
  });

  await accountEventCollection.insertOne(document);
  return document;
};

export const deleteAccountEvent = async (eventId: ObjectId): Promise<void> => {
  await accountEventCollection.deleteOne({ _id: eventId }).catch(() => {});
};
