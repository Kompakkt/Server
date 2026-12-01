/**
 * RediSearch wrapper over Bun.RedisClient (Redis 8+ with the bundled search module).
 *
 * Intended replacement for Sonic: full-text search, fuzzy search and autocomplete
 * suggestions, but with structured documents (typed fields), filters, sorting and
 * Levenshtein fuzzy matching instead of one opaque text blob.
 */

export type SchemaFieldType = 'TEXT' | 'TAG' | 'NUMERIC';

export interface SchemaField {
  name: string;
  type: SchemaFieldType;
  sortable?: boolean;
  noindex?: boolean;
}

export interface CreateIndexOptions {
  schema: SchemaField[];
  /** Defaults to `${indexName}:` */
  prefix?: string;
  /** Case-insensitive matching for TEXT fields (default in RediSearch anyway) */
  stopwords?: string[];
}

export interface SearchOptions {
  limit?: number;
  offset?: number;
  /** Restrict the query to these fields (union). TEXT fields for terms, TAG fields for exact values. */
  inFields?: string[];
  /** Match the whole query as a phrase instead of independent terms. */
  phrase?: boolean;
  /** Levenshtein distance for fuzzy term matching. */
  fuzzy?: 1 | 2;
  /** Treat the last term as a prefix (e.g. "zoe schub" also matches "Schubert"). */
  prefixLastTerm?: boolean;
  /** Raw filter clauses appended to the query, e.g. `@price:[10 100]`. */
  filters?: string[];
  /** Only return these fields in `hits[].fields`. */
  returnFields?: string[];
  /** SORTABLE field to order results by. */
  sortBy?: { field: string; direction?: 'ASC' | 'DESC' };
}

export interface SearchHit {
  id: string;
  score: number;
  fields: Record<string, string>;
}

export interface SearchResult {
  total: number;
  hits: SearchHit[];
}

export interface AddSuggestionOptions {
  /** Add to the existing entry's score instead of replacing it. */
  increment?: boolean;
  payload?: string;
}

export interface SuggestOptions {
  max?: number;
  /** Levenshtein distance for fuzzy prefix matching. */
  fuzzy?: boolean;
  withScores?: boolean;
  withPayloads?: boolean;
}

export interface Suggestion {
  term: string;
  score?: number;
  payload?: string | null;
}

// Characters with syntactic meaning in RediSearch queries.
const querySpecialChars = /[,.<>{}[\]"?:;!@#$%^&*()+=~|/\\-]/;

/** Strip query syntax so free-text input is always safe to embed in a query. */
export const sanitizeQueryText = (text: string): string =>
  text
    .split('')
    .map(char => (querySpecialChars.test(char) ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

/** Preserve special characters as literal text by escaping them. */
export const escapeQueryText = (text: string): string =>
  Array.from(text)
    .map(char => (querySpecialChars.test(char) ? `\\${char}` : char))
    .join('');

const fuzzyWrap = (term: string, distance: 1 | 2): string =>
  distance === 2 ? `%%${term}%%` : `%${term}%`;

type ParsedSearchReply = {
  total_results?: number;
  results?: Array<{ id?: string; score?: number; extra_attributes?: Record<string, string> }>;
};

export class RediSearch {
  public readonly redis: Bun.RedisClient;

  constructor(url: string, options?: Bun.RedisOptions) {
    this.redis = new Bun.RedisClient(url, options);
  }

  async ping(): Promise<void> {
    await this.redis.send('PING', []);
  }

  async hasSearchModule(): Promise<boolean> {
    const modules = (await this.redis.send('MODULE', ['LIST'])) as Array<Record<string, unknown>>;
    if (!Array.isArray(modules)) return false;
    return modules.some(
      mod => typeof mod?.name === 'string' && mod.name.toLowerCase() === 'search',
    );
  }

  async createIndex(name: string, options: CreateIndexOptions): Promise<void> {
    const prefix = options.prefix ?? `${name}:`;
    const args: string[] = [name, 'ON', 'HASH', 'PREFIX', '1', prefix, 'SCHEMA'];
    for (const field of options.schema) {
      args.push(field.name, field.type);
      if (field.sortable) args.push('SORTABLE');
      if (field.noindex) args.push('NOINDEX');
    }
    try {
      await this.redis.send('FT.CREATE', args);
    } catch (error) {
      if (String(error).includes('Index already exists')) return;
      throw error;
    }
  }

  async dropIndex(name: string, options?: { deleteDocuments?: boolean }): Promise<void> {
    const args = options?.deleteDocuments ? [name, 'DD'] : [name];
    await this.redis.send('FT.DROPINDEX', args);
  }

  async indexDocument(
    indexName: string,
    docId: string,
    fields: Record<string, string | number | boolean>,
  ): Promise<void> {
    const key = `${indexName}:${docId}`;
    const values = Object.fromEntries(
      Object.entries(fields).map(([field, value]) => [field, String(value)]),
    );
    await this.redis.hset(key, values);
  }

  async deleteDocument(indexName: string, docId: string): Promise<void> {
    await this.redis.del(`${indexName}:${docId}`);
  }

  async search(
    indexName: string,
    query: string,
    options: SearchOptions = {},
  ): Promise<SearchResult> {
    const sanitized = sanitizeQueryText(query);
    const terms = sanitized.split(' ').filter(Boolean);
    let core = options.phrase
      ? `"${sanitized}"`
      : terms
          .map((term, index) => {
            if (options.fuzzy) return fuzzyWrap(term, options.fuzzy);
            if (options.prefixLastTerm && index === terms.length - 1) return `${term}*`;
            return term;
          })
          .join(' ');

    const clauses = [options.inFields?.length ? `@${options.inFields.join('|')}:(${core})` : core];
    clauses.push(...(options.filters ?? []));

    const args = [
      indexName,
      clauses.join(' '),
      'LIMIT',
      String(options.offset ?? 0),
      String(options.limit ?? 10),
    ];

    if (options.returnFields?.length) {
      args.push('RETURN', String(options.returnFields.length), ...options.returnFields);
    }

    if (options.sortBy) {
      args.push('SORTBY', options.sortBy.field, options.sortBy.direction ?? 'ASC');
    }

    const reply = (await this.redis.send('FT.SEARCH', args)) as ParsedSearchReply;
    return this.#parseSearchReply(indexName, reply);
  }

  #parseSearchReply(indexName: string, reply: ParsedSearchReply): SearchResult {
    const prefixLength = indexName.length + 1;
    const results = reply.results ?? [];
    return {
      total: reply.total_results ?? results.length,
      hits: results.map(hit => ({
        id: (hit.id ?? '').slice(prefixLength),
        score: hit.score ?? 0,
        fields: hit.extra_attributes ?? {},
      })),
    };
  }

  async addSuggestion(
    dictionary: string,
    term: string,
    score = 1,
    options: AddSuggestionOptions = {},
  ): Promise<void> {
    const args = [`suggest:${dictionary}`, term, String(score)];
    if (options.increment) args.push('INCR');
    if (options.payload !== undefined) args.push('PAYLOAD', options.payload);
    await this.redis.send('FT.SUGADD', args);
  }

  async suggest(
    dictionary: string,
    prefix: string,
    options: SuggestOptions = {},
  ): Promise<Suggestion[]> {
    const args = [`suggest:${dictionary}`, prefix];
    if (options.fuzzy) args.push('FUZZY');
    if (options.max !== undefined) args.push('MAX', String(options.max));
    if (options.withScores) args.push('WITHSCORES');
    if (options.withPayloads) args.push('WITHPAYLOADS');

    const reply = (await this.redis.send('FT.SUGGET', args)) as unknown[];
    if (!Array.isArray(reply)) return [];

    if (!options.withScores && !options.withPayloads) {
      return reply
        .filter((entry): entry is string => typeof entry === 'string')
        .map(term => ({ term }));
    }

    const stride = options.withScores && options.withPayloads ? 3 : 2;
    const suggestions: Suggestion[] = [];
    for (let i = 0; i + stride - 1 < reply.length; i += stride) {
      const entry: Suggestion = { term: String(reply[i]) };
      if (options.withScores) {
        const score = Number(reply[i + 1]);
        entry.score = Number.isNaN(score) ? undefined : score;
      }
      if (options.withPayloads) {
        const payload = reply[i + stride - 1];
        entry.payload = typeof payload === 'string' ? payload : null;
      }
      suggestions.push(entry);
    }
    return suggestions;
  }

  async deleteSuggestion(dictionary: string, term: string): Promise<boolean> {
    const result = await this.redis.send('FT.SUGDEL', [`suggest:${dictionary}`, term]);
    return result === 1;
  }

  async suggestionCount(dictionary: string): Promise<number> {
    const result = await this.redis.send('FT.SUGLEN', [`suggest:${dictionary}`]);
    return Number(result);
  }

  close(): void {
    this.redis.close();
  }
}
