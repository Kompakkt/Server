import {
  Collection,
  type CreatorField,
  type IDigitalEntity,
  type IUserData,
  ProfileType,
  type ProfileReference,
} from '@kompakkt/common';
import { atomizeChangeset, diff, type IAtomicChange, Operation } from 'json-diff-ts';
import type { ObjectId } from 'mongodb';
import type { ServerDocument } from 'src/util/document-with-objectid-type';
import { stripUser } from 'src/util/userdata-transformation';

export type ChangelogAction = 'update' | 'delete';

export interface ChangelogDiff {
  path: string;
  old?: unknown;
  new?: unknown;
}

export interface ChangelogEntry {
  action: ChangelogAction;
  type: Collection;
  entityId: string;
  timestamp: number;
  editor: CreatorField;
  diffs: ChangelogDiff[];
}

/**
 * Identity keys for embedded arrays whose elements should be matched by
 * identity instead of index: reordering agents must not look like edits.
 */
export const DIGITAL_ENTITY_ARRAY_IDENTITY_KEYS: Record<string, string> = {
  'persons': '_id',
  'institutions': '_id',
  'phyObjs.persons': '_id',
  'phyObjs.institutions': '_id',
  'tags': '$value',
};

const isBsonScalar = (value: object): value is { _bsontype: string; toString(): string } =>
  typeof (value as { _bsontype?: unknown })._bsontype === 'string';

const canonicalizeValue = (value: unknown): unknown => {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (isBsonScalar(value)) return value.toString();

  if (Array.isArray(value)) return value.map(item => canonicalizeValue(item));

  const canonical: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (key.startsWith('__')) continue;
    const entry = record[key];
    if (entry === undefined) continue;
    canonical[key] = canonicalizeValue(entry);
  }
  return canonical;
};

/**
 * Canonical JSON-safe representation used for change detection: sorted keys,
 * volatile `__` fields removed, ObjectIds/other BSON scalars stringified.
 */
export const canonicalizeDocument = (value: unknown): unknown => canonicalizeValue(value);

const toChangelogDiff = (change: IAtomicChange): ChangelogDiff => {
  if (change.type === Operation.ADD) return { path: change.path, new: change.value };
  if (change.type === Operation.REMOVE) {
    // Keyed array removals carry the removed item in `value`; object field
    // removals carry it in `oldValue`.
    return {
      path: change.path,
      old: change.oldValue !== undefined ? change.oldValue : change.value,
    };
  }
  return { path: change.path, old: change.oldValue, new: change.value };
};

const computeChanges = (before: unknown, after: unknown) => {
  try {
    return diff(before, after, { arrayIdentityKeys: DIGITAL_ENTITY_ARRAY_IDENTITY_KEYS });
  } catch {
    return diff(before, after);
  }
};

export const diffDocuments = (previousDoc: unknown, nextDoc: unknown): ChangelogDiff[] => {
  const previous = canonicalizeValue(previousDoc);
  const next = canonicalizeValue(nextDoc);
  const changeset = computeChanges(previous, next);
  if (changeset.length === 0) return [];
  return atomizeChangeset(changeset)
    .map(toChangelogDiff)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
};

export const diffDigitalEntities = (previousDoc: unknown, nextDoc: unknown): ChangelogDiff[] =>
  diffDocuments(previousDoc, nextDoc);

/**
 * Effective document after MongoDB applies `$set: patch` to `previous`:
 * fields absent from the patch (including immutable `_id`) are preserved.
 */
export const buildNextDocument = <T extends { _id: ObjectId | string }>(
  previous: T,
  patch: Partial<T>,
): T => ({ ...previous, ...patch, _id: previous._id });

export const buildEditor = (
  userdata: ServerDocument<IUserData>,
  actingProfile?: ProfileReference,
): CreatorField => {
  const userProfile = userdata.profiles.find(profile => profile.type === ProfileType.user);
  return {
    ...stripUser(userdata),
    profile: actingProfile ?? userProfile!,
  };
};

export const buildDigitalEntityUpdateEntry = ({
  previousDoc,
  nextDoc,
  editor,
  timestamp,
}: {
  previousDoc: ServerDocument<IDigitalEntity>;
  nextDoc: ServerDocument<IDigitalEntity>;
  editor: CreatorField;
  timestamp: number;
}): ChangelogEntry | undefined => {
  const diffs = diffDigitalEntities(previousDoc, nextDoc);
  if (diffs.length === 0) return undefined;
  return {
    action: 'update',
    type: Collection.digitalentity,
    entityId: previousDoc._id.toString(),
    timestamp,
    editor,
    diffs,
  };
};

export const buildDigitalEntityDeleteEntry = ({
  document,
  editor,
  timestamp,
}: {
  document: ServerDocument<IDigitalEntity>;
  editor: CreatorField;
  timestamp: number;
}): ChangelogEntry => ({
  action: 'delete',
  type: Collection.digitalentity,
  entityId: document._id.toString(),
  timestamp,
  editor,
  diffs: [],
});
