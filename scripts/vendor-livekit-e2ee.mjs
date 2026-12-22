// Copies LiveKit's E2EE worker next to the vendored LiveKit bundle, so end-to-end
// calls (web/src/lib/calls/e2ee.ts) always load the worker from the same
// livekit-client version as the bundle. Run by `npm run vendor:livekit`.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = path.join(root, 'node_modules/livekit-client');
const { version } = JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8'));
const src = readFileSync(path.join(pkg, 'dist/livekit-client.e2ee.worker.js'), 'utf8');
const body = src.split('\n').filter((line) => !line.startsWith('//# sourceMappingURL=')).join('\n');
const header = `/* livekit-client ${version} E2EE worker, vendored unchanged from node_modules/livekit-client/dist (Apache-2.0). Loaded by web/src/lib/calls/e2ee.ts for end-to-end calls. */\n`;
const out = path.join(root, 'aird/static/js/vendor/livekit-client.e2ee.worker.js');
writeFileSync(out, header + body);
console.log(`vendored livekit-client ${version} E2EE worker → ${path.relative(root, out)}`);
