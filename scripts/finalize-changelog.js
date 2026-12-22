#!/usr/bin/env node
// Gets changelog.md ready to ship. The Release workflow runs this on its own
// checkout right before packaging; the result is never committed.
// - Removes the empty `## [Unreleased]` section, which would otherwise show as
//   a bare heading on the Marketplace. The repository keeps it for contributors.
// - Dates the version's heading with the publish day: `release:prepare` writes
//   the day it ran, which can be earlier.
// Usage: node scripts/finalize-changelog.js <version> [YYYY-MM-DD]   (default: today, UTC)
'use strict';
const fs = require('fs');
const path = require('path');

const fail = message => { console.error(message); process.exit(1); };
const version = (process.argv[2] || '').replace(/^v/, '');
const date = process.argv[3] || new Date().toISOString().slice(0, 10);
if (!/^\d+\.\d+\.\d+$/.test(version) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  fail('Usage: node scripts/finalize-changelog.js <x.y.z> [YYYY-MM-DD]');
}

const file = path.join(__dirname, '..', 'changelog.md');
const raw = fs.readFileSync(file, 'utf8');
const eol = raw.includes('\r\n') ? '\r\n' : '\n';
let changelog = raw.replace(/\r\n/g, '\n');

const start = changelog.indexOf('## [Unreleased]');
if (start >= 0) {
  const bodyStart = changelog.indexOf('\n', start) + 1;
  const next = changelog.slice(bodyStart).search(/^## \[/m);
  const end = next < 0 ? changelog.length : bodyStart + next;
  if (changelog.slice(bodyStart, end).replace(/\n---\s*$/, '').trim()) {
    fail('changelog.md still has notes under "## [Unreleased]". They should be part of the release section.');
  }
  changelog = changelog.slice(0, start) + changelog.slice(end);
}

const lines = changelog.split('\n');
const heading = lines.findIndex(line => line.startsWith(`## [${version}]`));
if (heading < 0) { fail(`changelog.md has no "## [${version}]" section`); }
lines[heading] = `## [${version}] - ${date}`;

fs.writeFileSync(file, lines.join('\n').replace(/\n/g, eol));
console.log(`changelog.md: ${lines[heading]}`);
