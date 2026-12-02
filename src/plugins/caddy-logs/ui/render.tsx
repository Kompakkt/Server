import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DashboardData } from '../aggregator';
import { DashboardPage } from './dashboard';

// "<" inside the JSON payload is escaped so it can never close the script tag.
const escapeJson = (json: string) => json.replaceAll('<', '\\u003c');

export const renderDashboardHtml = (data: DashboardData, key: string): string => {
  const markup = renderToStaticMarkup(<DashboardPage data={data} />);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Caddy log dashboard</title>
</head>
<body>
  <div id="root">${markup}</div>
  <script id="caddy-logs-data" type="application/json">${escapeJson(JSON.stringify(data))}</script>
  <script src="bundle.js?key=${encodeURIComponent(key)}"></script>
</body>
</html>`;
};
