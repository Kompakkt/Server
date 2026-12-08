import * as React from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { DashboardData } from '../aggregator';

const COLORS = [
  '#4e79a7',
  '#f28e2b',
  '#e15759',
  '#76b7b2',
  '#59a14f',
  '#edc948',
  '#b07aa1',
  '#ff9da7',
];

const formatCount = (value: unknown) =>
  Number(value ?? 0).toLocaleString('en-US', { notation: 'compact' });

const Card = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section
    style={{
      background: '#fff',
      borderRadius: 8,
      padding: 16,
      boxShadow: '0 1px 3px rgba(0,0,0,0.12)',
      display: 'flex',
      flexDirection: 'column',
      maxHeight: 600,
      overflowY: 'auto',
    }}
  >
    <h2 style={{ margin: '0 0 12px', fontSize: 16, fontWeight: 600 }}>{title}</h2>
    {children}
  </section>
);

const RefererPie = ({ data }: { data: DashboardData }) => {
  const externalTotal = data.referers.external.reduce((sum, entry) => sum + entry.count, 0);
  const slices = [
    { name: 'Direct', value: data.referers.direct },
    { name: 'Internal', value: data.referers.internal },
    { name: 'External', value: externalTotal },
  ].filter(slice => slice.value > 0);
  if (slices.length === 0) return <p style={{ color: '#777' }}>No requests recorded yet.</p>;
  return (
    <PieChart height={240} width="100%">
      <Pie
        data={slices}
        dataKey="value"
        nameKey="name"
        cx="50%"
        cy="50%"
        outerRadius={90}
        label={false}
      >
        {slices.map((slice, index) => (
          <Cell key={slice.name} fill={COLORS[index % COLORS.length]} />
        ))}
      </Pie>
      <Legend />
      <Tooltip formatter={formatCount} />
    </PieChart>
  );
};

export const DashboardPage = ({ data }: { data: DashboardData }) => (
  <div
    style={{
      fontFamily: 'system-ui, sans-serif',
      background: '#f4f5f7',
      minHeight: '100vh',
      padding: 24,
      color: '#222',
    }}
  >
    <style>{`
      body { margin: 0; }
      table { border-collapse: collapse; width: 100%; }
      th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #eee; }
      th { font-weight: 600; font-size: 13px; color: #666; }
      td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
      button { cursor: pointer; }
    `}</style>
    <header
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 20,
      }}
    >
      <div>
        <h1 style={{ margin: 0, fontSize: 22 }}>Caddy log dashboard</h1>
        <p style={{ margin: '4px 0 0', color: '#666', fontSize: 13 }}>
          {data.totalRequests.toLocaleString('en-US')} requests
          {data.firstSeen !== null &&
            data.lastSeen !== null &&
            `, ${new Date(data.firstSeen).toLocaleDateString('en-GB')} – ${new Date(data.lastSeen).toLocaleDateString('en-GB')}`}
        </p>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span style={{ fontSize: 12, color: '#888' }}>
          Data as of {new Date(data.generatedAt).toLocaleString('en-GB')}
        </span>
        <button
          type="button"
          id="refresh"
          style={{
            padding: '6px 14px',
            borderRadius: 6,
            border: '1px solid #ccc',
            background: '#fff',
          }}
        >
          Refresh
        </button>
      </div>
    </header>

    <main
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))',
        gridTemplateRows: 'repeat(auto-fit, minmax(440px, auto))',
        gap: 20,
      }}
    >
      <Card title="Requests per day">
        <div suppressHydrationWarning style={{ flex: 1, minHeight: 240 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              layout="vertical"
              data={[...data.days].reverse()}
            >
              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 11 }} tickFormatter={formatCount} />
              <YAxis
                type="category"
                dataKey="date"
                width={90}
                tick={{ fontSize: 11 }}
              />
              <Tooltip formatter={formatCount} />
              <Bar dataKey="requests" fill="#4e79a7" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card title="Referers">
        <div suppressHydrationWarning style={{ flex: 1, minHeight: 240 }}>
          <RefererPie data={data} />
        </div>
      </Card>

      <Card title="Browsers">
        <div suppressHydrationWarning style={{ flex: 1, minHeight: 240 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              layout="vertical"
              data={data.userAgents.map(entry => ({
                name: `${entry.browser} ${entry.version}`.trim(),
                count: entry.count,
              }))}
            >
              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 11 }} tickFormatter={formatCount} />
              <YAxis type="category" dataKey="name" width={140} tick={{ fontSize: 11 }} />
              <Tooltip formatter={formatCount} />
              <Bar dataKey="count" fill="#76b7b2" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card title="Operating systems">
        <div suppressHydrationWarning style={{ flex: 1, minHeight: 240 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              layout="vertical"
              data={data.operatingSystems.map(entry => ({ name: entry.os, count: entry.count }))}
            >
              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 11 }} tickFormatter={formatCount} />
              <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 11 }} />
              <Tooltip formatter={formatCount} />
              <Bar dataKey="count" fill="#f28e2b" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card title="Status codes">
        <div suppressHydrationWarning style={{ flex: 1, minHeight: 240 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              layout="vertical"
              data={data.statuses.map(entry => ({ name: entry.status, count: entry.count }))}
            >
              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
              <XAxis type="number" tick={{ fontSize: 11 }} tickFormatter={formatCount} />
              <YAxis type="category" dataKey="name" width={60} tick={{ fontSize: 11 }} />
              <Tooltip formatter={formatCount} />
              <Bar dataKey="count" fill="#b07aa1" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card title="External referers">
        {data.referers.external.length === 0 ? (
          <p style={{ color: '#777' }}>No external referers recorded.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Origin</th>
                <th className="num">Requests</th>
              </tr>
            </thead>
            <tbody>
              {data.referers.external.map(entry => (
                <tr key={entry.origin}>
                  <td>{entry.origin}</td>
                  <td className="num">{entry.count.toLocaleString('en-US')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </main>
  </div>
);
