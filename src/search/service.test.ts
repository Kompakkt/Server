import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Collection } from '@kompakkt/common';
import { ObjectId } from 'mongodb';
import { RediSearch } from './redis-search';
import { RediSearchService } from './service';
import { buildSearchableFields, extractSuggestionTerms } from './searchable-text';

const TEST_REDIS_URL = Bun.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const DOCKER_HINT =
  `Start a throwaway Redis 8 with the search module first:\n` +
  `  docker run --rm -p 6379:6379 docker.io/redis:8-alpine\n` +
  `or override the target with TEST_REDIS_URL=redis://127.0.0.1:<port>.`;

const available = await new RediSearch(TEST_REDIS_URL, {
  connectionTimeout: 1_000,
})
  .ping()
  .then(() => true)
  .catch(() => false);

if (!available) {
  console.warn(
    `\nRedis with the search module not reachable at ${TEST_REDIS_URL}.\n${DOCKER_HINT}\n`,
  );
}

const runId = Math.random().toString(36).slice(2, 10);
const keyPrefix = `t${runId}:`;
const service = new RediSearchService(TEST_REDIS_URL, keyPrefix);
const teardownClient = new RediSearch(TEST_REDIS_URL);

const entityAId = new ObjectId('65aaaaaaaaaaaaaaaaaaaaaa');
const entityBId = new ObjectId('65bbbbbbbbbbbbbbbbbbbbbb');
const compilationId = new ObjectId('65cccccccccccccccccccccc');
const profileId = new ObjectId('65dddddddddddddddddddddd');

const personInstitutions = {
  koeln: [{ name: 'Universität zu Köln', addresses: [] }],
};

const entityA = {
  _id: entityAId,
  name: 'Venus Statue',
  mediaType: 'model',
  online: true,
  finished: true,
  creator: { fullname: 'Zoe Schubert' },
  relatedDigitalEntity: {
    title: 'Aphrodite Replica',
    description: 'Ancient marble sculpture from Greece',
    persons: [
      {
        prename: 'Max',
        name: 'Mustermann',
        profile: { profileId: '65eeeeeeeeeeeeeeeeeeeeee', type: 'user' },
        profileName: 'Voyager',
        institutions: personInstitutions,
      },
    ],
    institutions: [{ name: 'Universität zu Köln', addresses: [] }],
    phyObjs: [
      {
        title: 'Marble Scan',
        description: 'High resolution surface scan',
        persons: [{ prename: 'Eva', name: 'Musterfrau', institutions: {} }],
        institutions: [],
        place: 'Köln',
        collection: 'Antiquities',
      },
    ],
    type: 'model',
    licence: 'CC0',
  },
};

const entityB = {
  _id: entityBId,
  name: 'Discus Thrower',
  mediaType: 'model',
  online: true,
  finished: true,
  creator: { fullname: 'Max Mustermann' },
  relatedDigitalEntity: {
    title: 'Discobolus',
    description: 'Bronze statue of a discus thrower',
    persons: [],
    institutions: [],
    phyObjs: [],
    type: 'model',
    licence: 'CC0',
  },
};

const compilation = {
  _id: compilationId,
  name: 'Greek Antiquities',
  description: 'Collection of ancient statues',
  entities: { [entityAId.toString()]: entityA },
  creator: { fullname: 'Zoe Schubert' },
};

const profile = {
  _id: profileId,
  type: 'user',
  socials: {},
  displayName: 'Zoe Schubert',
  description: 'Digital humanities researcher in Köln',
  location: 'Köln',
};

describe.skipIf(!available)('RediSearchService', () => {
  beforeAll(async () => {
    await service.ensureIndexes();
    service.indexDocument(Collection.entity, entityA as never);
    service.indexDocument(Collection.entity, entityB as never);
    service.indexDocument(Collection.compilation, compilation as never);
    service.indexDocument('profile' as Collection, profile as never);
    await service.flush();
  });

  afterAll(async () => {
    for (const collection of ['entity', 'compilation', 'profile']) {
      await teardownClient
        .dropIndex(`${keyPrefix}${collection}`, { deleteDocuments: true })
        .catch(() => {});
      await teardownClient.redis.del(`suggest:${keyPrefix}${collection}`).catch(() => {});
    }
    await teardownClient.redis.del(`${keyPrefix}search-terms::entity`).catch(() => {});
    service.close();
    teardownClient.close();
  });

  test('search by entity name', async () => {
    const ids = await service.search(Collection.entity, 'venus');
    expect(ids.map(id => id.toString())).toEqual([entityAId.toString()]);
  });

  test('search-as-you-type across terms finds Zoe Schubert by "zoe schub"', async () => {
    const ids = await service.search(Collection.entity, 'zoe schub');
    expect(ids.map(id => id.toString())).toEqual([entityAId.toString()]);
  });

  test('search hits title, description and person fields', async () => {
    expect((await service.search(Collection.entity, 'aphrodite')).map(String)).toEqual([
      entityAId.toString(),
    ]);
    expect((await service.search(Collection.entity, 'sculpture')).map(String)).toEqual([
      entityAId.toString(),
    ]);
    expect((await service.search(Collection.entity, 'mustermann')).map(String).sort()).toEqual([
      entityAId.toString(),
      entityBId.toString(),
    ]);
  });

  test('search finds entities by associated profile displayName', async () => {
    expect((await service.search(Collection.entity, 'voyager')).map(String)).toEqual([
      entityAId.toString(),
    ]);
    const terms = await service.suggest(Collection.entity, 'voy');
    expect(terms).toContain('voyager');
  });

  test('compilation search covers own fields and contained entity names', async () => {
    expect((await service.search(Collection.compilation, 'antiquities')).map(String)).toEqual([
      compilationId.toString(),
    ]);
    expect((await service.search(Collection.compilation, 'venus')).map(String)).toEqual([
      compilationId.toString(),
    ]);
  });

  test('profile search covers displayName, description and location', async () => {
    expect((await service.search('profile' as Collection, 'schubert')).map(String)).toEqual([
      profileId.toString(),
    ]);
    expect((await service.search('profile' as Collection, 'köln')).map(String)).toEqual([
      profileId.toString(),
    ]);
  });

  test('suggest completes the last word', async () => {
    const terms = await service.suggest(Collection.entity, 'schu');
    expect(terms).toContain('schubert');

    const prefixed = await service.suggest(Collection.entity, 'zoe schu');
    expect(prefixed).toContain('zoe schubert');
  });

  test('update rewrites fields and suggestions', async () => {
    const updated = {
      ...entityA,
      relatedDigitalEntity: { ...entityA.relatedDigitalEntity, title: 'Renamed Artefact' },
    };
    service.updateDocument(Collection.entity, updated as never);
    await service.flush();

    expect((await service.search(Collection.entity, 'renamed')).map(String)).toEqual([
      entityAId.toString(),
    ]);
    expect(await service.search(Collection.entity, 'aphrodite')).toEqual([]);
  });

  test('delete removes document and best-effort suggestion terms', async () => {
    service.deleteDocument(Collection.entity, entityA as never);
    await service.flush();

    expect(await service.search(Collection.entity, 'venus')).toEqual([]);

    const terms = await service.suggest(Collection.entity, 'schu');
    expect(terms).not.toContain('schubert');

    expect((await service.search(Collection.entity, 'mustermann')).map(String)).toEqual([
      entityBId.toString(),
    ]);
  });

  test('hasExistingData detects indexed data', async () => {
    expect(await service.hasExistingData()).toBe(true);
  });

  test('popularSearches aggregates recorded search terms', async () => {
    service.recordSearchTerm(Collection.entity, 'venus statue');
    service.recordSearchTerm(Collection.entity, 'venus statue');
    service.recordSearchTerm(Collection.entity, 'discobolus');
    await new Promise(resolve => setTimeout(resolve, 50));

    const popular = await service.popularSearches(Collection.entity, 10);
    expect(popular[0]).toEqual(['venus statue', 2]);
    expect(popular.map(([term]) => term)).toContain('discobolus');
    expect(await service.popularSearches(Collection.compilation, 10)).toEqual([]);
  });

  test('buildSearchableFields extracts structured fields', () => {
    const fields = buildSearchableFields(entityA as never);
    expect(fields?.name).toBe('Venus Statue');
    expect(fields?.creator).toBe('Zoe Schubert');
    expect(fields?.persons).toContain('Max Mustermann');
    expect(fields?.institutions).toContain('Universität zu Köln');
    expect(fields?.related).toContain('Marble Scan');

    const terms = extractSuggestionTerms(fields ?? {});
    expect(terms).toContain('schubert');
    expect(terms).toContain('venus');
  });
});
