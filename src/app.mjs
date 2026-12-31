/** Wire the store, the delivery worker and the two HTTP listeners together. */
import { createAdminServer, createHookServer } from './server.mjs';
import { Store } from './store.mjs';
import { createWorker, defaultMapping } from './worker.mjs';

const listen = (server, port, host) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, resolve);
});
const shut = server => new Promise(resolve => {
  server.closeAllConnections();
  server.close(resolve);
});

/**
 * @param {object} options
 * @param {ReturnType<typeof import('./config.mjs').loadConfig>} options.config
 * @param {(store: Store) => (source: string) => { version: string, map: Function }} [options.mapping]
 * @param {(deps: { store: Store, hooksUrl: string }) => object} [options.demo] extra dashboard controls, demo only
 */
export async function startReceiver({ config, mapping = () => defaultMapping, demo }) {
  if (!config.destination.url) throw new Error('DESTINATION_URL is required');
  if (!Object.values(config.secrets).some(list => list.length)) throw new Error('Set at least one WEBHOOK_SECRET_* variable');

  const store = new Store(config.dbPath);
  const resolveMapping = mapping(store);
  const worker = createWorker({ store, config, resolveMapping });
  const context = { config, store, worker, resolveMapping, demo: null };
  const hooks = createHookServer(context);
  const admin = createAdminServer(context);
  try {
    await listen(hooks, config.port, config.host);
    // The dashboard never binds anywhere but loopback, whatever HOST says.
    await listen(admin, config.adminPort, '127.0.0.1');
  } catch (error) {
    await shut(hooks);
    store.close();
    throw error;
  }

  const local = ['0.0.0.0', '::'].includes(config.host) ? '127.0.0.1' : config.host;
  const hooksUrl = `http://${local.includes(':') ? `[${local}]` : local}:${hooks.address().port}`;
  context.demo = demo?.({ store, hooksUrl }) ?? null;
  worker.start();

  return {
    url: `http://127.0.0.1:${admin.address().port}`,
    hooksUrl,
    port: admin.address().port,
    hooksPort: hooks.address().port,
    adminAddress: admin.address().address,
    store,
    async close() {
      const stopped = worker.stop();
      await Promise.all([shut(hooks), shut(admin)]);
      await stopped;
      store.close();
    }
  };
}
