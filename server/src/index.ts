import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SimulatedController } from './app/controller.js';
import { JunctionService } from './app/junctionService.js';
import { createApp } from './http/app.js';
import { Store } from './persistence/store.js';

const PORT = Number(process.env.PORT ?? 4000);
const DB_PATH = process.env.DB_PATH ?? 'data/interlock.db';

if (DB_PATH !== ':memory:') mkdirSync(dirname(DB_PATH), { recursive: true });

const store = new Store(DB_PATH);
const controller = new SimulatedController();
const service = new JunctionService(store, controller);
service.on('error', (err) => console.error('[engine]', err));

await service.bootstrap();
service.start();

const server = createApp(service, controller).listen(PORT, () => {
  console.log(`interlock api on http://localhost:${PORT}  (db: ${DB_PATH})`);
});

function shutdown() {
  service.stop();
  controller.dispose();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
