// SPDX-License-Identifier: MIT
// Sandbox entrypoint for predicted-crypto-race-01 (program/v1, Node 22, stdlib only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json
// byte-identically. Live trading runs outside the sandbox via node/bot.mjs;
// this sandbox runs with no network and env_secrets: false.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
