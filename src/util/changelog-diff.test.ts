import { describe, expect, test } from 'bun:test';
import { Collection, type IDigitalEntity, type IUserData, ProfileType } from '@kompakkt/common';
import { ObjectId } from 'mongodb';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import {
  buildDigitalEntityDeleteEntry,
  buildDigitalEntityUpdateEntry,
  buildEditor,
  buildNextDocument,
  canonicalizeDocument,
  diffDigitalEntities,
} from 'src/util/changelog-diff';

const userId = new ObjectId();
const userData = {
  _id: userId,
  username: 'editor',
  fullname: 'Editor Person',
  profiles: [{ profileId: 'profile-1', type: ProfileType.user }],
} as unknown as ServerDocument<IUserData>;

const editor = buildEditor(userData);
const person = (id: string, prename: string) => ({
  _id: id,
  prename,
  name: 'Person',
  roles: [],
  contactReference: { mail: '', phonenumber: '', note: '', creation_date: 0 },
  profile: null,
});

const digitalEntity = (overrides: Record<string, unknown> = {}): ServerDocument<IDigitalEntity> =>
  ({
    _id: new ObjectId('5d63dcff7e6b54703f6a1204'),
    __updatedAt: 1700000000000,
    title: 'Title',
    description: 'Description',
    tags: ['a', 'b'],
    persons: [person('p1', 'Alice'), person('p2', 'Bob')],
    institutions: [],
    ...overrides,
  }) as unknown as ServerDocument<IDigitalEntity>;

describe('canonicalizeDocument', () => {
  test('sorts keys, strips __ fields recursively and drops undefined', () => {
    const canonical = canonicalizeDocument({
      b: 1,
      a: { z: 1, y: 2, __hidden: 3 },
      __updatedAt: 123,
      ignored: undefined,
    });
    expect(canonical).toEqual({ a: { y: 2, z: 1 }, b: 1 });
  });

  test('serializes ObjectIds and BSON-like values deterministically', () => {
    const id = new ObjectId();
    expect(canonicalizeDocument({ _id: id })).toEqual({ _id: id.toHexString() });
    expect(canonicalizeDocument(new Date('2026-01-01T00:00:00.000Z'))).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    expect(canonicalizeDocument(Buffer.from('abc'))).toBe('YWJj');
  });
});

describe('diffDigitalEntities', () => {
  test('returns no diffs for equal documents, key order and __ fields', () => {
    const before = digitalEntity({
      extensions: { b: 2, a: 1, __volatile: 'x' },
      __updatedAt: 1,
      __hits: 5,
    });
    const after = digitalEntity({
      extensions: { a: 1, b: 2, __volatile: 'different' },
      __updatedAt: 2,
      __hits: 99,
      __downloadable: true,
    });
    expect(diffDigitalEntities(before, after)).toEqual([]);
  });

  test('treats ObjectIds and hex strings as equal', () => {
    const id = new ObjectId();
    expect(
      diffDigitalEntities(
        { _id: id, title: 'x', nested: { _id: id } },
        { _id: id.toHexString(), title: 'x', nested: { _id: id.toHexString() } },
      ),
    ).toEqual([]);
  });

  test('reports scalar updates with old and new values', () => {
    expect(diffDigitalEntities(digitalEntity(), digitalEntity({ title: 'New' }))).toEqual([
      { path: '$.title', old: 'Title', new: 'New' },
    ]);
  });

  test('reports added and removed fields', () => {
    expect(diffDigitalEntities({ a: 1 }, { a: 1, b: 2 })).toEqual([{ path: '$.b', new: 2 }]);
    expect(diffDigitalEntities({ a: 1, b: 2 }, { a: 1 })).toEqual([{ path: '$.b', old: 2 }]);
  });

  test('ignores reordering persons and institutions but detects edits', () => {
    const before = digitalEntity();
    const reordered = digitalEntity({
      persons: [person('p2', 'Bob'), person('p1', 'Alice')],
    });
    expect(diffDigitalEntities(before, reordered)).toEqual([]);

    const edited = digitalEntity({
      persons: [person('p2', 'Bob'), person('p1', 'Alicia')],
    });
    expect(diffDigitalEntities(before, edited)).toEqual([
      {
        path: "$.persons[?(@._id=='p1')].prename",
        old: 'Alice',
        new: 'Alicia',
      },
    ]);
  });

  test('reports added and removed embedded persons', () => {
    const before = digitalEntity();
    const added = digitalEntity({
      persons: [...before.persons, person('p3', 'Carol')],
    });
    expect(diffDigitalEntities(before, added)).toEqual([
      {
        path: "$.persons[?(@._id=='p3')]",
        new: person('p3', 'Carol'),
      },
    ]);

    const removed = digitalEntity({ persons: [person('p2', 'Bob')] });
    expect(diffDigitalEntities(before, removed)).toEqual([
      {
        path: "$.persons[?(@._id=='p1')]",
        old: person('p1', 'Alice'),
      },
    ]);
  });

  test('handles phyObjs nested objects and agents by identity', () => {
    const before = digitalEntity({
      phyObjs: {
        title: 'Physical',
        persons: [person('q1', 'Quinn'), person('q2', 'Quill')],
      },
    });
    const reordered = digitalEntity({
      phyObjs: {
        title: 'Physical',
        persons: [person('q2', 'Quill'), person('q1', 'Quinn')],
      },
    });
    expect(diffDigitalEntities(before, reordered)).toEqual([]);

    const edited = digitalEntity({
      phyObjs: {
        title: 'Physical Edited',
        persons: [person('q2', 'Quill'), person('q1', 'Quincy')],
      },
    });
    expect(diffDigitalEntities(before, edited)).toEqual([
      {
        path: "$.phyObjs.persons[?(@._id=='q1')].prename",
        old: 'Quinn',
        new: 'Quincy',
      },
      { path: '$.phyObjs.title', old: 'Physical', new: 'Physical Edited' },
    ]);
  });

  test('reports tag additions/removals and ignores tag ordering', () => {
    const before = digitalEntity({ tags: ['a', 'b'] });
    expect(diffDigitalEntities(before, digitalEntity({ tags: ['b', 'a'] }))).toEqual([]);
    expect(diffDigitalEntities(before, digitalEntity({ tags: ['a', 'b', 'c'] }))).toEqual([
      { path: "$.tags[?(@=='c')]", new: 'c' },
    ]);
    expect(diffDigitalEntities(before, digitalEntity({ tags: ['b'] }))).toEqual([
      { path: "$.tags[?(@=='a')]", old: 'a' },
    ]);
  });

  test('falls back to index comparison when identity keys are duplicated', () => {
    const before = digitalEntity({ tags: ['a', 'a'] });
    const after = digitalEntity({ tags: ['a', 'b'] });
    const diffs = diffDigitalEntities(before, after);
    expect(diffs.length).toBe(1);
    expect(diffs[0]).toEqual({ path: '$.tags[1]', old: 'a', new: 'b' });
  });
});

describe('buildNextDocument', () => {
  test('merges patch over previous state and keeps immutable _id', () => {
    const previous = digitalEntity();
    const next = buildNextDocument(previous, {
      title: 'Patched',
      _id: 'ignored',
    } as Partial<ServerDocument<IDigitalEntity>>);
    expect(next._id).toBe(previous._id);
    expect(next.title).toBe('Patched');
    expect(next.description).toBe('Description');
  });
});

describe('buildEditor', () => {
  test('prefers actingProfile over the user profile', () => {
    const actingProfile = { profileId: 'org-1', type: ProfileType.organization };
    expect(buildEditor(userData, actingProfile)).toEqual({
      _id: userId.toString(),
      username: 'editor',
      fullname: 'Editor Person',
      profile: actingProfile,
    });
  });

  test('falls back to the user profile', () => {
    expect(buildEditor(userData).profile).toEqual({
      profileId: 'profile-1',
      type: ProfileType.user,
    });
  });
});

describe('changelog entry builders', () => {
  test('builds update entry from real differences and skips no-op saves', () => {
    const previous = digitalEntity();
    const unchanged = digitalEntity({ __updatedAt: 1700000001000 });
    expect(
      buildDigitalEntityUpdateEntry({
        previousDoc: previous,
        nextDoc: unchanged,
        editor,
        timestamp: 1700000001000,
      }),
    ).toBeUndefined();

    const next = buildNextDocument(previous, { title: 'Changed' });
    // second field for diff shape coverage
    next.tags = ['a', 'b', 'c'];
    expect(
      buildDigitalEntityUpdateEntry({
        previousDoc: previous,
        nextDoc: next,
        editor,
        timestamp: 1700000002000,
      }),
    ).toEqual({
      action: 'update',
      type: Collection.digitalentity,
      entityId: previous._id.toString(),
      timestamp: 1700000002000,
      editor,
      diffs: [
        { path: "$.tags[?(@=='c')]", new: 'c' },
        { path: '$.title', old: 'Title', new: 'Changed' },
      ],
    });
  });

  test('builds delete entry with empty diffs', () => {
    const document = digitalEntity();
    expect(buildDigitalEntityDeleteEntry({ document, editor, timestamp: 1700000003000 })).toEqual({
      action: 'delete',
      type: Collection.digitalentity,
      entityId: document._id.toString(),
      timestamp: 1700000003000,
      editor,
      diffs: [],
    });
  });
});
