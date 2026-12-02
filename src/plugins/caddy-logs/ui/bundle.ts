import { join } from 'node:path';

const uiDirectory = import.meta.dir;
export const clientBundlePath = join(uiDirectory, 'dist', 'bundle.js');
const clientEntry = join(uiDirectory, 'client.tsx');

// Rebuilds the client bundle whenever any of its sources are newer than the
// current bundle file. Returns whether a build was performed.
export const buildClientBundle = async (): Promise<boolean> => {
  const bundleFile = Bun.file(clientBundlePath);
  const bundleTime = bundleFile.size > 0 ? bundleFile.lastModified : 0;
  let newestSource = 0;
  for (const name of ['client.tsx', 'dashboard.tsx']) {
    newestSource = Math.max(newestSource, Bun.file(join(uiDirectory, name)).lastModified);
  }
  if (bundleTime >= newestSource) return false;

  const result = await Bun.build({
    entrypoints: [clientEntry],
    target: 'browser',
    minify: true,
  });
  if (!result.success) {
    console.error('Failed to build caddy-logs client bundle', result.logs);
    return false;
  }
  await Bun.write(clientBundlePath, result.outputs[0]);
  return true;
};
