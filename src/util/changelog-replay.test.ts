import { describe, expect, test } from 'bun:test';
import { ObjectId } from 'mongodb';
import { canonicalizeDocument, diffDigitalEntities } from 'src/util/changelog-diff';
import { applyChangelogDiffs, revertChangelogEntries } from 'src/util/changelog-replay';

const canonical = (value: unknown) => canonicalizeDocument(value) as Record<string, unknown>;

const person = (id: string, prename: string) => ({
  _id: id,
  prename,
  name: 'Person',
  roles: [],
  contactReference: { mail: '', phonenumber: '', note: '', creation_date: 0 },
  profile: null,
});

const baseDocument = () => ({
  _id: '5d63dcff7e6b54703f6a1204',
  __updatedAt: 1,
  title: 'Title',
  description: 'Description',
  tags: ['a', 'b'],
  files: [{ file_name: 'one', file_link: 'one', file_size: 1, file_format: '.x' }],
  persons: [person('p1', 'Alice'), person('p2', 'Bob')],
  phyObjs: {
    title: 'Physical',
    description: 'Physical description',
    persons: [person('q1', 'Quinn'), person('q2', 'Quill')],
  },
});

describe('changelog replay', () => {
  test('applies and reverts scalar and object field changes', () => {
    const before = baseDocument();
    const after = structuredClone(before);
    after.title = 'Changed';
    after.phyObjs.description = 'Changed physical';
    delete (after as { description?: string }).description;

    const diffs = diffDigitalEntities(before, after);
    const forward = applyChangelogDiffs(before, diffs, 'forward');
    expect(forward).toEqual(canonical(after));

    const reversed = applyChangelogDiffs(forward, diffs, 'reverse');
    expect(reversed).toEqual(canonical(before));
  });

  test('handles index-based array additions, removals and updates', () => {
    const before = {
      files: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }],
    };
    const after = {
      files: [{ name: 'a' }, { name: 'd-new' }, { name: 'e' }],
    };
    const diffs = diffDigitalEntities(before, after);
    const forward = applyChangelogDiffs(before, diffs, 'forward');
    expect(forward).toEqual(canonical(after));
    const reversed = applyChangelogDiffs(forward, diffs, 'reverse');
    expect(reversed).toEqual(canonical(before));
  });

  test('handles multiple index additions and removals', () => {
    const added = diffDigitalEntities(
      { files: [{ v: 1 }] },
      {
        files: [{ v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }],
      },
    );
    expect(applyChangelogDiffs({ files: [{ v: 1 }] }, added, 'forward')).toEqual({
      files: [{ v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }],
    });
    expect(
      applyChangelogDiffs({ files: [{ v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }] }, added, 'reverse'),
    ).toEqual({ files: [{ v: 1 }] });

    const removed = diffDigitalEntities(
      { files: [{ v: 0 }, { v: 1 }, { v: 2 }, { v: 3 }] },
      { files: [{ v: 0 }, { v: 1 }] },
    );
    expect(
      applyChangelogDiffs({ files: [{ v: 0 }, { v: 1 }, { v: 2 }, { v: 3 }] }, removed, 'forward'),
    ).toEqual({ files: [{ v: 0 }, { v: 1 }] });
    expect(applyChangelogDiffs({ files: [{ v: 0 }, { v: 1 }] }, removed, 'reverse')).toEqual({
      files: [{ v: 0 }, { v: 1 }, { v: 2 }, { v: 3 }],
    });
  });

  test('handles keyed array updates, additions and removals', () => {
    const before = baseDocument();
    const after = structuredClone(before);
    after.persons[0]!.prename = 'Alicia';
    after.persons = [...after.persons, person('p3', 'Carol')];
    after.tags = ['a', 'b', 'c'];

    const diffs = diffDigitalEntities(before, after);
    const forward = applyChangelogDiffs(before, diffs, 'forward');
    expect(forward).toEqual(canonical(after));

    const reversed = applyChangelogDiffs(forward, diffs, 'reverse');
    expect(reversed).toEqual(canonical(before));
  });

  test('handles nested phyObjs arrays and keyed agents', () => {
    const before = baseDocument();
    const after = structuredClone(before);
    after.phyObjs.title = 'Physical edited';
    after.phyObjs.persons[1]!.prename = 'Quincy';
    (after.phyObjs as { tags?: string[] }).tags = ['x'];

    const diffs = diffDigitalEntities(before, after);
    const forward = applyChangelogDiffs(before, diffs, 'forward');
    expect(forward).toEqual(canonical(after));
    expect(applyChangelogDiffs(forward, diffs, 'reverse')).toEqual(canonical(before));
  });

  test('reverts multiple entries newer than the target in chronological order', () => {
    const state0 = baseDocument();
    const state1 = structuredClone(state0);
    state1.title = 'State 1';
    state1.tags = [...state1.tags, 's1'];

    const state2 = structuredClone(state1);
    state2.description = 'State 2';
    state2.files = [
      ...state2.files,
      { file_name: 'two', file_link: 'two', file_size: 2, file_format: '.y' },
    ];

    const state3 = structuredClone(state2);
    state3.title = 'State 3';
    state3.persons[0]!.prename = 'Alicia';
    state3.phyObjs.title = 'Physical 3';

    const entry1 = diffDigitalEntities(state0, state1);
    const entry2 = diffDigitalEntities(state1, state2);
    const entry3 = diffDigitalEntities(state2, state3);

    const current = applyChangelogDiffs(state2, entry3, 'forward');
    expect(revertChangelogEntries(current, [{ diffs: entry3 }])).toEqual(canonical(state2));
    expect(revertChangelogEntries(current, [{ diffs: entry2 }, { diffs: entry3 }])).toEqual(
      canonical(state1),
    );
    expect(
      revertChangelogEntries(current, [{ diffs: entry1 }, { diffs: entry2 }, { diffs: entry3 }]),
    ).toEqual(canonical(state0));
  });

  test('handles ObjectId values via canonicalization', () => {
    const before = {
      _id: new ObjectId('5d63dcff7e6b54703f6a1204'),
      nested: { _id: new ObjectId('5d63dcff7e6b54703f6a1205') },
    };
    const after = {
      _id: new ObjectId('5d63dcff7e6b54703f6a1204'),
      nested: { _id: new ObjectId('5d63dcff7e6b54703f6a1206') },
    };
    const diffs = diffDigitalEntities(before, after);
    expect(applyChangelogDiffs(before, diffs, 'forward')).toEqual(canonical(after));
    expect(applyChangelogDiffs(after, diffs, 'reverse')).toEqual(canonical(before));
  });
});
