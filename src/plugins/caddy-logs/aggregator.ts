import { err } from 'src/logger';
import { DashboardAggregator, type DashboardData } from './aggregate';
import { ingestRolledLogs, loadStoredFiles } from './ingest';
import { readNewEntries } from './parser';

export type {
  DashboardData,
  DayBucket,
  RefererOriginCount,
  StoredDay,
  UserAgentCount,
} from './aggregate';

// Rolled gz logs live in MongoDB and each stored file's days are folded into
// memory at most once per process; the live access log is re-parsed from
// scratch after every server reload.
const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
let aggregator: DashboardAggregator | undefined;
let refreshPromise: Promise<void> | undefined;
let lastRefresh = 0;
const foldedFiles = new Set<string>();

const refreshStoredDays = () => {
  refreshPromise ??= (async () => {
    await ingestRolledLogs();
    const documents = await loadStoredFiles();
    aggregator ??= new DashboardAggregator();
    for (const document of documents) {
      if (foldedFiles.has(document._id)) continue;
      foldedFiles.add(document._id);
      for (const day of document.days ?? []) aggregator.addStoredDay(day);
    }
    lastRefresh = Date.now();
  })()
    .catch(error => {
      err('Failed to refresh stored caddy log aggregates', error);
    })
    .finally(() => {
      refreshPromise = undefined;
    });
  return refreshPromise;
};

// Parses any newly appended log lines and folds them into a single running
// aggregate. Between calls only fresh bytes of the plain log are read; rolled
// gz files are re-ingested at most once per refresh interval.
export const getDashboardData = async (): Promise<DashboardData> => {
  aggregator ??= new DashboardAggregator();
  if (Date.now() - lastRefresh >= REFRESH_INTERVAL_MS) await refreshStoredDays();
  for (const entry of await readNewEntries()) aggregator.add(entry);
  return aggregator.snapshot();
};
