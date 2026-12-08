import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../../apps/server/server.mjs';

// Real directory tests run in an isolated workspace, never in the user's home.
const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-browser-'));
const rootDirectory = path.join(temporary, 'projects');
await mkdir(rootDirectory);
let app;
try {
  app = await startServer({
    host: '127.0.0.1',
    port: Number(process.env.MAIGENT_TEST_PORT ?? 4181),
    rootDirectory,
    dataDirectory: path.join(temporary, 'data'),
    autoStartEmbedded: false,
  });
} catch (error) {
  await rm(temporary, { recursive: true, force: true });
  throw error;
}
console.log(`Browser test service: ${JSON.stringify(app.address())}`);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.shutdown();
  await rm(temporary, { recursive: true, force: true });
}
process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
