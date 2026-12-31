# Recovery and replay guide

How the receiver gets an order through after something goes wrong, and how to watch it happen. All data is synthetic.

## See it run

```sh
npm ci --ignore-scripts
npm run demo
```

The demo drives the real receiver: a duplicate, an altered request, an old captured request, a broken mapping, a destination that goes down, and a process killed mid delivery. It checks every step, then leaves the dashboard up so you can try the buttons.

## What happens when something fails

| Failure | What the receiver does |
| --- | --- |
| The destination answers 408, 425, 429 or 5xx, or times out | Waits longer each time and tries again |
| It answers another 4xx or a redirect, or the order has the wrong shape | Moves the order to the dead letter with the reason |
| The attempts run out | Moves the order to the dead letter |
| The process dies during a send | The lease expires and the order is sent again with the same `Idempotency-Key` |

Delivery is at least once, so your destination has to treat a repeated key as already done.

## Replay a dead letter

Fix the cause first. The stored payload is the original, so a corrected mapping applies to orders that already failed.

```sh
node src/cli.mjs list --status dead
node src/cli.mjs show 4
node src/cli.mjs replay 4
node src/cli.mjs replay --dead
```

The dashboard has the same replay button. While the demo is running, add `--db data/demo.sqlite` to each command.

## Check it yourself

`npm test` kills the real process during a delivery and checks what arrives after the restart. The limits are listed in the [README](../README.md#what-it-does-not-do): power loss and disk corruption are not tested.
