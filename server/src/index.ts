import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SimulatedController } from './app/controller.js';
import { JunctionService } from './app/junctionService.js';
import { startMqttIngest } from './app/mqttIngest.js';
import { createApp } from './http/app.js';
import { Store } from './persistence/store.js';

const PORT = Number(process.env.PORT ?? 4000);
const DB_PATH = process.env.DB_PATH ?? 'data/interlock.db';
const MQTT_URL = process.env.MQTT_URL; // optional, e.g. mqtt://localhost:1883
const WEB_DIST = process.env.WEB_DIST; // optional, serve the built console

if (DB_PATH !== ':memory:') mkdirSync(dirname(DB_PATH), { recursive: true });

const store = new Store(DB_PATH);
const controller = new SimulatedController();
const service = new JunctionService(store, controller);
service.on('error', (err) => console.error('[engine]', err));

await service.bootstrap();
service.start();

const mqttClient = MQTT_URL ? startMqttIngest(MQTT_URL, service) : null;
const webDist = WEB_DIST && existsSync(WEB_DIST) ? WEB_DIST : undefined;

const server = createApp(service, controller, { webDist }).listen(PORT, () => {
  console.log(`interlock api on http://localhost:${PORT}  (db: ${DB_PATH})`);
});

function shutdown() {
  service.stop();
  controller.dispose();
  mqttClient?.end(true);
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
