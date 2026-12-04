import { UAParser } from 'ua-parser-js';
import { header, type CaddyLogEntry } from './parser';

export type DayBucket = {
  date: string;
  requests: number;
  statuses: Record<string, number>;
};

export type UserAgentCount = {
  browser: string;
  version: string;
  os: string;
  count: number;
};

export type RefererOriginCount = {
  origin: string;
  count: number;
};

export type DashboardData = {
  generatedAt: number;
  totalRequests: number;
  firstSeen: number | null;
  lastSeen: number | null;
  days: DayBucket[];
  statuses: { status: string; count: number }[];
  userAgents: UserAgentCount[];
  operatingSystems: { os: string; count: number }[];
  referers: {
    direct: number;
    internal: number;
    external: RefererOriginCount[];
  };
};

// Persisted per-day aggregate of rolled (immutable) Caddy logs; rebuilt from
// the gz files whenever the stored shape needs to change.
export type StoredDay = {
  date: string;
  requests: number;
  statuses: Record<string, number>;
  userAgents: Record<string, number>;
  operatingSystems: Record<string, number>;
  referers: { direct: number; internal: number; external: Record<string, number> };
  firstSeen: number;
  lastSeen: number;
};

const TOP_USER_AGENTS = 20;
const TOP_EXTERNAL_REFERERS = 15;

const userAgentCache = new Map<string, { browser: string; version: string; os: string }>();

const parseUserAgent = (userAgent: string) => {
  let cached = userAgentCache.get(userAgent);
  if (!cached) {
    const parsed = UAParser(userAgent);
    cached = {
      browser: parsed.browser.name ?? 'Unknown',
      version: parsed.browser.major ?? '',
      os: parsed.os.name ?? 'Unknown',
    };
    userAgentCache.set(userAgent, cached);
  }
  return cached;
};

export const bucketKey = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10);

const refererOrigin = (entry: CaddyLogEntry): string => {
  const referer = header(entry, 'Referer');
  if (!referer) return 'direct';
  try {
    const origin = new URL(referer).host;
    return origin === entry.request.host ? 'internal' : origin;
  } catch {
    return 'direct';
  }
};

export class DashboardAggregator {
  totalRequests = 0;
  firstSeen: number | null = null;
  lastSeen: number | null = null;
  days = new Map<string, DayBucket>();
  statuses = new Map<string, number>();
  userAgents = new Map<string, number>();
  operatingSystems = new Map<string, number>();
  directReferers = 0;
  internalReferers = 0;
  externalReferers = new Map<string, number>();

  add(entry: CaddyLogEntry) {
    this.totalRequests++;
    const { ts } = entry;
    if (this.firstSeen === null || ts < this.firstSeen) this.firstSeen = ts;
    if (this.lastSeen === null || ts > this.lastSeen) this.lastSeen = ts;

    const date = bucketKey(ts);
    let day = this.days.get(date);
    if (!day) {
      day = { date, requests: 0, statuses: {} };
      this.days.set(date, day);
    }
    day.requests++;

    const status = Number.isFinite(entry.status) ? String(entry.status) : 'unknown';
    this.statuses.set(status, (this.statuses.get(status) ?? 0) + 1);
    day.statuses[status] = (day.statuses[status] ?? 0) + 1;

    const userAgent = header(entry, 'User-Agent');
    if (userAgent) {
      const parsed = parseUserAgent(userAgent);
      const key = `${parsed.browser}|${parsed.version}|${parsed.os}`;
      this.userAgents.set(key, (this.userAgents.get(key) ?? 0) + 1);
      this.operatingSystems.set(parsed.os, (this.operatingSystems.get(parsed.os) ?? 0) + 1);
    } else {
      this.userAgents.set('unknown||Unknown', (this.userAgents.get('unknown||Unknown') ?? 0) + 1);
      this.operatingSystems.set('Unknown', (this.operatingSystems.get('Unknown') ?? 0) + 1);
    }

    const referer = refererOrigin(entry);
    if (referer === 'direct') this.directReferers++;
    else if (referer === 'internal') this.internalReferers++;
    else this.externalReferers.set(referer, (this.externalReferers.get(referer) ?? 0) + 1);
  }

  addStoredDay(stored: StoredDay) {
    this.totalRequests += stored.requests;
    if (this.firstSeen === null || stored.firstSeen < this.firstSeen)
      this.firstSeen = stored.firstSeen;
    if (this.lastSeen === null || stored.lastSeen > this.lastSeen) this.lastSeen = stored.lastSeen;

    this.days.set(stored.date, {
      date: stored.date,
      requests: stored.requests,
      statuses: { ...stored.statuses },
    });

    for (const [status, count] of Object.entries(stored.statuses)) {
      this.statuses.set(status, (this.statuses.get(status) ?? 0) + count);
    }
    for (const [key, count] of Object.entries(stored.userAgents)) {
      this.userAgents.set(key, (this.userAgents.get(key) ?? 0) + count);
    }
    for (const [os, count] of Object.entries(stored.operatingSystems)) {
      this.operatingSystems.set(os, (this.operatingSystems.get(os) ?? 0) + count);
    }
    this.directReferers += stored.referers.direct;
    this.internalReferers += stored.referers.internal;
    for (const [origin, count] of Object.entries(stored.referers.external)) {
      this.externalReferers.set(origin, (this.externalReferers.get(origin) ?? 0) + count);
    }
  }

  // Ingestion folds exactly one day per aggregate instance, so the global
  // counters below are that day's counters.
  toStoredDay(): StoredDay {
    const [day] = [...this.days.values()];
    if (this.days.size !== 1 || !day) {
      throw new Error('toStoredDay requires an aggregate covering exactly one day');
    }
    return {
      date: day.date,
      requests: day.requests,
      statuses: { ...day.statuses },
      userAgents: Object.fromEntries(this.userAgents),
      operatingSystems: Object.fromEntries(this.operatingSystems),
      referers: {
        direct: this.directReferers,
        internal: this.internalReferers,
        external: Object.fromEntries(this.externalReferers),
      },
      firstSeen: this.firstSeen ?? 0,
      lastSeen: this.lastSeen ?? 0,
    };
  }

  snapshot(): DashboardData {
    const external = [...this.externalReferers.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_EXTERNAL_REFERERS)
      .map(([origin, count]) => ({ origin, count }));
    const userAgents = [...this.userAgents.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_USER_AGENTS)
      .map(([key, count]) => {
        const [browser, version, os] = key.split('|');
        return { browser, version, os, count };
      });
    return {
      generatedAt: Date.now(),
      totalRequests: this.totalRequests,
      firstSeen: this.firstSeen,
      lastSeen: this.lastSeen,
      days: [...this.days.values()].sort((a, b) => a.date.localeCompare(b.date)),
      statuses: [...this.statuses.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([status, count]) => ({ status, count })),
      userAgents,
      operatingSystems: [...this.operatingSystems.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, TOP_USER_AGENTS)
        .map(([os, count]) => ({ os, count })),
      referers: {
        direct: this.directReferers,
        internal: this.internalReferers,
        external,
      },
    };
  }
}
