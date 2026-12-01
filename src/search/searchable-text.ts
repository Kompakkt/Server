import {
  isCompilation,
  isDigitalEntity,
  isEntity,
  isInstitution,
  isPerson,
  isPhysicalEntity,
  type IDigitalEntity,
  type IDocument,
  type IEntity,
  type IPerson,
  type IPhysicalEntity,
  type IPublicProfile,
} from '@kompakkt/common';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

const extractText = (value: unknown): string[] => {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) return [trimmed];
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    return [value.toString()];
  } else if (Array.isArray(value)) {
    return Array.from(new Set(value.flatMap(item => extractText(item))));
  } else if (typeof value === 'object') {
    if (Object.prototype.toString.call(value) === '[object Object]') {
      return Array.from(new Set(Object.values(value).flatMap(val => extractText(val))));
    }
  }
  return [];
};

const prepareInstitution = (institution?: IDocument | IPhysicalEntity | string) =>
  isInstitution(institution)
    ? {
        name: institution.name,
        profileName: (institution as { profileName?: string }).profileName,
        university: institution.university,
      }
    : undefined;

const preparePerson = (person?: IDocument | IPerson | string) =>
  isPerson(person)
    ? {
        name: person.prename + ' ' + person.name,
        profileName: (person as { profileName?: string }).profileName,
        institutions: Object.values(person.institutions).flatMap(iArr =>
          iArr?.map(prepareInstitution),
        ),
      }
    : undefined;

const prepareMetadataEntity = (
  entity?: IDigitalEntity | IPhysicalEntity | IDocument | string,
): Record<string, any> | undefined => {
  if (!isDigitalEntity(entity) && !isPhysicalEntity(entity)) return undefined;
  return {
    title: entity.title,
    description: entity.description,
    persons: entity.persons.map(preparePerson),
    institutions: entity.institutions.map(prepareInstitution),
    phyObjs: isDigitalEntity(entity) ? entity.phyObjs.map(prepareMetadataEntity) : undefined,
  };
};

const prepareEntity = (entity?: IEntity | IDocument) => {
  if (!isEntity(entity)) return undefined;
  const digitalEntity = isDigitalEntity(entity.relatedDigitalEntity)
    ? entity.relatedDigitalEntity
    : undefined;
  return {
    name: entity.name,
    creator: entity.creator?.fullname,
    digitalEntity: prepareMetadataEntity(digitalEntity),
  };
};

export const isProfileLike = (
  data: Record<string, unknown>,
): data is ServerDocument<IPublicProfile> =>
  'type' in data && (data.type === 'user' || data.type === 'organization') && 'socials' in data;

const uniqueJoin = (values: (string | undefined | null)[]): string =>
  Array.from(new Set(values.filter((value): value is string => !!value && value.trim().length > 0)))
    .map(value => value.trim())
    .join(', ');

export const buildSearchableText = (data: Record<string, unknown>): string => {
  if (isProfileLike(data)) {
    return extractText({
      displayName: data.displayName,
      description: data.description,
      location: data.location,
    })
      .join(' ')
      .toLowerCase()
      .trim();
  }

  if (isEntity(data)) {
    return extractText(prepareEntity(data)).join(' ').toLowerCase().trim();
  }

  if (isCompilation(data)) {
    return extractText({
      name: data.name,
      description: data.description,
      creator: data.creator?.fullname,
      entities: Object.values(data.entities).map(prepareEntity),
    })
      .join(' ')
      .toLowerCase()
      .trim();
  }

  return extractText(data).join(' ').toLowerCase().trim();
};

/**
 * Structured, per-collection search fields for RediSearch indexing.
 * Returns undefined when the document type is unknown.
 */
export const buildSearchableFields = (
  data: Record<string, unknown>,
): Record<string, string> | undefined => {
  if (isProfileLike(data)) {
    return {
      displayName: uniqueJoin(extractText(data.displayName)),
      description: uniqueJoin(extractText(data.description)),
      location: uniqueJoin(extractText(data.location)),
    };
  }

  if (isEntity(data)) {
    const digitalEntity = isDigitalEntity(data.relatedDigitalEntity)
      ? data.relatedDigitalEntity
      : undefined;
    const metadata = prepareMetadataEntity(digitalEntity) as
      | {
          title?: string;
          description?: string;
          persons?: Array<
            | {
                name?: string;
                profileName?: string;
                institutions?:
                  | Array<{ name?: string; profileName?: string; university?: string } | undefined>
                  | undefined;
              }
            | undefined
          >;
          institutions?: Array<
            { name?: string; profileName?: string; university?: string } | undefined
          >;
          phyObjs?: Array<
            | {
                title?: string;
                description?: string;
                persons?: Array<{ name?: string; profileName?: string } | undefined> | undefined;
              }
            | undefined
          >;
        }
      | undefined;
    const persons = (metadata?.persons ?? []).filter(Boolean);
    const institutions = [
      ...persons.flatMap(person => person?.institutions ?? []),
      ...(metadata?.institutions ?? []),
    ].filter(Boolean);
    const related = (metadata?.phyObjs ?? []).filter(Boolean);
    return {
      name: uniqueJoin(extractText(data.name)),
      creator: uniqueJoin(extractText(data.creator?.fullname)),
      title: uniqueJoin(extractText(metadata?.title)),
      description: uniqueJoin(extractText(metadata?.description)),
      persons: uniqueJoin(persons.flatMap(person => [person?.name, person?.profileName])),
      institutions: uniqueJoin(
        institutions.flatMap(institution => [
          institution?.name,
          institution?.profileName,
          institution?.university,
        ]),
      ),
      related: uniqueJoin(
        related.flatMap(obj => [
          ...extractText(obj?.title),
          ...extractText(obj?.description),
          ...extractText(obj?.persons?.flatMap(person => [person?.name, person?.profileName])),
        ]),
      ),
    };
  }

  if (isCompilation(data)) {
    return {
      name: uniqueJoin(extractText(data.name)),
      description: uniqueJoin(extractText(data.description)),
      creator: uniqueJoin(extractText(data.creator?.fullname)),
      entities: uniqueJoin(
        Object.values(data.entities).flatMap(entity => extractText(prepareEntity(entity)?.name)),
      ),
    };
  }

  const fallback = extractText(data).join(' ').trim();
  return fallback.length > 0 ? { text: fallback } : undefined;
};

/** Individual words for the suggestion trie of a collection. */
export const extractSuggestionTerms = (fields: Record<string, string>): string[] => {
  const words = Object.values(fields)
    .join(' ')
    .toLowerCase()
    .match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu);
  if (!words) return [];
  return Array.from(new Set(words.filter(word => word.length >= 2))).slice(0, 200);
};
