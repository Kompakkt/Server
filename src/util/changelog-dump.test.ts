import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { IDigitalEntity, IUserData } from '@kompakkt/common';
import { applyChangeset, diff, revertChangeset } from 'json-diff-ts';
import { BSON, ObjectId } from 'mongodb';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import {
  buildDigitalEntityUpdateEntry,
  buildEditor,
  buildNextDocument,
  canonicalizeDocument,
  DIGITAL_ENTITY_ARRAY_IDENTITY_KEYS,
  diffDigitalEntities,
} from 'src/util/changelog-diff';
import { applyChangelogDiffs, revertChangelogEntries } from 'src/util/changelog-replay';

const dumpPath =
  process.env.KOMPAKKT_DIGITALENTITY_DUMP ??
  join(import.meta.dir, '../../../mongodb_backup_20261218/entitiesrepository/digitalentity.bson');

const hasDump = existsSync(dumpPath);
const docs: ServerDocument<IDigitalEntity>[] = [];

if (hasDump) {
  const buffer = readFileSync(dumpPath);
  let offset = 0;
  while (offset < buffer.length) {
    const size = buffer.readInt32LE(offset);
    docs.push(
      BSON.deserialize(
        buffer.subarray(offset, offset + size),
      ) as unknown as ServerDocument<IDigitalEntity>,
    );
    offset += size;
  }
}

const dumpTest = hasDump
  ? test
  : (name: string, fn: () => void | Promise<void>) => test.skip(name, fn);

const clone = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(item => clone(item)) as T;
  if (value && typeof value === 'object') {
    if (value instanceof ObjectId || value instanceof Date) return value;
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = clone(entry);
    }
    return copy as T;
  }
  return value;
};

const fail = (failures: string[]) => {
  if (failures.length > 0) {
    throw new Error(`${failures.length} failure(s):\n${failures.slice(0, 20).join('\n')}`);
  }
};

const appendMarker = (value: unknown) => `${typeof value === 'string' ? value : ''} [changed]`;

const newId = () => new ObjectId().toHexString();

const samplePerson = () => ({
  _id: newId(),
  prename: 'Test',
  name: 'Person',
  roles: ['EDITOR'],
  contactReference: { mail: 'test@example.test', phonenumber: '', note: '', creation_date: 0 },
  profile: null,
});

const sampleInstitution = () => ({
  _id: newId(),
  name: 'Test Institution',
  university: 'Test University',
  roles: [],
  note: '',
  address: {
    building: '',
    number: '',
    street: '',
    postcode: '',
    city: '',
    country: '',
  },
  profile: null,
});

const sampleArrayItem = (field: string): unknown => {
  switch (field) {
    case 'biblioRefs':
      return { description: 'test', value: 'Test reference' };
    case 'creation':
      return { technique: 'test', program: 'test', equipment: 'test', date: '2026' };
    case 'dimensions':
      return { type: 'cm', value: '1', name: 'Height' };
    case 'discipline':
      return 'Test discipline';
    case 'externalId':
      return { type: 'DOI', value: '10.0000/test' };
    case 'externalLink':
      return { description: 'test', value: 'https://example.test' };
    case 'files':
      return {
        file_name: 'test.png',
        file_link: 'uploads/test/test.png',
        file_size: 1,
        file_format: '.png',
      };
    case 'institutions':
      return sampleInstitution();
    case 'metadata_files':
      return {
        file_name: 'test.xml',
        file_link: 'uploads/metadata_files/test.xml',
        file_size: 1,
        file_format: '.xml',
      };
    case 'other':
      return { description: 'test', value: 'test' };
    case 'persons':
      return samplePerson();
    case 'tags':
      return `test-tag-${newId()}`;
    default:
      throw new Error(`No sample item for ${field}`);
  }
};

const arrayFields = [
  'biblioRefs',
  'creation',
  'dimensions',
  'discipline',
  'externalId',
  'externalLink',
  'files',
  'institutions',
  'metadata_files',
  'other',
  'persons',
  'tags',
] as const;

const scalarFields = [
  'title',
  'description',
  'type',
  'objecttype',
  'statement',
  'licence',
] as const;

const asRecord = (value: unknown) => value as Record<string, unknown>;

const convertIds = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(convertIds);
  if (value && typeof value === 'object') {
    if (value instanceof ObjectId || value instanceof Date) return value;
    const entries = Object.entries(value as Record<string, unknown>).reverse();
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of entries) {
      copy[key] =
        key === '_id' && typeof entry === 'string' && /^[0-9a-fA-F]{24}$/.test(entry)
          ? new ObjectId(entry)
          : convertIds(entry);
    }
    return copy;
  }
  return value;
};

const editorUser = {
  _id: new ObjectId(),
  username: 'tester',
  fullname: 'Tester',
  profiles: [{ profileId: 'profile-test', type: 'user' }],
} as unknown as ServerDocument<IUserData>;

describe('digitalentity dump change detection', () => {
  test('dump fixture is loaded', () => {
    if (!hasDump) {
      // eslint-disable-next-line no-console
      console.warn(`Dump not found at ${dumpPath}, skipping dump-backed tests`);
      return;
    }
    expect(docs.length).toBe(1631);
  });

  dumpTest('no diffs for identical copies of every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const diffs = diffDigitalEntities(doc, clone(doc));
      if (diffs.length > 0) failures.push(`${String(doc._id)}: ${JSON.stringify(diffs)}`);
    }
    fail(failures);
  });

  dumpTest('no diffs for BSON and JSON round-trips of every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const bsonCopy = BSON.deserialize(BSON.serialize(doc)) as unknown;
      const fromBson = diffDigitalEntities(doc, bsonCopy);
      if (fromBson.length > 0)
        failures.push(`${String(doc._id)} bson: ${JSON.stringify(fromBson)}`);
      const fromJson = diffDigitalEntities(doc, JSON.parse(JSON.stringify(doc)));
      if (fromJson.length > 0)
        failures.push(`${String(doc._id)} json: ${JSON.stringify(fromJson)}`);
    }
    fail(failures);
  });

  dumpTest('ignores volatile __ fields, key order and id representation for every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const changed = asRecord(convertIds(doc));
      changed.__updatedAt = (doc.__updatedAt ?? 0) + 10_000;
      changed.__hits = 999;
      changed.__extraNested = { foo: 'bar' };
      const diffs = diffDigitalEntities(doc, changed);
      if (diffs.length > 0) failures.push(`${String(doc._id)}: ${JSON.stringify(diffs)}`);
    }
    fail(failures);
  });

  dumpTest('detects scalar field edits in every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      for (const field of scalarFields) {
        const previous = (doc as unknown as Record<string, unknown>)[field] ?? '';
        const nextValue = appendMarker(previous);
        const next = { ...clone(doc), [field]: nextValue } as ServerDocument<IDigitalEntity>;
        const diffs = diffDigitalEntities(doc, next);
        const expected = [{ path: `$.${field}`, old: previous, new: nextValue }];
        if (JSON.stringify(diffs) !== JSON.stringify(expected)) {
          failures.push(`${String(doc._id)} ${field}: ${JSON.stringify(diffs)}`);
        }
      }
    }
    fail(failures);
  });

  dumpTest('detects licenceAttribution edit/add/remove on every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const hasAttribution = 'licenceAttribution' in raw;
      if (hasAttribution) {
        const next = clone(doc) as unknown as Record<string, unknown>;
        const previous = raw.licenceAttribution;
        next.licenceAttribution = appendMarker(previous);
        const diffs = diffDigitalEntities(doc, next);
        const expectedPath = '$.licenceAttribution';
        if (diffs.length !== 1 || diffs[0]?.path !== expectedPath) {
          failures.push(`${String(doc._id)} edit attribution: ${JSON.stringify(diffs)}`);
        }
        const removed = clone(doc) as unknown as Record<string, unknown>;
        delete removed.licenceAttribution;
        const removedDiffs = diffDigitalEntities(doc, removed);
        if (removedDiffs.length !== 1 || removedDiffs[0]?.path !== expectedPath) {
          failures.push(`${String(doc._id)} remove attribution: ${JSON.stringify(removedDiffs)}`);
        }
      } else {
        const next = clone(doc) as unknown as Record<string, unknown>;
        next.licenceAttribution = 'CC-BY';
        const diffs = diffDigitalEntities(doc, next);
        if (diffs.length !== 1 || diffs[0]?.path !== '$.licenceAttribution') {
          failures.push(`${String(doc._id)} add attribution: ${JSON.stringify(diffs)}`);
        }
      }
    }
    fail(failures);
  });

  for (const field of arrayFields) {
    dumpTest(`detects adding an element to ${field} on every document`, () => {
      const failures: string[] = [];
      for (const doc of docs) {
        const item = sampleArrayItem(field);
        const nextRaw = clone(doc) as unknown as Record<string, unknown>;
        const current = (nextRaw[field] as unknown[] | undefined) ?? [];
        nextRaw[field] = [...current, item];
        const next = nextRaw as unknown as ServerDocument<IDigitalEntity>;
        const diffs = diffDigitalEntities(doc, next);
        if (diffs.length !== 1) {
          failures.push(`${String(doc._id)} ${field}: ${JSON.stringify(diffs)}`);
          continue;
        }
        const diffEntry = diffs[0]!;
        const canonicalItem = canonicalizeDocument(item);
        if (!diffEntry.path.startsWith(`$.${field}`) || diffEntry.new === undefined) {
          failures.push(`${String(doc._id)} ${field} path: ${JSON.stringify(diffs)}`);
        } else if (JSON.stringify(diffEntry.new) !== JSON.stringify(canonicalItem)) {
          failures.push(
            `${String(doc._id)} ${field} value: got ${JSON.stringify(diffEntry.new)} expected ${JSON.stringify(canonicalItem)}`,
          );
        }
      }
      fail(failures);
    });
  }

  dumpTest('detects person and institution edits, additions and removals in every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      for (const [field, mutateField] of [
        ['persons', 'prename'],
        ['institutions', 'name'],
      ] as const) {
        const entries = (raw[field] as Array<Record<string, unknown>> | undefined) ?? [];
        if (entries.length === 0) continue;
        const first = entries[0]!;
        const firstId = first._id as string;

        const editedRaw = clone(doc) as unknown as Record<string, unknown>;
        const editedEntries = editedRaw[field] as Array<Record<string, unknown>>;
        const oldValue = editedEntries[0]![mutateField];
        const newValue = appendMarker(oldValue);
        editedEntries[0]![mutateField] = newValue;
        const editDiffs = diffDigitalEntities(doc, editedRaw);
        const editPath = `$.${field}[?(@._id=='${firstId}')].${mutateField}`;
        if (
          editDiffs.length !== 1 ||
          editDiffs[0]?.path !== editPath ||
          JSON.stringify(editDiffs[0]?.old) !== JSON.stringify(oldValue) ||
          JSON.stringify(editDiffs[0]?.new) !== JSON.stringify(newValue)
        ) {
          failures.push(`${String(doc._id)} edit ${field}: ${JSON.stringify(editDiffs)}`);
        }

        const addedRaw = clone(doc) as unknown as Record<string, unknown>;
        const addedItem = field === 'persons' ? samplePerson() : sampleInstitution();
        (addedRaw[field] as unknown[]).push(addedItem);
        const addDiffs = diffDigitalEntities(doc, addedRaw);
        if (
          addDiffs.length !== 1 ||
          addDiffs[0]?.path !== `$.${field}[?(@._id=='${addedItem._id}')]` ||
          JSON.stringify(addDiffs[0]?.new) !== JSON.stringify(canonicalizeDocument(addedItem))
        ) {
          failures.push(`${String(doc._id)} add ${field}: ${JSON.stringify(addDiffs)}`);
        }

        const removedRaw = clone(doc) as unknown as Record<string, unknown>;
        (removedRaw[field] as unknown[]).shift();
        const removeDiffs = diffDigitalEntities(doc, removedRaw);
        if (
          removeDiffs.length !== 1 ||
          removeDiffs[0]?.path !== `$.${field}[?(@._id=='${firstId}')]` ||
          JSON.stringify(removeDiffs[0]?.old) !== JSON.stringify(canonicalizeDocument(first))
        ) {
          failures.push(`${String(doc._id)} remove ${field}: ${JSON.stringify(removeDiffs)}`);
        }
      }
    }
    fail(failures);
  });

  dumpTest('ignores reordering persons, institutions and tags for every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      for (const field of ['persons', 'institutions', 'tags'] as const) {
        const entries = raw[field] as unknown[] | undefined;
        if (!entries || entries.length < 2) continue;
        const reordered = clone(doc) as unknown as Record<string, unknown>;
        (reordered[field] as unknown[]).reverse();
        const diffs = diffDigitalEntities(doc, reordered);
        if (diffs.length > 0)
          failures.push(`${String(doc._id)} ${field}: ${JSON.stringify(diffs)}`);
      }
    }
    fail(failures);
  });

  dumpTest('detects tag additions/removals and handles duplicate tags gracefully', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const tags = (raw.tags as string[] | undefined) ?? [];
      const addedTag = `test-tag-${newId()}`;
      const addedRaw = clone(doc) as unknown as Record<string, unknown>;
      (addedRaw.tags as string[]).push(addedTag);
      const addDiffs = diffDigitalEntities(doc, addedRaw);
      if (
        addDiffs.length !== 1 ||
        addDiffs[0]?.path !== `$.tags[?(@=='${addedTag}')]` ||
        addDiffs[0]?.new !== addedTag
      ) {
        failures.push(`${String(doc._id)} add tag: ${JSON.stringify(addDiffs)}`);
      }
      if (tags.length > 0) {
        const removedTag = tags[0]!;
        const removedRaw = clone(doc) as unknown as Record<string, unknown>;
        (removedRaw.tags as string[]).splice(0, 1);
        const removeDiffs = diffDigitalEntities(doc, removedRaw);
        if (
          removeDiffs.length !== 1 ||
          removeDiffs[0]?.path !== `$.tags[?(@=='${removedTag}')]` ||
          removeDiffs[0]?.old !== removedTag
        ) {
          failures.push(`${String(doc._id)} remove tag: ${JSON.stringify(removeDiffs)}`);
        }

        const duplicatedRaw = clone(doc) as unknown as Record<string, unknown>;
        (duplicatedRaw.tags as string[]).push(removedTag);
        let duplicateDiffs;
        try {
          duplicateDiffs = diffDigitalEntities(doc, duplicatedRaw);
        } catch (error) {
          failures.push(`${String(doc._id)} duplicate tag threw: ${String(error)}`);
          continue;
        }
        if (duplicateDiffs.length !== 1) {
          failures.push(`${String(doc._id)} duplicate tag: ${JSON.stringify(duplicateDiffs)}`);
        }
      }
    }
    fail(failures);
  });

  dumpTest('detects extensions edits and container add/remove on every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const extensions = raw.extensions as Record<string, unknown> | undefined;
      if (extensions && typeof extensions === 'object') {
        const keys = Object.keys(extensions);
        if (keys.length > 0) {
          const key = keys[0]!;
          const editedRaw = clone(doc) as unknown as Record<string, unknown>;
          (editedRaw.extensions as Record<string, unknown>)[key] = {
            changed: true,
            value: newId(),
          };
          const editDiffs = diffDigitalEntities(doc, editedRaw);
          if (editDiffs.length !== 1 || editDiffs[0]?.path !== `$.extensions.${key}`) {
            failures.push(`${String(doc._id)} edit extension ${key}: ${JSON.stringify(editDiffs)}`);
          }
        }
        const removedRaw = clone(doc) as unknown as Record<string, unknown>;
        delete removedRaw.extensions;
        const removeDiffs = diffDigitalEntities(doc, removedRaw);
        if (removeDiffs.length !== 1 || removeDiffs[0]?.path !== '$.extensions') {
          failures.push(`${String(doc._id)} remove extensions: ${JSON.stringify(removeDiffs)}`);
        }
      } else {
        const addedRaw = clone(doc) as unknown as Record<string, unknown>;
        addedRaw.extensions = { testExtension: { enabled: true } };
        const addDiffs = diffDigitalEntities(doc, addedRaw);
        if (
          addDiffs.length !== 1 ||
          addDiffs[0]?.path !== '$.extensions' ||
          JSON.stringify(addDiffs[0]?.new) !== JSON.stringify({ testExtension: { enabled: true } })
        ) {
          failures.push(`${String(doc._id)} add extensions: ${JSON.stringify(addDiffs)}`);
        }
      }
    }
    fail(failures);
  });

  dumpTest('detects all phyObjs field edits across documents with inline physical objects', () => {
    const failures: string[] = [];
    let checked = 0;
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const phyObjs = raw.phyObjs as Record<string, unknown> | undefined;
      if (!phyObjs) continue;
      checked++;
      for (const field of ['title', 'description', 'collection'] as const) {
        const next = clone(doc) as unknown as Record<string, unknown>;
        const phy = next.phyObjs as Record<string, unknown>;
        const previous = (phy[field] as string) ?? '';
        const newValue = appendMarker(previous);
        phy[field] = newValue;
        const diffs = diffDigitalEntities(doc, next);
        if (
          diffs.length !== 1 ||
          diffs[0]?.path !== `$.phyObjs.${field}` ||
          diffs[0]?.old !== previous ||
          diffs[0]?.new !== newValue
        ) {
          failures.push(`${String(doc._id)} phyObjs.${field}: ${JSON.stringify(diffs)}`);
        }
      }

      const place = phyObjs.place as Record<string, unknown> | undefined;
      if (place) {
        for (const path of [
          ['name'],
          ['geopolarea'],
          ['address', 'street'],
          ['address', 'city'],
          ['address', 'country'],
        ] as const) {
          const next = clone(doc) as unknown as Record<string, unknown>;
          let target = (next.phyObjs as Record<string, unknown>).place as Record<string, unknown>;
          for (const segment of path.slice(0, -1)) {
            target = target[segment] as Record<string, unknown>;
          }
          const last = path[path.length - 1]!;
          const previous = (target[last] as string) ?? '';
          const newValue = appendMarker(previous);
          target[last] = newValue;
          const expectedPath = `$.phyObjs.place.${path.join('.')}`;
          const diffs = diffDigitalEntities(doc, next);
          if (
            diffs.length !== 1 ||
            diffs[0]?.path !== expectedPath ||
            diffs[0]?.old !== previous ||
            diffs[0]?.new !== newValue
          ) {
            failures.push(`${String(doc._id)} ${expectedPath}: ${JSON.stringify(diffs)}`);
          }
        }
      }
    }
    if (checked === 0) throw new Error('No phyObjs docs found in dump');
    fail(failures);
  });

  dumpTest('detects phyObjs array additions and nested agent operations', () => {
    const failures: string[] = [];
    let checked = 0;
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const phyObjs = raw.phyObjs as Record<string, unknown> | undefined;
      if (!phyObjs) continue;
      checked++;
      for (const field of [
        'biblioRefs',
        'dimensions',
        'externalId',
        'externalLink',
        'metadata_files',
        'other',
      ] as const) {
        const item = sampleArrayItem(field);
        const next = clone(doc) as unknown as Record<string, unknown>;
        const phy = next.phyObjs as Record<string, unknown>;
        const current = (phy[field] as unknown[] | undefined) ?? [];
        phy[field] = [...current, item];
        const diffs = diffDigitalEntities(doc, next);
        if (
          diffs.length !== 1 ||
          !diffs[0]?.path.startsWith(`$.phyObjs.${field}`) ||
          JSON.stringify(diffs[0]?.new) !== JSON.stringify(canonicalizeDocument(item))
        ) {
          failures.push(`${String(doc._id)} phyObjs add ${field}: ${JSON.stringify(diffs)}`);
        }
      }

      for (const [field, mutateField] of [
        ['persons', 'prename'],
        ['institutions', 'name'],
      ] as const) {
        const entries = (phyObjs[field] as Array<Record<string, unknown>> | undefined) ?? [];
        if (entries.length === 0) continue;
        const first = entries[0]!;
        const firstId = first._id as string;

        const editedNext = clone(doc) as unknown as Record<string, unknown>;
        const editedEntries = (editedNext.phyObjs as Record<string, unknown>)[field] as Array<
          Record<string, unknown>
        >;
        const oldValue = editedEntries[0]![mutateField];
        const newValue = appendMarker(oldValue);
        editedEntries[0]![mutateField] = newValue;
        const editDiffs = diffDigitalEntities(doc, editedNext);
        const editPath = `$.phyObjs.${field}[?(@._id=='${firstId}')].${mutateField}`;
        if (
          editDiffs.length !== 1 ||
          editDiffs[0]?.path !== editPath ||
          editDiffs[0]?.old !== oldValue ||
          editDiffs[0]?.new !== newValue
        ) {
          failures.push(`${String(doc._id)} phyObjs edit ${field}: ${JSON.stringify(editDiffs)}`);
        }

        if (entries.length > 1) {
          const reordered = clone(doc) as unknown as Record<string, unknown>;
          ((reordered.phyObjs as Record<string, unknown>)[field] as unknown[]).reverse();
          const reorderDiffs = diffDigitalEntities(doc, reordered);
          if (reorderDiffs.length > 0) {
            failures.push(
              `${String(doc._id)} phyObjs reorder ${field}: ${JSON.stringify(reorderDiffs)}`,
            );
          }
        }

        const addedNext = clone(doc) as unknown as Record<string, unknown>;
        const addedItem = field === 'persons' ? samplePerson() : sampleInstitution();
        ((addedNext.phyObjs as Record<string, unknown>)[field] as unknown[]).push(addedItem);
        const addDiffs = diffDigitalEntities(doc, addedNext);
        if (
          addDiffs.length !== 1 ||
          addDiffs[0]?.path !== `$.phyObjs.${field}[?(@._id=='${addedItem._id}')]` ||
          JSON.stringify(addDiffs[0]?.new) !== JSON.stringify(canonicalizeDocument(addedItem))
        ) {
          failures.push(`${String(doc._id)} phyObjs add ${field}: ${JSON.stringify(addDiffs)}`);
        }

        const removedNext = clone(doc) as unknown as Record<string, unknown>;
        ((removedNext.phyObjs as Record<string, unknown>)[field] as unknown[]).shift();
        const removeDiffs = diffDigitalEntities(doc, removedNext);
        if (
          removeDiffs.length !== 1 ||
          removeDiffs[0]?.path !== `$.phyObjs.${field}[?(@._id=='${firstId}')]` ||
          JSON.stringify(removeDiffs[0]?.old) !== JSON.stringify(canonicalizeDocument(first))
        ) {
          failures.push(
            `${String(doc._id)} phyObjs remove ${field}: ${JSON.stringify(removeDiffs)}`,
          );
        }
      }
    }
    if (checked === 0) throw new Error('No phyObjs docs found in dump');
    fail(failures);
  });

  dumpTest('detects phyObjs container add/remove on all documents', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const exists = raw.phyObjs !== undefined;
      if (exists) {
        const next = clone(doc) as unknown as Record<string, unknown>;
        delete next.phyObjs;
        const diffs = diffDigitalEntities(doc, next);
        if (diffs.length !== 1 || diffs[0]?.path !== '$.phyObjs') {
          failures.push(`${String(doc._id)} remove phyObjs: ${JSON.stringify(diffs)}`);
        }
      } else {
        const sample = {
          title: 'Physical object',
          description: 'Description',
          place: {
            name: '',
            geopolarea: '',
            address: {
              building: '',
              number: '',
              street: '',
              postcode: '',
              city: '',
              country: '',
            },
          },
        };
        const next = clone(doc) as unknown as Record<string, unknown>;
        next.phyObjs = sample;
        const diffs = diffDigitalEntities(doc, next);
        if (
          diffs.length !== 1 ||
          diffs[0]?.path !== '$.phyObjs' ||
          JSON.stringify(diffs[0]?.new) !== JSON.stringify(canonicalizeDocument(sample))
        ) {
          failures.push(`${String(doc._id)} add phyObjs: ${JSON.stringify(diffs)}`);
        }
      }
    }
    fail(failures);
  });

  dumpTest('effective $set merge only diffs patched fields for every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const previousTitle = (doc as unknown as Record<string, unknown>).title ?? '';
      const newTitle = appendMarker(previousTitle);
      const next = buildNextDocument(doc, { title: newTitle } as Partial<
        ServerDocument<IDigitalEntity>
      >);
      const diffs = diffDigitalEntities(doc, next);
      const expected = [{ path: '$.title', old: previousTitle, new: newTitle }];
      if (JSON.stringify(diffs) !== JSON.stringify(expected)) {
        failures.push(`${String(doc._id)}: ${JSON.stringify(diffs)}`);
      }
    }
    fail(failures);
  });

  dumpTest('combined edits build valid changelog entries for every document', () => {
    const failures: string[] = [];
    const editor = buildEditor(editorUser);
    for (const doc of docs) {
      const next = clone(doc) as unknown as Record<string, unknown>;
      const previousTitle = (doc as unknown as Record<string, unknown>).title ?? '';
      const nextTitle = appendMarker(previousTitle);
      next.title = nextTitle;
      next.description = appendMarker(
        (doc as unknown as Record<string, unknown>).description ?? '',
      );
      const tag = `combined-${newId()}`;
      next.tags = [...(((next.tags as string[] | undefined) ?? []) as string[]), tag];
      if (next.phyObjs) {
        const phy = next.phyObjs as Record<string, unknown>;
        phy.title = appendMarker(phy.title ?? '');
      }
      const timestamp = (doc.__updatedAt ?? 0) + 1;
      const entry = buildDigitalEntityUpdateEntry({
        previousDoc: doc,
        nextDoc: next as unknown as ServerDocument<IDigitalEntity>,
        editor,
        timestamp,
      });
      if (!entry) {
        failures.push(`${String(doc._id)}: no entry built`);
        continue;
      }
      if (
        entry.type !== 'digitalentity' ||
        entry.action !== 'update' ||
        entry.entityId !== doc._id.toString() ||
        entry.timestamp !== timestamp
      ) {
        failures.push(`${String(doc._id)} metadata: ${JSON.stringify(entry)}`);
      }
      const titleDiff = entry.diffs.find(item => item.path === '$.title');
      if (!titleDiff || titleDiff.old !== previousTitle || titleDiff.new !== nextTitle) {
        failures.push(`${String(doc._id)} title diff missing: ${JSON.stringify(entry.diffs)}`);
      }
      const tagDiff = entry.diffs.find(item => item.path.startsWith('$.tags'));
      if (!tagDiff || tagDiff.new !== tag) {
        failures.push(`${String(doc._id)} tag diff missing: ${JSON.stringify(entry.diffs)}`);
      }
      if (entry.diffs.some(item => item.path.includes('__'))) {
        failures.push(`${String(doc._id)} volatile diff leaked: ${JSON.stringify(entry.diffs)}`);
      }
    }
    fail(failures);
  });

  dumpTest('keyed changesets round-trip via apply and revert for every document', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const next = clone(doc) as unknown as Record<string, unknown>;
      next.title = appendMarker((doc as unknown as Record<string, unknown>).title ?? '');
      next.description = appendMarker(
        (doc as unknown as Record<string, unknown>).description ?? '',
      );
      next.tags = [
        ...(((next.tags as string[] | undefined) ?? []) as string[]),
        `roundtrip-${newId()}`,
      ];
      if (next.phyObjs) {
        const phy = next.phyObjs as Record<string, unknown>;
        phy.description = appendMarker(phy.description ?? '');
      }

      const canonicalOld = canonicalizeDocument(doc);
      const canonicalNew = canonicalizeDocument(next);
      const changeset = diff(canonicalOld, canonicalNew, {
        arrayIdentityKeys: DIGITAL_ENTITY_ARRAY_IDENTITY_KEYS,
      });
      const applied = applyChangeset(clone(canonicalOld), changeset);
      const reverted = revertChangeset(clone(canonicalNew), changeset);
      if (JSON.stringify(canonicalizeDocument(applied)) !== JSON.stringify(canonicalNew)) {
        failures.push(`${String(doc._id)} apply mismatch`);
      }
      if (JSON.stringify(canonicalizeDocument(reverted)) !== JSON.stringify(canonicalOld)) {
        failures.push(`${String(doc._id)} revert mismatch`);
      }
    }
    fail(failures);
  });

  dumpTest('reordered agents round-trip without recording order changes', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const persons = raw.persons as unknown[] | undefined;
      if (!persons || persons.length < 2) continue;
      const next = clone(doc) as unknown as Record<string, unknown>;
      (next.persons as unknown[]).reverse();
      const diffs = diffDigitalEntities(doc, next);
      if (diffs.length > 0) failures.push(`${String(doc._id)}: ${JSON.stringify(diffs)}`);
    }
    fail(failures);
  });
  dumpTest('replay reconstructs every document through combined edits', () => {
    const failures: string[] = [];
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      const next = clone(doc) as unknown as Record<string, unknown>;
      next.title = appendMarker(raw.title ?? '');
      next.description = appendMarker(raw.description ?? '');
      next.tags = [
        ...(((next.tags as string[] | undefined) ?? []) as string[]),
        `replay-${newId()}`,
      ];
      const persons = next.persons as Array<Record<string, unknown>> | undefined;
      if (persons && persons.length > 0) {
        persons[0]!.prename = appendMarker(persons[0]!.prename);
      }
      if (next.phyObjs) {
        const phy = next.phyObjs as Record<string, unknown>;
        phy.description = appendMarker(phy.description ?? '');
      }

      const diffs = diffDigitalEntities(doc, next);
      const forward = applyChangelogDiffs(doc, diffs, 'forward');
      const expectedNext = canonicalizeDocument(next);
      if (JSON.stringify(canonicalizeDocument(forward)) !== JSON.stringify(expectedNext)) {
        failures.push(`${String(doc._id)} forward mismatch`);
        continue;
      }
      const reconstructed = revertChangelogEntries(expectedNext, [{ diffs }]);
      if (
        JSON.stringify(canonicalizeDocument(reconstructed)) !==
        JSON.stringify(canonicalizeDocument(doc))
      ) {
        failures.push(`${String(doc._id)} reverse mismatch`);
      }
    }
    fail(failures);
  });

  dumpTest('replay handles every index-based array addition and removal', () => {
    const failures: string[] = [];
    const indexArrayFields = [
      'biblioRefs',
      'creation',
      'dimensions',
      'discipline',
      'externalId',
      'externalLink',
      'files',
      'metadata_files',
      'other',
    ] as const;
    for (const doc of docs) {
      const raw = doc as unknown as Record<string, unknown>;
      for (const field of indexArrayFields) {
        const current = (raw[field] as unknown[] | undefined) ?? [];
        const item = sampleArrayItem(field);

        const appended = clone(doc) as unknown as Record<string, unknown>;
        appended[field] = [...current, item];
        const appendDiffs = diffDigitalEntities(doc, appended);
        const forward = applyChangelogDiffs(doc, appendDiffs, 'forward');
        const expected = canonicalizeDocument(appended);
        if (JSON.stringify(canonicalizeDocument(forward)) !== JSON.stringify(expected)) {
          failures.push(`${String(doc._id)} append ${field} forward mismatch`);
          continue;
        }
        const reverse = revertChangelogEntries(expected, [{ diffs: appendDiffs }]);
        if (
          JSON.stringify(canonicalizeDocument(reverse)) !==
          JSON.stringify(canonicalizeDocument(doc))
        ) {
          failures.push(`${String(doc._id)} append ${field} reverse mismatch`);
        }

        if (current.length > 0) {
          const removed = clone(doc) as unknown as Record<string, unknown>;
          (removed[field] as unknown[]).shift();
          const removeDiffs = diffDigitalEntities(doc, removed);
          const expectedRemoved = canonicalizeDocument(removed);
          const reverted = revertChangelogEntries(expectedRemoved, [{ diffs: removeDiffs }]);
          if (
            JSON.stringify(canonicalizeDocument(reverted)) !==
            JSON.stringify(canonicalizeDocument(doc))
          ) {
            failures.push(`${String(doc._id)} remove first ${field} revert mismatch`);
          }
        }
      }
    }
    fail(failures);
  });
});
