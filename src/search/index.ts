import { Configuration } from 'src/configuration';
import { err } from 'src/logger';
import { Environment } from 'src/environment';
import { RediSearchService } from 'src/search/service';
import 'src/search/hooks';

// RediSearch only supports full-text indexes on db 0; keys are namespaced via keyPrefix
const SEARCH_DB = 0;

export const searchService = new RediSearchService(
  `redis://${Configuration.Redis.Hostname}:${Configuration.Redis.Port}/${SEARCH_DB}`,
);

if (!Environment.isE2eGenerator) {
  await searchService.waitForConnection().catch(error => {
    err(`Failed to connect to Redis search: ${error.message}`);
  });
  await searchService.ensureIndexes().catch(error => {
    err(`Failed to create Redis search indexes: ${error.message}`);
  });
}
