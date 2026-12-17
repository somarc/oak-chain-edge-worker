#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const files = [
  path.join(repoRoot, 'src/ops-api-worker.mjs'),
];

const checks = [
  {
    name: 'raw Aeron fetch',
    regex: /upstreamGet(?:FromBase|Unwrapped|Snapshot|Source)?\(\s*['"`]\/v1\/aeron\//g,
  },
  {
    name: 'raw health fetch',
    regex: /upstreamGet(?:FromBase|Unwrapped|Snapshot|Source)?\(\s*['"`]\/health(?:[/?'"`]|$)/g,
  },
  {
    // Removed by validator API step B: /v1/proposals/{id}/status and /v1/events/stream?format=ops replace them.
    name: 'removed validator route',
    regex: /(?<!\/ops)\/v1\/explorer\/proposals\/|\/v1\/ops\/events\/stream/g,
  },
  {
    name: 'raw explorer/api fetch',
    regex: /upstreamGet(?:FromBase|Unwrapped|Snapshot|Source)?\(\s*['"`]\/api\//g,
  },
];

const violations = [];

for (const file of files) {
  const source = fs.readFileSync(file, 'utf8');
  const lines = source.split('\n');

  checks.forEach(({ name, regex }) => {
    let match;
    while ((match = regex.exec(source)) !== null) {
      const line = source.slice(0, match.index).split('\n').length;
      violations.push(`${path.basename(file)}:${line} ${name}`);
    }
    regex.lastIndex = 0;
  });
}

if (violations.length > 0) {
  console.error('Governed source check failed:');
  violations.forEach((violation) => console.error(` - ${violation}`));
  process.exit(1);
}

console.log('Governed source check passed.');
