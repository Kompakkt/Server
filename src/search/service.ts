import { Collection, type ICompilation, type IEntity, type IPublicProfile } from '@kompakkt/common';
import { ObjectId } from 'mongodb';
import { setImmediate } from 'node:timers';
import { err, log, warn } from 'src/logger';
import { RediSearch, type SchemaField, type SearchResult } from 'src/search/redis-search';
import { buildSearchableFields, extractSuggestionTerms } from 'src/search/searchable-text';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

type IndexableDocument = ServerDocument<IEntity | ICompilation | IPublicProfile>;

const SCHEMAS: Record<string, SchemaField[]> = {
  [Collection.entity]: [
    { name: 'name', type: 'TEXT', sortable: true },
    { name: 'creator', type: 'TEXT' },
    { name: 'title', type: 'TEXT' },
    { name: 'description', type: 'TEXT' },
    { name: 'persons', type: 'TEXT' },
    { name: 'institutions', type: 'TEXT' },
    { name: 'related', type: 'TEXT' },
  ],
  [Collection.compilation]: [
    { name: 'name', type: 'TEXT', sortable: true },
    { name: 'description', type: 'TEXT' },
    { name: 'creator', type: 'TEXT' },
    { name: 'entities', type: 'TEXT' },
  ],
  profile: [
    { name: 'displayName', type: 'TEXT', sortable: true },
    { name: 'description', type: 'TEXT' },
    { name: 'location', type: 'TEXT' },
  ],
};

const FALLBACK_SCHEMA: SchemaField[] = [{ name: 'text', type: 'TEXT' }];

const isMissingIndexError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('SEARCH_INDEX_NOT_FOUND') ||
    message.includes('Index not found') ||
    message.includes('Unknown index name') ||
    message.includes('no such index')
  );
};

export class RediSearchService {
  readonly #client: RediSearch;
  readonly #keyPrefix: string;

  #queue = new Map<
    string,
    {
      collection: Collection;
      type: 'index' | 'update' | 'delete';
      document: IndexableDocument;
    }
  >([]);

  #isProcessing = false;

  constructor(redisUrl: string, keyPrefix = 'kompakkt:') {
    this.#client = new RediSearch(redisUrl);
    this.#keyPrefix = keyPrefix;
  }

  async waitForConnection(): Promise<void> {
    await this.#client.ping();
    log(`Connected to Redis search at ${this.#keyPrefix}*`);
  }

  /** Creates all collection indexes; safe to call on every boot. */
  async ensureIndexes(): Promise<void> {
    for (const [collection, schema] of Object.entries(SCHEMAS)) {
      await this.#client.createIndex(`${this.#keyPrefix}${collection}`, { schema });
    }
  }

  async hasExistingData(): Promise<boolean> {
    const collections = Object.keys(SCHEMAS);
    const totals = await Promise.all(
      collections.map(collection =>
        this.#client.redis
          .send('FT.SEARCH', [`${this.#keyPrefix}${collection}`, '*', 'LIMIT', '0', '0'])
          .then((reply: { total_results?: number }) => (reply?.total_results ?? 0) > 0)
          .catch(() => false),
      ),
    );
    return totals.some(Boolean);
  }

  /** Resolves once all queued operations have been processed. */
  async flush(): Promise<void> {
    while (this.#queue.size > 0 || this.#isProcessing) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  indexDocument<T extends IndexableDocument>(
    collection: Collection,
    document: ServerDocument<T>,
  ): void {
    this.#enqueue(collection, 'index', document);
  }

  updateDocument<T extends IndexableDocument>(
    collection: Collection,
    document: ServerDocument<T>,
  ): void {
    this.#enqueue(collection, 'update', document);
  }

  deleteDocument<T extends IndexableDocument>(
    collection: Collection,
    document: ServerDocument<T>,
  ): void {
    this.#enqueue(collection, 'delete', document);
  }

  /** Returns matching document ids for a collection, capped like the Sonic search did. */
  async search(collection: string, query: string, limit = 100): Promise<ObjectId[]> {
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];
    const indexName = this.#indexName(collection);
    const runQuery = () =>
      this.#client.search(indexName, trimmed, {
        limit: Math.min(limit, 100),
        prefixLastTerm: true,
      });
    try {
      let result: SearchResult;
      try {
        result = await runQuery();
      } catch (error) {
        if (!isMissingIndexError(error)) throw error;
        warn(`Search index ${indexName} missing, recreating it and retrying`);
        await this.#client.createIndex(indexName, { schema: this.#schemaFor(collection) });
        result = await runQuery();
      }
      const ids = result.hits.map(hit => new ObjectId(hit.id));
      log(
        `Searched in collection ${collection} with query "${trimmed}", found ${ids.length} results`,
      );
      return ids;
    } catch (error) {
      err(`Failed to search in collection ${collection}:`, error);
      return [];
    }
  }

  /** Word-completion suggestions, matching the previous Sonic suggest semantics. */
  async suggest(collection: string, query: string, limit = 20): Promise<string[]> {
    const trimmed = query.trim();
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const prefix = words.slice(0, -1).join(' ');
    const lastWord = words[words.length - 1];
    try {
      const suggestions = await this.#client.suggest(
        this.#suggestionDictionary(collection),
        lastWord,
        {
          max: Math.min(limit, 20),
        },
      );
      const terms = suggestions.map(suggestion =>
        prefix ? `${prefix} ${suggestion.term}` : suggestion.term,
      );
      log(`Suggest result`, terms.join(' '));
      return terms;
    } catch (error) {
      err(`Failed to suggest in collection ${collection}:`, error);
      return [];
    }
  }

  #suggestionDictionary(collection: string): string {
    return `${this.#keyPrefix}${collection}`;
  }

  #searchTermsKey(collection: string): string {
    return `${this.#keyPrefix}search-terms::${collection}`;
  }

  /** Increments the popularity counter for a searched term (fire-and-forget). */
  recordSearchTerm(collection: string, term: string): void {
    this.#client.redis
      .send('ZINCRBY', [this.#searchTermsKey(collection), '1', term])
      .catch(error => {
        warn(`Failed to record search term for collection "${collection}":`, error);
      });
  }

  /** Most-searched terms for a collection as [term, score] pairs. */
  async popularSearches(collection: string, limit = 10): Promise<[string, number][]> {
    try {
      const result = await this.#client.redis.send('ZRANGE', [
        this.#searchTermsKey(collection),
        '+inf',
        '1',
        'BYSCORE',
        'REV',
        'LIMIT',
        '0',
        limit.toString(),
        'WITHSCORES',
      ]);
      return ((Array.isArray(result) ? result : []) as unknown[]).filter(
        (entry): entry is [string, number] =>
          Array.isArray(entry) && typeof entry[0] === 'string' && !isNaN(Number(entry[1])),
      );
    } catch (error) {
      warn(`Failed to retrieve popular searches for collection "${collection}":`, error);
      return [];
    }
  }

  #indexName(collection: string): string {
    return `${this.#keyPrefix}${collection}`;
  }

  #schemaFor(collection: string): SchemaField[] {
    return SCHEMAS[collection as Collection] ?? FALLBACK_SCHEMA;
  }

  #prepareFields(document: IndexableDocument): Record<string, string> | undefined {
    return buildSearchableFields(document as unknown as Record<string, unknown>);
  }

  async #processQueue(): Promise<void> {
    if (this.#isProcessing || this.#queue.size === 0) return;
    this.#isProcessing = true;

    try {
      while (this.#queue.size > 0) {
        const entry = this.#queue.entries().next().value;
        if (!entry) {
          this.#isProcessing = false;
          return;
        }
        const [key, { collection, type, document }] = entry;
        const docId = document._id.toString();

        try {
          if (type === 'delete') {
            await this.#deleteDocument(collection, document);
          } else {
            await this.#writeDocument(collection, document, type === 'update');
          }
          //log(`Processed search ${type} for ${collection}/${docId}`);
        } catch (error) {
          err(`Failed to process search ${type} for ${collection}/${docId}:`, error);
        }

        this.#queue.delete(key);
      }
    } finally {
      this.#isProcessing = false;
    }

    setImmediate(() => {
      this.#processQueue();
    });
  }

  #enqueue(
    collection: Collection,
    type: 'index' | 'update' | 'delete',
    document: IndexableDocument,
  ): void {
    this.#queue.set(document._id.toString(), {
      collection,
      type,
      document,
    });
    setImmediate(() => {
      this.#processQueue();
    });
  }

  async #writeDocument(
    collection: string,
    document: IndexableDocument,
    isUpdate: boolean,
  ): Promise<void> {
    const docId = document._id.toString();
    const fields = this.#prepareFields(document);
    if (!fields || Object.keys(fields).length === 0) return;

    const indexName = this.#indexName(collection);
    await this.#client.createIndex(indexName, { schema: this.#schemaFor(collection) });
    if (isUpdate) await this.#client.deleteDocument(indexName, docId);
    await this.#client.indexDocument(indexName, docId, fields);

    for (const term of extractSuggestionTerms(fields)) {
      await this.#client.addSuggestion(this.#suggestionDictionary(collection), term, 1, {
        increment: true,
      });
    }
  }

  async #deleteDocument(collection: string, document: IndexableDocument): Promise<void> {
    const indexName = this.#indexName(collection);
    await this.#client.deleteDocument(indexName, document._id.toString());

    const fields = this.#prepareFields(document);
    if (!fields) return;
    for (const term of extractSuggestionTerms(fields)) {
      await this.#client
        .deleteSuggestion(this.#suggestionDictionary(collection), term)
        .catch(() => undefined);
    }
  }

  close(): void {
    this.#client.close();
  }
}
