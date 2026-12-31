/**
 * The receiver the demo runs, in its own process so it can be killed: the real
 * one from src/, plus the seeded mapping bug and the dashboard's demo buttons.
 */
import { brokenMap } from '../fixtures/payload.mjs';
import { startReceiver } from '../src/app.mjs';
import { loadConfig } from '../src/config.mjs';
import { mapOrder } from '../src/map-order.mjs';
import { createSimulator } from './simulator.mjs';

const config = loadConfig();

const receiver = await startReceiver({
  config,
  // 'v1' is the bug this project started as; 'v2' is the repair.
  mapping: store => source => (source === 'shop' && store.setting('shop_mapping') === 'v1'
    ? { version: 'v1', map: brokenMap }
    : { version: 'v2', map: mapOrder }),
  demo: ({ store, hooksUrl }) => {
    const simulator = createSimulator({
      url: hooksUrl,
      secrets: Object.fromEntries(Object.entries(config.secrets).map(([id, list]) => [id, list[0]])),
      nextNumber() {
        const number = Number(store.setting('next_order') ?? 2001);
        store.setSetting('next_order', String(number + 1));
        return number;
      }
    });
    const sources = ['stripe', 'github', 'shop'];
    let turn = 0;

    return {
      state: async () => ({
        destination: store.setting('destination') ?? 'up',
        mapping: store.setting('shop_mapping') ?? 'v2'
      }),
      async send(kind) {
        const result = kind === 'good' ? await simulator.good(sources[turn++ % sources.length])
          : kind === 'wrong-shape' ? await simulator.wrongShape()
            : await simulator[kind]();
        return { status: result.status, body: result.body };
      },
      async destination(value) {
        await fetch(new URL('/__demo/mode', config.destination.url), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: value === 'up' ? 'ok' : 'unavailable' }),
          signal: AbortSignal.timeout(2000)
        });
        store.setSetting('destination', value);
      },
      async mapping(value) {
        store.setSetting('shop_mapping', value);
        store.note('shop', value === 'v2' ? 'Repaired mapping deployed' : 'Broken mapping is active');
      }
    };
  }
});

// Leave with the demo that started us.
const stop = () => receiver.close().finally(() => process.exit(0));
process.once('disconnect', stop);
process.once('SIGTERM', stop);
process.once('SIGINT', () => {});
process.send?.({ ready: { dashboard: receiver.url, hooks: receiver.hooksUrl } });
