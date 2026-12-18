import { ObjectId } from 'mongodb';
import {
  AccountEventActorKind,
  type AccountEventActor,
  type AccountEventDocument,
  type AccountEventSource,
  type AccountEventType,
  type AccountEventUser,
} from 'src/types/account-events';

export const isValidMail = (mail: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail);

export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const toObjectId = (id: ObjectId | string): ObjectId =>
  id instanceof ObjectId ? id : new ObjectId(id);

export const makeAccountEventActor = (
  user: { _id: ObjectId | string; username?: string } | undefined,
  kind: AccountEventActorKind,
): AccountEventActor => {
  const actor: AccountEventActor = { kind };
  if (!user) return actor;
  actor.userId = toObjectId(user._id);
  if (user.username) actor.username = user.username;
  return actor;
};

export const buildAccountEventDocument = ({
  eventId,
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
  eventId?: ObjectId;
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
}): AccountEventDocument => ({
  _id: eventId ?? new ObjectId(),
  userId: toObjectId(user._id),
  userSnapshot: {
    username: user.username,
    fullname: user.fullname,
  },
  eventType,
  occurredAt: occurredAt ?? Date.now(),
  actor,
  source,
  ...(reason !== undefined ? { reason } : {}),
  ...(ticketRef !== undefined ? { ticketRef } : {}),
  ...(before !== undefined ? { before } : {}),
  ...(after !== undefined ? { after } : {}),
  ...(metadata !== undefined ? { metadata } : {}),
});
