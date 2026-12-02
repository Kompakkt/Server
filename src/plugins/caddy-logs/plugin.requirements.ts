import { ObjectId } from 'mongodb';
import { log } from 'src/logger';
import { apiKeyCollection } from 'src/mongo';

export default async () => {
  const apiKey = Bun.env['CONFIGURATION_EXTENSION_CADDYLOGS_API_KEY'];
  if (!apiKey) return false;

  const existing = await apiKeyCollection.findOne({ key: apiKey });
  if (!existing) {
    log(`Creating new CaddyLogs API key`);
    const result = await apiKeyCollection
      .insertOne({
        _id: new ObjectId(),
        description: 'Caddy Logs integration',
        key: apiKey,
        issueDate: Date.now(),
        routes: ['/caddy-logs/'],
      })
      .then(result => {
        log(`Created CaddyLogs API key with Id: ${result.insertedId}`);
        return true;
      });
    if (!result) {
      log(`Failed to create CaddyLogs API key`);
      return false;
    }
    return true;
  }

  log(`CaddyLogs API key already exists`);

  return true;
};
