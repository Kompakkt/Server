import { join } from 'node:path';

export type CaddyLogEntry = {
  level: string;
  ts: number;
  logger: string;
  msg: string;
  request: CaddyLogEntryRequest;
  duration: number;
  size: number;
  status: number;
  resp_headers: Record<string, string[]>;
};

export type CaddyLogEntryRequest = {
  remote_ip: string;
  remote_port: string;
  client_ip: string;
  proto: string;
  method: string;
  host: string;
  uri: string;
  headers: Record<string, string[]>;
};

export const caddyLogsDirectory = join(import.meta.dir, '..', '..', 'caddy_logs');

export const header = (entry: CaddyLogEntry, name: string): string | undefined =>
  entry.request.headers[name]?.[0];

const isHandledRequest = (value: unknown): value is CaddyLogEntry =>
  typeof value === 'object' &&
  value !== null &&
  'request' in value &&
  typeof (value as CaddyLogEntry).request === 'object' &&
  typeof (value as CaddyLogEntry).request?.uri === 'string';

const toEntry = (value: unknown): CaddyLogEntry | undefined => {
  if (!isHandledRequest(value)) return undefined;
  // Caddy timestamps are Unix seconds; normalize to milliseconds.
  if (value.ts < 1e12) value.ts *= 1000;
  return value;
};

const parseLines = (text: string): CaddyLogEntry[] =>
  Bun.JSONL.parse(text).flatMap(value => {
    const entry = toEntry(value);
    return entry ? [entry] : [];
  });
export { parseLines };

// Byte offset per uncompressed log file, so only newly appended lines are parsed again.
const offsets = new Map<string, number>();

const readPlainFile = async (file: string): Promise<CaddyLogEntry[]> => {
  const logFile = Bun.file(join(caddyLogsDirectory, file));
  const size = logFile.size;
  const start = offsets.get(file) ?? 0;
  if (size <= start) return [];
  const text = await logFile.slice(start, size).text();
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline === -1) return [];
  offsets.set(file, start + lastNewline + 1);
  // Only advance to the last newline, so a partially written trailing line
  // is parsed once it is complete.
  return parseLines(text.slice(0, lastNewline + 1));
};

// Reads every plain *.log file below caddy_logs and returns entries that
// have been appended since the last call. Rolled *.log.gz files are handled
// by the Mongo-backed ingestion in ingest.ts.
export const readNewEntries = async (): Promise<CaddyLogEntry[]> => {
  const glob = new Bun.Glob('*.log*');
  const files = (await Array.fromAsync(glob.scan({ cwd: caddyLogsDirectory })))
    .filter(file => !file.endsWith('.gz'))
    .sort();
  const entries: CaddyLogEntry[] = [];
  for (const file of files) entries.push(...(await readPlainFile(file)));
  return entries;
};
