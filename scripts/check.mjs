// Syntax check every JavaScript file, including the dashboard's.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

let failed = 0;
for (const folder of ['src', 'web', 'demo', 'fixtures', 'test', 'scripts']) {
  for (const name of readdirSync(folder).filter(file => /\.m?js$/.test(file))) {
    failed += spawnSync(process.execPath, ['--check', `${folder}/${name}`], { stdio: 'inherit' }).status ? 1 : 0;
  }
}
process.exit(failed ? 1 : 0);
