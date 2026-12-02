import { Plugin } from '../plugin-controller';
import { log } from 'src/logger';
import caddyLogsRouter, { caddyLogsRouterTag } from './router';
import { buildClientBundle } from './ui/bundle';

class CaddyLogsPlugin extends Plugin {
  routers = {
    caddyLogsRouter: {
      router: caddyLogsRouter,
      tag: caddyLogsRouterTag,
      description: 'Caddy log visualizations',
    },
  };

  async load(_pluginArgs?: unknown): Promise<boolean> {
    try {
      if (await buildClientBundle()) log('Rebuilt caddy-logs client bundle');
    } catch (error) {
      console.error('Failed to build caddy-logs client bundle', error);
    }
    return true;
  }
}

export default new CaddyLogsPlugin();
