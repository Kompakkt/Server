import { err } from 'src/logger';
import { DashboardAggregator, type DashboardData } from './aggregate';
import { ingestRolledLogs, loadStoredDays } from './ingest';
import { readNewEntries } from './parser';

export type {
  DashboardData,
  DayBucket,
  RefererOriginCount,
  StoredDay,
  UserAgentCount,
} from './aggregate';

let aggregator: DashboardAggregator | undefined;
let storedDaysLoaded: Promise<void> | undefined;

// Rolled gz logs live in MongoDB and are folded into memory once per process;
// the live access log is re-parsed from scratch after every server reload.
const ensureStoredDays = () => {
  storedDaysLoaded ??= (async () => {
    await ingestRolledLogs();
    const days = await loadStoredDays();
    aggregator ??= new DashboardAggregator();
    for (const day of days) aggregator.addStoredDay(day);
  })().catch(error => {
    storedDaysLoaded = undefined;
    err('Failed to load stored caddy log aggregates', error);
  });
  return storedDaysLoaded;
};

// Parses any newly appended log lines and folds them into a single running
// aggregate. Between calls only fresh bytes of the plain log are read.
export const getDashboardData = async (): Promise<DashboardData> => {
  aggregator ??= new DashboardAggregator();
  await ensureStoredDays();
  for (const entry of await readNewEntries()) aggregator.add(entry);
  return aggregator.snapshot();
};
