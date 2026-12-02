import * as React from 'react';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { DashboardData } from '../aggregator';
import { DashboardPage } from './dashboard';

const readEmbeddedData = (): DashboardData => {
  const element = document.getElementById('caddy-logs-data');
  if (!element?.textContent) throw new Error('Dashboard data is missing');
  return JSON.parse(element.textContent) as DashboardData;
};

const App = () => {
  const [data, setData] = useState(readEmbeddedData);

  useEffect(() => {
    const refresh = async () => {
      const key = new URLSearchParams(window.location.search).get('key');
      const response = await fetch(`data?key=${encodeURIComponent(key ?? '')}`);
      if (response.ok) setData((await response.json()) as DashboardData);
    };
    document.getElementById('refresh')?.addEventListener('click', refresh);
  }, []);

  return <DashboardPage data={data} />;
};

// recharts renders nothing server-side, so the SSR markup (layout, tables)
// is replaced by a full client render once the bundle loads.
const rootElement = document.getElementById('root');
if (rootElement) {
  rootElement.replaceChildren();
  createRoot(rootElement).render(<App />);
}
