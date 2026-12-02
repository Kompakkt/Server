import { join } from 'node:path';
import type { WithoutId } from 'mongodb';
import { err, info } from 'src/logger';
import { mongoClient } from 'src/mongo';
import { bucketKey, DashboardAggregator, type StoredDay } from './aggregate';
import { caddyLogsDirectory, parseLines, type CaddyLogEntry } from './parser';

export type IngestOptions = {
  directory?: string;
  database?: string;
};

type StoredLogFile = {
  _id: string;
  size: number;
  lastModified: number;
  sha256: string;
  ingestedAt: number;
  days: StoredDay[];
};

const filesCollection = (database: string) =>
  mongoClient.db(database).collection<StoredLogFile>('files');

const groupByDate = (entries: CaddyLogEntry[]) => {
  const byDate = new Map<string, CaddyLogEntry[]>();
  for (const entry of entries) {
    const date = bucketKey(entry.ts);
    const day = byDate.get(date);
    if (day) day.push(entry);
    else byDate.set(date, [entry]);
  }
  return byDate;
};

const ingestGzipFile = async (file: string, directory: string, database: string): Promise<StoredDay[]> => {
  const collection = filesCollection(database);
  const logFile = Bun.file(join(directory, file));
  const size = logFile.size;
  const lastModified = logFile.lastModified;
  const stored = await collection.findOne({ _id: file });
  if (stored && stored.size === size && stored.lastModified === lastModified) {
    return stored.days ?? [];
  }

  const compressed = new Uint8Array(await logFile.arrayBuffer());
  const sha256 = new Bun.CryptoHasher('sha256').update(compressed).digest('hex');
  // The live access log already covers the current day, so a gz snapshot of it
  // must not be stored a second time.
  const today = bucketKey(Date.now());
  const entries = parseLines(new TextDecoder().decode(Bun.gunzipSync(compressed))).filter(
    entry => bucketKey(entry.ts) < today,
  );
  const days: StoredDay[] = [];
  for (const dayEntries of groupByDate(entries).values()) {
    const aggregate = new DashboardAggregator();
    for (const entry of dayEntries) aggregate.add(entry);
    days.push(aggregate.toStoredDay());
  }

  const storedFile = { size, lastModified, sha256, ingestedAt: Date.now(), days };
  await collection.replaceOne(
    { _id: file },
    storedFile as unknown as WithoutId<StoredLogFile>,
    { upsert: true },
  );
  return days;
};

export const ingestRolledLogs = async (options?: IngestOptions): Promise<StoredDay[]> => {
  const directory = options?.directory ?? caddyLogsDirectory;
  const database = options?.database ?? 'caddylogs';
  const glob = new Bun.Glob('*.log.gz');
  const files = (await Array.fromAsync(glob.scan({ cwd: directory }))).sort();
  const days: StoredDay[] = [];
  let ingested = 0;
  for (const file of files) {
    try {
      const fileDays = await ingestGzipFile(file, directory, database);
      days.push(...fileDays);
      ingested++;
    } catch (error) {
      err(`Failed to ingest rolled Caddy log file ${file}`, error);
    }
  }
  info(`Ingested rolled Caddy logs from ${ingested}/${files.length} files into MongoDB`);
  return days;
};

export const loadStoredDays = async (database = 'caddylogs'): Promise<StoredDay[]> => {
  const documents = await filesCollection(database).find().toArray();
  return documents.flatMap(document => document.days ?? []);
};
