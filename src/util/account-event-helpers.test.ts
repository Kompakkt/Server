import { describe, expect, test } from 'bun:test';
import { ObjectId } from 'mongodb';
import {
  AccountEventActorKind,
  AccountEventSource,
  AccountEventType,
} from 'src/types/account-events';
import {
  buildAccountEventDocument,
  escapeRegExp,
  isValidMail,
  makeAccountEventActor,
} from 'src/util/account-event-helpers';

describe('account event helpers', () => {
  test('validates email addresses', () => {
    expect(isValidMail('user@example.com')).toBe(true);
    expect(isValidMail('USER+tag@sub.example.de')).toBe(true);
    expect(isValidMail('not-an-email')).toBe(false);
    expect(isValidMail('user@localhost')).toBe(false);
    expect(isValidMail('user @example.com')).toBe(false);
  });

  test('escapes regex special characters', () => {
    expect(escapeRegExp('a+b(c)[d].*?^$|\\')).toBe('a\\+b\\(c\\)\\[d\\]\\.\\*\\?\\^\\$\\|\\\\');
  });

  test('builds actor from userdata', () => {
    const userId = new ObjectId();
    expect(
      makeAccountEventActor({ _id: userId, username: 'admin' }, AccountEventActorKind.admin),
    ).toEqual({
      userId,
      username: 'admin',
      kind: AccountEventActorKind.admin,
    });
    expect(makeAccountEventActor(undefined, AccountEventActorKind.system)).toEqual({
      kind: AccountEventActorKind.system,
    });
  });

  test('builds event document with normalized userId and optional fields', () => {
    const userId = new ObjectId();
    const actorId = new ObjectId();
    const occurredAt = 1700000000000;
    const document = buildAccountEventDocument({
      user: { _id: userId.toHexString(), username: 'max', fullname: 'Max Mustermann' },
      eventType: AccountEventType.emailChanged,
      source: AccountEventSource.adminApi,
      actor: { userId: actorId, username: 'admin', kind: AccountEventActorKind.admin },
      reason: 'user request',
      ticketRef: 'T-1',
      before: { mail: 'old@example.com' },
      after: { mail: 'new@example.com' },
      occurredAt,
    });

    expect(document._id).toBeInstanceOf(ObjectId);
    expect(document.userId).toEqual(userId);
    expect(document.userSnapshot).toEqual({ username: 'max', fullname: 'Max Mustermann' });
    expect(document.eventType).toBe(AccountEventType.emailChanged);
    expect(document.source).toBe(AccountEventSource.adminApi);
    expect(document.occurredAt).toBe(occurredAt);
    expect(document.before).toEqual({ mail: 'old@example.com' });
    expect(document.after).toEqual({ mail: 'new@example.com' });
    expect(document.reason).toBe('user request');
    expect(document.ticketRef).toBe('T-1');
    expect('metadata' in document).toBe(false);
  });
});
