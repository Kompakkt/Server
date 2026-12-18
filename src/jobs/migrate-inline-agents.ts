import { ObjectId, type AnyBulkWriteOperation } from 'mongodb';
import type {
  IAddress,
  IContact,
  IDigitalEntity,
  IEntity,
  IInstitution,
  IPerson,
  IPhysicalEntity,
  ProfileReference,
} from '@kompakkt/common';
import { err, log } from 'src/logger';
import { SearchIndexJobState } from 'src/jobs/ensure-search-index';
import {
  addressCollection,
  contactCollection,
  digitalEntityCollection,
  entityCollection,
  institutionCollection,
  migrationCollection,
  Migrations,
  personCollection,
  physicalEntityCollection,
  tagCollection,
} from 'src/mongo';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

type Id = string | ObjectId;
type Ref = Id | { _id: Id };

/**
 * Old document shapes (pre "agents are always inline"): per-entity data lived
 * in records keyed by the id of the owning entity. The new @kompakkt/common
 * no longer declares these shapes, so they are mirrored here for the one-time
 * migration.
 */
type OldContact = {
  _id: Id;
  mail?: string;
  phonenumber?: string;
  note?: string;
  creation_date?: number;
};

type OldAddress = {
  _id: Id;
  building?: string;
  number?: string;
  street?: string;
  postcode?: string;
  city?: string;
  country?: string;
};

type OldPerson = {
  _id: Id;
  prename?: string;
  name?: string;
  roles?: Record<string, string[]>;
  contact_references?: Record<string, Ref | OldContact | null | undefined>;
  institutions?: Record<string, (Ref | null | undefined)[] | undefined>;
  profile?: ProfileReference | null;
};

type OldInstitution = {
  _id: Id;
  name?: string;
  university?: string;
  roles?: Record<string, string[]>;
  addresses?: Record<string, Ref | OldAddress | null | undefined>;
  notes?: Record<string, string | undefined>;
  profile?: ProfileReference | null;
};

type OldTag = {
  _id: Id;
  value?: string;
};

type OldPhysicalEntity = {
  _id: Id;
  __updatedAt?: number;
  title?: string;
  description?: string;
  externalId?: unknown[];
  externalLink?: unknown[];
  biblioRefs?: unknown[];
  other?: unknown[];
  metadata_files?: unknown[];
  extensions?: Record<string, unknown>;
  collection?: string;
  dimensions?: unknown[];
  persons?: unknown[];
  institutions?: unknown[];
  place?: {
    name?: string;
    geopolarea?: string;
    address?: Ref | OldAddress | null;
  };
};

type OldDigitalEntity = {
  _id: Id;
  tags?: unknown[];
  persons?: unknown[];
  institutions?: unknown[];
  phyObjs?: unknown[] | null;
};

type InlinePhyObj = Omit<IPhysicalEntity, '_id' | '__updatedAt'>;

const EMPTY_CONTACT: IContact = { mail: '', phonenumber: '', note: '', creation_date: 0 };
const EMPTY_ADDRESS: IAddress = {
  building: '',
  number: '',
  street: '',
  postcode: '',
  city: '',
  country: '',
};
const BATCH_SIZE = 500;

const stringifyId = (id: unknown): string | undefined =>
  typeof id === 'string' ? id : id instanceof ObjectId ? id.toString() : undefined;

const entryToId = (entry: unknown): string | undefined => {
  if (typeof entry === 'string' || entry instanceof ObjectId) return stringifyId(entry);
  if (entry && typeof entry === 'object' && '_id' in entry)
    return stringifyId((entry as { _id: unknown })._id);
  return undefined;
};

/**
 * Entries stored on entity arrays are either refs (`{_id}` or a bare id) or
 * legacy inline documents carrying their own data.
 */
const resolveEntry = <T extends { _id: Id }>(
  entry: unknown,
  map: Map<string, T>,
): T | undefined => {
  if (entry && typeof entry === 'object' && !('_id' in entry && Object.keys(entry).length === 1))
    return entry as T;
  const id = entryToId(entry);
  return id ? map.get(id) : undefined;
};

const buildMap = <T extends { _id: Id }>(docs: T[]) => {
  const map = new Map<string, T>();
  for (const doc of docs) map.set(doc._id.toString(), doc);
  return map;
};

const dedupeById = <T extends { _id: string }>(items: T[]): T[] => {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item._id)) continue;
    seen.add(item._id);
    out.push(item);
  }
  return out;
};

export const migrateInlineAgents = async () => {
  const record = await migrationCollection.findOne({ name: Migrations.migrateInlineAgents });
  if (record) return;

  try {
    const [personDocs, institutionDocs, tagDocs, contactDocs, addressDocs, physicalEntityDocs] =
      await Promise.all([
        personCollection.find({}).toArray(),
        institutionCollection.find({}).toArray(),
        tagCollection.find({}).toArray(),
        contactCollection.find({}).toArray(),
        addressCollection.find({}).toArray(),
        physicalEntityCollection.find({}).toArray(),
      ]);
    const personMap = buildMap(personDocs as unknown as OldPerson[]);
    const institutionMap = buildMap(institutionDocs as unknown as OldInstitution[]);
    const tagMap = buildMap(tagDocs as unknown as OldTag[]);
    const contactMap = buildMap(contactDocs as unknown as OldContact[]);
    const addressMap = buildMap(addressDocs as unknown as OldAddress[]);
    const physicalEntityMap = buildMap(physicalEntityDocs as unknown as OldPhysicalEntity[]);

    const toContact = (doc: OldContact): IContact => ({
      mail: doc.mail ?? '',
      phonenumber: doc.phonenumber ?? '',
      note: doc.note ?? '',
      creation_date: doc.creation_date ?? 0,
    });

    const resolveContactValue = (value: unknown): IContact => {
      if (value instanceof ObjectId)
        return toContact(contactMap.get(value.toString()) ?? { _id: '' });
      if (!value || typeof value !== 'object') return { ...EMPTY_CONTACT };
      if ('_id' in value && Object.keys(value).length === 1) {
        const doc = resolveEntry(value, contactMap);
        return doc ? toContact(doc) : { ...EMPTY_CONTACT };
      }
      return toContact(value as OldContact);
    };

    const toAddress = (doc: OldAddress): IAddress => ({
      building: doc.building ?? '',
      number: doc.number ?? '',
      street: doc.street ?? '',
      postcode: doc.postcode ?? '',
      city: doc.city ?? '',
      country: doc.country ?? '',
    });

    const resolveAddressValue = (value: unknown): IAddress => {
      if (value instanceof ObjectId)
        return toAddress(addressMap.get(value.toString()) ?? { _id: '' });
      if (!value || typeof value !== 'object') return { ...EMPTY_ADDRESS };
      if ('_id' in value && Object.keys(value).length === 1) {
        const doc = resolveEntry(value, addressMap);
        return doc ? toAddress(doc) : { ...EMPTY_ADDRESS };
      }
      return toAddress(value as OldAddress);
    };

    const buildPerson = (person: OldPerson, entityId: string): IPerson => ({
      _id: person._id.toString(),
      prename: person.prename ?? '',
      name: person.name ?? '',
      roles: person.roles?.[entityId] ?? [],
      contactReference: resolveContactValue(person.contact_references?.[entityId]),
      profile: person.profile ?? null,
    });

    const buildInstitution = (
      institution: OldInstitution,
      entityId: string,
      defaultRoles: string[],
    ): IInstitution => {
      const roles = institution.roles?.[entityId];
      return {
        _id: institution._id.toString(),
        name: institution.name ?? '',
        university: institution.university ?? '',
        roles: roles?.length ? roles : defaultRoles,
        note: institution.notes?.[entityId] ?? '',
        address: resolveAddressValue(institution.addresses?.[entityId]),
        profile: institution.profile ?? null,
      };
    };

    const buildPhyObj = (physicalEntity: OldPhysicalEntity): InlinePhyObj => {
      const phyObjId = physicalEntity._id.toString();
      const { _id, __updatedAt, persons, institutions, place, ...rest } = physicalEntity;
      const inlinePersons = dedupeById(
        (persons ?? [])
          .map(entry => resolveEntry(entry, personMap))
          .filter((person): person is OldPerson => person !== undefined)
          .map(person => buildPerson(person, phyObjId)),
      );
      const inlineInstitutions = dedupeById(
        (institutions ?? [])
          .map(entry => resolveEntry(entry, institutionMap))
          .filter((institution): institution is OldInstitution => institution !== undefined)
          .map(institution => buildInstitution(institution, phyObjId, [])),
      );
      return {
        ...rest,
        place: {
          name: place?.name ?? '',
          geopolarea: place?.geopolarea ?? '',
          address: resolveAddressValue(place?.address),
        },
        persons: inlinePersons,
        institutions: inlineInstitutions,
      } as InlinePhyObj;
    };

    const stats = {
      updatedDigitalEntities: 0,
      unchangedDigitalEntities: 0,
      droppedTags: 0,
      droppedPersons: 0,
      droppedInstitutions: 0,
      mergedPersonLinks: 0,
      dedupedInstitutions: 0,
      droppedPhyObjs: 0,
      flattenedEntities: 0,
    };

    const operations: AnyBulkWriteOperation<ServerDocument<IDigitalEntity>>[] = [];
    const flush = async () => {
      if (operations.length === 0) return;
      await digitalEntityCollection.bulkWrite(operations, { ordered: false });
      operations.length = 0;
    };

    const cursor = digitalEntityCollection.find({});
    for await (const stored of cursor) {
      const doc = stored as unknown as OldDigitalEntity;
      const entityId = doc._id.toString();

      const tags: string[] = [];
      const seenTagValues = new Set<string>();
      for (const entry of doc.tags ?? []) {
        let value: string | undefined;
        if (typeof entry === 'string') {
          value = entry;
        } else {
          const tagDoc = resolveEntry(entry, tagMap);
          value = tagDoc && typeof tagDoc.value === 'string' ? tagDoc.value : undefined;
        }
        if (value === undefined) {
          stats.droppedTags++;
          continue;
        }
        if (seenTagValues.has(value)) continue;
        seenTagValues.add(value);
        tags.push(value);
      }

      const seenPersonIds = new Set<string>();
      const linkedPersonDocs: OldPerson[] = [];
      for (const entry of doc.persons ?? []) {
        const personDoc = resolveEntry(entry, personMap);
        if (!personDoc) {
          stats.droppedPersons++;
          continue;
        }
        const personId = personDoc._id.toString();
        if (seenPersonIds.has(personId)) continue;
        seenPersonIds.add(personId);
        linkedPersonDocs.push(personDoc);
      }
      const persons = linkedPersonDocs.map(person => buildPerson(person, entityId));

      const institutionList: IInstitution[] = [];
      const presentInstitutionIds = new Set<string>();
      for (const entry of doc.institutions ?? []) {
        const institutionDoc = resolveEntry(entry, institutionMap);
        if (!institutionDoc) {
          stats.droppedInstitutions++;
          continue;
        }
        const institutionId = institutionDoc._id.toString();
        if (presentInstitutionIds.has(institutionId)) {
          stats.dedupedInstitutions++;
          continue;
        }
        presentInstitutionIds.add(institutionId);
        institutionList.push(buildInstitution(institutionDoc, entityId, []));
      }

      for (const personDoc of linkedPersonDocs) {
        for (const linkEntry of personDoc.institutions?.[entityId] ?? []) {
          const institutionDoc = resolveEntry(linkEntry, institutionMap);
          if (!institutionDoc) {
            stats.droppedInstitutions++;
            continue;
          }
          const institutionId = institutionDoc._id.toString();
          if (presentInstitutionIds.has(institutionId)) continue;
          presentInstitutionIds.add(institutionId);
          institutionList.push(buildInstitution(institutionDoc, entityId, ['Generic']));
          stats.mergedPersonLinks++;
        }
      }

      let phyObj: InlinePhyObj | undefined;
      const phyList = Array.isArray(doc.phyObjs) ? doc.phyObjs : [];
      if (phyList.length > 1)
        log(`Digital entity ${entityId} has ${phyList.length} phyObjs, keeping the first`);
      const phyEntry = phyList[0];
      if (phyEntry !== undefined && phyEntry !== null) {
        const physicalEntityDoc = resolveEntry(phyEntry, physicalEntityMap);
        if (physicalEntityDoc) phyObj = buildPhyObj(physicalEntityDoc);
        else stats.droppedPhyObjs++;
      }

      const $set: Record<string, unknown> = {};
      const $unset: Record<string, string> = {};
      if (!Bun.deepEquals(doc.tags ?? [], tags)) $set.tags = tags;
      if (!Bun.deepEquals(doc.persons ?? [], persons)) $set.persons = persons;
      if (!Bun.deepEquals(doc.institutions ?? [], institutionList))
        $set.institutions = institutionList;
      if (phyObj) {
        if (!Bun.deepEquals(doc.phyObjs, phyObj)) $set.phyObjs = phyObj;
      } else if (doc.phyObjs !== undefined && doc.phyObjs !== null) {
        $unset.phyObjs = '';
      }

      if (Object.keys($set).length === 0 && Object.keys($unset).length === 0) {
        stats.unchangedDigitalEntities++;
        continue;
      }

      const update: Record<string, unknown> = {};
      if (Object.keys($set).length > 0) update.$set = $set;
      if (Object.keys($unset).length > 0) update.$unset = $unset;
      operations.push({
        updateOne: { filter: { _id: doc._id }, update },
      } as AnyBulkWriteOperation<ServerDocument<IDigitalEntity>>);
      stats.updatedDigitalEntities++;
      if (operations.length >= BATCH_SIZE) await flush();
    }
    await flush();

    const entityOps: AnyBulkWriteOperation<ServerDocument<IEntity>>[] = [];
    for await (const entityDoc of entityCollection.find({})) {
      const related = (entityDoc as unknown as { relatedDigitalEntity?: unknown })
        .relatedDigitalEntity;
      if (!related || typeof related !== 'object' || Array.isArray(related)) continue;
      if (Object.keys(related).length <= 1) continue;
      const relatedId = (related as { _id?: unknown })._id;
      if (stringifyId(relatedId) === undefined) {
        log(
          `Entity ${entityDoc._id.toString()} has an embedded relatedDigitalEntity without a usable _id`,
        );
        continue;
      }
      entityOps.push({
        updateOne: {
          filter: { _id: entityDoc._id },
          update: { $set: { relatedDigitalEntity: { _id: relatedId } } },
        },
      });
      stats.flattenedEntities++;
    }
    if (entityOps.length > 0) await entityCollection.bulkWrite(entityOps, { ordered: false });

    await SearchIndexJobState.buildSearchIndex();

    await migrationCollection.insertOne({
      name: Migrations.migrateInlineAgents,
      completedAt: Date.now(),
    });

    log(
      'Inline-agents migration completed:',
      `${stats.updatedDigitalEntities} digital entities updated (${stats.unchangedDigitalEntities} unchanged),`,
      `${stats.droppedTags} dangling tags dropped,`,
      `${stats.droppedPersons} dangling persons dropped,`,
      `${stats.droppedInstitutions} dangling institutions dropped,`,
      `${stats.dedupedInstitutions} duplicate institutions deduped,`,
      `${stats.mergedPersonLinks} person-linked institutions merged,`,
      `${stats.droppedPhyObjs} dangling phyObjs dropped,`,
      `${stats.flattenedEntities} embedded relatedDigitalEntity copies flattened`,
    );
  } catch (error) {
    err('Inline-agents migration failed — exiting so the deployment can retry it', error);
    process.exit(1);
  }
};
