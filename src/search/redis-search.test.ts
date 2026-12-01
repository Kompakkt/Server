import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { RediSearch, sanitizeQueryText } from './redis-search';

const TEST_REDIS_URL = Bun.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const DOCKER_HINT =
  `Start a throwaway Redis 8 with the search module first:\n` +
  `  docker run --rm -p 6379:6379 docker.io/redis:8-alpine\n` +
  `or override the target with TEST_REDIS_URL=redis://127.0.0.1:<port>.`;

const client = new RediSearch(TEST_REDIS_URL, {
  connectionTimeout: 1_000,
});

const runId = Math.random().toString(36).slice(2, 10);
const catalogIndex = `t${runId}:catalog`;
const dict = `t${runId}:terms`;
const createdIndexes: string[] = [];

const available = await client
  .ping()
  .then(() => client.hasSearchModule())
  .catch(() => false);

if (!available) {
  console.warn(
    `\nRedis with the search module not reachable at ${TEST_REDIS_URL}.\n${DOCKER_HINT}\n`,
  );
}

describe.skipIf(!available)('RediSearch wrapper', () => {
  beforeAll(async () => {
    await client.createIndex(catalogIndex, {
      schema: [
        { name: 'title', type: 'TEXT', sortable: true },
        { name: 'brand', type: 'TAG', sortable: true },
        { name: 'price', type: 'NUMERIC', sortable: true },
        { name: 'year', type: 'NUMERIC' },
      ],
    });
    createdIndexes.push(catalogIndex);

    await client.indexDocument(catalogIndex, '1', {
      title: 'Wireless Headphones',
      brand: 'Aurora',
      price: 199.99,
      year: 2021,
    });
    await client.indexDocument(catalogIndex, '2', {
      title: 'The Quick Brown Fox',
      brand: 'Borealis',
      price: 49.5,
      year: 2023,
    });
    await client.indexDocument(catalogIndex, '3', {
      title: 'Portable Bluetooth Speaker',
      brand: 'Aurora',
      price: 89,
      year: 2022,
    });
    await client.indexDocument(catalogIndex, '4', {
      title: 'The lazy dogs sleep',
      brand: 'Borealis',
      price: 19.99,
      year: 2020,
    });
  });

  afterAll(async () => {
    for (const index of createdIndexes.splice(0)) {
      await client.dropIndex(index, { deleteDocuments: true }).catch(() => {});
    }
    await client.redis.del(`suggest:${dict}`).catch(() => {});
    client.close();
  });

  test('search module is present', async () => {
    expect(await client.hasSearchModule()).toBe(true);
  });

  test('index lifecycle is idempotent through the wrapper', async () => {
    await client.createIndex(catalogIndex, { schema: [{ name: 'title', type: 'TEXT' }] });
    await client.dropIndex(catalogIndex);
    await client.createIndex(catalogIndex, {
      schema: [
        { name: 'title', type: 'TEXT', sortable: true },
        { name: 'brand', type: 'TAG', sortable: true },
        { name: 'price', type: 'NUMERIC', sortable: true },
        { name: 'year', type: 'NUMERIC' },
      ],
    });
  });

  test('full-text search with stemming', async () => {
    const result = await client.search(catalogIndex, 'quick');
    expect(result.total).toBe(1);
    expect(result.hits.map(hit => hit.id)).toEqual(['2']);
  });

  test('multiple terms are intersected (AND)', async () => {
    const both = await client.search(catalogIndex, 'wireless headphones');
    expect(both.hits.map(hit => hit.id)).toEqual(['1']);

    const differentDocs = await client.search(catalogIndex, 'wireless portable');
    expect(differentDocs.total).toBe(0);
  });

  test('prefix matching on the last term supports search-as-you-type', async () => {
    const partial = await client.search(catalogIndex, 'wireless headp', {
      prefixLastTerm: true,
    });
    expect(partial.hits.map(hit => hit.id)).toEqual(['1']);

    const full = await client.search(catalogIndex, 'wireless headp');
    expect(full.total).toBe(0);
  });

  test('phrase search requires word order', async () => {
    const match = await client.search(catalogIndex, 'lazy dogs', { phrase: true });
    expect(match.total).toBe(1);

    const noMatch = await client.search(catalogIndex, 'dogs lazy', { phrase: true });
    expect(noMatch.total).toBe(0);
  });

  test('fuzzy search tolerates typos', async () => {
    const result = await client.search(catalogIndex, 'wireles', { fuzzy: 1 });
    expect(result.hits.map(hit => hit.id)).toContain('1');

    const distance2 = await client.search(catalogIndex, 'wireles', { fuzzy: 2 });
    expect(distance2.hits.map(hit => hit.id)).toContain('1');
  });

  test('field-restricted search', async () => {
    const result = await client.search(catalogIndex, 'wireless', { inFields: ['title'] });
    expect(result.hits.map(hit => hit.id)).toEqual(['1']);

    const noMatch = await client.search(catalogIndex, 'aurora', { inFields: ['title'] });
    expect(noMatch.total).toBe(0);
  });

  test('tag and numeric range filters', async () => {
    const byTag = await client.search(catalogIndex, 'wireless', {
      filters: ['@brand:{Aurora}'],
    });
    expect(byTag.hits.map(hit => hit.id)).toEqual(['1']);

    const byPrice = await client.search(catalogIndex, 'headphones', {
      filters: ['@price:[50 100]'],
    });
    expect(byPrice.total).toBe(0);

    const byYear = await client.search(catalogIndex, 'fox', {
      filters: ['@year:[2023 2023]'],
    });
    expect(byYear.hits.map(hit => hit.id)).toEqual(['2']);
  });

  test('RETURN projection limits returned fields', async () => {
    const result = await client.search(catalogIndex, 'wireless', {
      returnFields: ['title'],
      limit: 1,
    });
    expect(result.hits).toHaveLength(1);
    expect(Object.keys(result.hits[0].fields).sort()).toEqual(['title']);
  });

  test('user input is sanitized safely', async () => {
    const hostile = 'wireless) (headphones) !';
    const result = await client.search(catalogIndex, hostile, { limit: 5 });
    expect(result.total).toBe(1);
    expect(result.hits[0].id).toBe('1');
    expect(sanitizeQueryText('a:b (c)')).toBe('a b c');
  });

  test('update and delete documents', async () => {
    await client.indexDocument(catalogIndex, '99', {
      title: 'Temporary Gadget',
      brand: 'Tempo',
      price: 5,
    });
    const found = await client.search(catalogIndex, 'gadget');
    expect(found.hits.map(hit => hit.id)).toEqual(['99']);

    await client.indexDocument(catalogIndex, '99', {
      title: 'Renamed Contraption',
      brand: 'Tempo',
      price: 5,
    });
    const updated = await client.search(catalogIndex, 'contraption');
    expect(updated.hits.map(hit => hit.id)).toEqual(['99']);
    const stale = await client.search(catalogIndex, 'gadget');
    expect(stale.total).toBe(0);

    await client.deleteDocument(catalogIndex, '99');
    const gone = await client.search(catalogIndex, 'contraption');
    expect(gone.total).toBe(0);
  });

  test('sorting by sortable field', async () => {
    await client.indexDocument(catalogIndex, '5', {
      title: 'Cheap wireless mouse',
      brand: 'Borealis',
      price: 9.99,
    });
    const result = await client.search(catalogIndex, 'wireless', {
      sortBy: { field: 'price', direction: 'DESC' },
    });
    expect(result.hits.map(hit => hit.id)).toEqual(['1', '5']);
  });

  test('suggestions return all matching terms', async () => {
    await client.addSuggestion(dict, 'hello world', 100);
    await client.addSuggestion(dict, 'hello there', 90);
    await client.addSuggestion(dict, 'help me', 80);
    await client.addSuggestion(dict, 'hero', 70);

    const result = await client.suggest(dict, 'he', { max: 10 });
    expect(result.map(s => s.term).sort()).toEqual(
      ['hello world', 'hello there', 'help me', 'hero'].sort(),
    );
  });

  test('fuzzy suggestions match misspelled prefixes', async () => {
    const result = await client.suggest(dict, 'helo', { fuzzy: true, max: 10 });
    expect(result.map(s => s.term)).toContain('hello world');
  });

  test('MAX limits suggestions', async () => {
    const limited = await client.suggest(dict, 'he', { max: 2 });
    expect(limited).toHaveLength(2);
  });

  test('WITHSCORES parses interleaved reply', async () => {
    const result = await client.suggest(dict, 'hel', { withScores: true });
    const scored = result.filter(s => s.score !== undefined);
    expect(scored.length).toBeGreaterThan(0);
    for (const entry of scored) {
      expect(entry.score).toBeNumber();
      expect(entry.score).toBeGreaterThan(0);
    }
  });

  test('SUGDEL and SUGLEN', async () => {
    const before = await client.suggestionCount(dict);
    await client.addSuggestion(dict, 'deletable entry', 10);
    const afterAdd = await client.suggestionCount(dict);
    expect(afterAdd).toBe(before + 1);

    expect(await client.deleteSuggestion(dict, 'deletable entry')).toBe(true);
    expect(await client.deleteSuggestion(dict, 'deletable entry')).toBe(false);
    expect(await client.suggestionCount(dict)).toBe(before);

    const remaining = await client.suggest(dict, 'deletable', { max: 10 });
    expect(remaining).toHaveLength(0);
  });

  test('test keys are isolated by run id', () => {
    expect(catalogIndex.startsWith(`t${runId}:`)).toBe(true);
    expect(dict.startsWith(`t${runId}:`)).toBe(true);
  });
});
