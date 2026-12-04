import Elysia, { t } from 'elysia';
import { apiKeyService } from 'src/routers/handlers/api-key.service';
import configServer from 'src/server.config';
import { getDashboardData } from './aggregator';
import { readNewEntries } from './parser';
import { buildClientBundle, clientBundlePath } from './ui/bundle';
import { renderDashboardHtml } from './ui/render';

export const caddyLogsRouterTag = 'Caddy Logs';

const caddyLogsRouter = new Elysia()
  .use(configServer)
  .use(apiKeyService)
  .group('/caddy-logs', app => {
    app.get(
      '/health',
      async () => {
        try {
          await readNewEntries();
        } catch (error) {
          console.error(error);
        }
        return { status: 'OK' };
      },
      {
        hasValidApiKey: true,
        response: {
          200: t.Object({ status: t.String() }),
        },
        detail: {
          tags: [caddyLogsRouterTag],
          description: 'Health check for caddy logs',
        },
      },
    );

    app.get(
      '/dashboard',
      async ({ request }) => {
        const key = new URL(request.url).searchParams.get('key') ?? '';
        const data = await getDashboardData();
        return new Response(renderDashboardHtml(data, key), {
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      },
      {
        hasValidApiKey: true,
        detail: {
          tags: [caddyLogsRouterTag],
          description: 'Caddy log dashboard (SSR React page)',
        },
      },
    );

    app.get(
      '/bundle.js',
      async () => {
        await buildClientBundle();
        const bundle = Bun.file(clientBundlePath);
        if (bundle.size === 0) return new Response('Client bundle not built', { status: 503 });
        return new Response(bundle, {
          headers: {
            'Content-Type': 'text/javascript; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        });
      },
      {
        hasValidApiKey: true,
        detail: {
          tags: [caddyLogsRouterTag],
          description: 'Client bundle for the caddy log dashboard',
        },
      },
    );

    app.get(
      '/data',
      async () => {
        const data = await getDashboardData();
        return new Response(JSON.stringify(data), {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      },
      {
        hasValidApiKey: true,
        detail: {
          tags: [caddyLogsRouterTag],
          description: 'Aggregated caddy log data as JSON',
        },
      },
    );

    return app;
  });

export default caddyLogsRouter;
