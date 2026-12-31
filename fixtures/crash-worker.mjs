// Child process for crash and concurrency tests. It exits without closing
// anything, or races other copies of itself on one database file.
import { Store } from '../src/store.mjs';

const [path, operation, crashAt = 'none'] = process.argv.slice(2);
const store = new Store(path, {
  checkpoint: phase => {
    if (phase === crashAt) process.exit(86); // No close and no rollback, on purpose.
  }
});
const delivery = {
  source: 'shop', eventKey: 'evt_1', fingerprint: 'same', orderRef: 'order_1',
  rawBody: Buffer.from('{"event_id":"evt_1","order":{"id":"order_1","quantity":"2","unit_price":"19.95","currency":"CAD"}}')
};

if (process.send) {
  process.send('ready');
  await new Promise(resolve => process.once('message', resolve));
  process.disconnect();
}
if (operation === 'ingest') {
  console.log(store.ingest(delivery).outcome);
} else if (operation === 'claim') {
  const claimed = [];
  for (let job = store.claim({ leaseMs: 60_000 }); job; job = store.claim({ leaseMs: 60_000 })) claimed.push(job.id);
  console.log(JSON.stringify(claimed));
} else if (operation === 'claim-and-die') {
  store.claim({ leaseMs: 1 });
  process.exit(86);
}
store.close();
