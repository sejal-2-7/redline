#!/usr/bin/env node
// Creates made-up sample repositories under data/repos and a few reviews in
// data/changes, so there is something to look at right away. All names,
// people and code here are invented for the demo.
//
//   npm run seed                 create the samples (refuses if they exist)
//   npm run seed -- --force      replace existing samples
//   npm run seed -- --data DIR   use another data directory
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { RepoRegistry } from '../src/server/repos.js';
import { ReviewStore } from '../src/review/store.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataArg = process.argv.indexOf('--data');
const DATA = dataArg >= 0 && process.argv[dataArg + 1] ? resolve(/** @type {string} */ (process.argv[dataArg + 1])) : join(ROOT, 'data');
const REPOS = join(DATA, 'repos');
const force = process.argv.includes('--force');

if (existsSync(REPOS) || existsSync(join(DATA, 'changes'))) {
  if (!force) {
    console.error('Sample data already exists in data/. Run `npm run seed -- --force` to replace it.');
    process.exit(1);
  }
  rmSync(REPOS, { recursive: true, force: true });
  rmSync(join(DATA, 'changes'), { recursive: true, force: true });
}
mkdirSync(REPOS, { recursive: true });

const PEOPLE = {
  mira: { name: 'Mira Okafor', email: 'mira@example.com' },
  dev: { name: 'Dev Raman', email: 'dev@example.com' },
  lena: { name: 'Lena Vogt', email: 'lena@example.com' },
};

let clock = Date.UTC(2026, 10, 2, 9, 0, 0);

/**
 * @param {string} dir
 * @param {string[]} args
 * @param {{ name: string, email: string }} [who]
 */
function git(dir, args, who = PEOPLE.mira) {
  return execFileSync('git', args, {
    cwd: dir,
    env: {
      PATH: process.env['PATH'],
      HOME: tmpdir(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
      GIT_AUTHOR_DATE: new Date(clock).toISOString(),
      GIT_COMMITTER_DATE: new Date(clock).toISOString(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString().trim();
}

/**
 * @param {string} dir
 * @param {Record<string, string | Buffer | null>} files
 */
function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    if (content === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/**
 * @param {string} dir
 * @param {string} message
 * @param {{ name: string, email: string }} who
 * @param {Record<string, string | Buffer | null>} files
 */
function commit(dir, message, who, files) {
  write(dir, files);
  clock += 3 * 60 * 60 * 1000;
  git(dir, ['add', '-A'], who);
  git(dir, ['commit', '-q', '-m', message], who);
}

// ---------------------------------------------------------------- pantry
const pantry = join(REPOS, 'pantry');
mkdirSync(pantry);
git(pantry, ['init', '-q', '-b', 'main']);

const unitsV1 = `// Converts between the kitchen units Pantry understands.

const GRAMS_PER = {
  g: 1,
  kg: 1000,
  oz: 28.349523125,
  lb: 453.59237,
};

export function toGrams(amount, unit) {
  const factor = GRAMS_PER[unit];
  if (factor === undefined) {
    throw new Error(\`unknown unit: \${unit}\`);
  }
  return amount * factor;
}

export function fromGrams(grams, unit) {
  const factor = GRAMS_PER[unit];
  if (factor === undefined) {
    throw new Error(\`unknown unit: \${unit}\`);
  }
  return Math.round(grams / factor);
}

export function format(amount, unit) {
  return \`\${amount} \${unit}\`;
}
`;

const inventoryV1 = `// The pantry inventory: what is on the shelf and how much of it.
import { toGrams, fromGrams, format } from './units.js';

export class Inventory {
  constructor() {
    this.items = new Map();
  }

  add(name, amount, unit) {
    const grams = toGrams(amount, unit);
    const current = this.items.get(name) ?? { grams: 0, unit };
    current.grams += grams;
    this.items.set(name, current);
  }

  use(name, amount, unit) {
    const item = this.items.get(name);
    if (!item) {
      throw new Error(\`\${name} is not in the pantry\`);
    }
    item.grams = Math.max(0, item.grams - toGrams(amount, unit));
    if (item.grams === 0) {
      this.items.delete(name);
    }
  }

  report() {
    const lines = [];
    for (const [name, item] of [...this.items].sort()) {
      lines.push(\`\${name}: \${format(fromGrams(item.grams, item.unit), item.unit)}\`);
    }
    return lines.join('\\n');
  }
}
`;

const cliV1 = `#!/usr/bin/env node
// pantry add <name> <amount> <unit> | pantry use ... | pantry report
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { Inventory } from './inventory.js';

const FILE = 'pantry.json';

function load() {
  const inv = new Inventory();
  if (existsSync(FILE)) {
    for (const [name, item] of Object.entries(JSON.parse(readFileSync(FILE, 'utf8')))) {
      inv.items.set(name, item);
    }
  }
  return inv;
}

function save(inv) {
  writeFileSync(FILE, JSON.stringify(Object.fromEntries(inv.items), null, 2));
}

const [command, name, amount, unit] = process.argv.slice(2);
const inv = load();
if (command === 'add') {
  inv.add(name, Number(amount), unit);
  save(inv);
} else if (command === 'use') {
  inv.use(name, Number(amount), unit);
  save(inv);
} else {
  console.log(inv.report());
}
`;

const readmeV1 = `# Pantry

A tiny command-line kitchen inventory.

    pantry add flour 2 kg
    pantry use flour 250 g
    pantry report

Amounts are stored in grams and shown in the unit you added them with.
`;

const testV1 = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toGrams, fromGrams } from '../src/units.js';
import { Inventory } from '../src/inventory.js';

test('converts kilograms', () => {
  assert.equal(toGrams(2, 'kg'), 2000);
  assert.equal(fromGrams(2000, 'kg'), 2);
});

test('tracks usage', () => {
  const inv = new Inventory();
  inv.add('rice', 1, 'kg');
  inv.use('rice', 400, 'g');
  assert.equal(inv.report(), 'rice: 1 kg');
});
`;

commit(pantry, 'Start Pantry: units, inventory and a small CLI', PEOPLE.mira, {
  'src/units.js': unitsV1,
  'src/inventory.js': inventoryV1,
  'src/cli.js': cliV1,
  'README.md': readmeV1,
  'test/pantry.test.js': testV1,
  'package.json': '{\n  "name": "pantry",\n  "version": "0.1.0",\n  "type": "module",\n  "bin": { "pantry": "./src/cli.js" },\n  "scripts": { "test": "node --test" }\n}\n',
});
chmodSync(join(pantry, 'src/cli.js'), 0o755);
commit(pantry, 'Make the CLI executable', PEOPLE.mira, {});

// fix/ounce-rounding
git(pantry, ['checkout', '-q', '-b', 'fix/ounce-rounding']);
commit(pantry, 'Keep one decimal place when converting to ounces and pounds', PEOPLE.dev, {
  'src/units.js': unitsV1.replace(
    '  return Math.round(grams / factor);',
    '  const value = grams / factor;\n  // Whole grams are fine, but 7 oz and 7.4 oz are different amounts.\n  return unit === \'g\' ? Math.round(value) : Math.round(value * 10) / 10;',
  ),
  'test/pantry.test.js': testV1 + `
test('keeps a decimal for ounces', () => {
  assert.equal(fromGrams(210, 'oz'), 7.4);
});
`,
});

// feature/expiry-alerts
git(pantry, ['checkout', '-q', 'main']);
git(pantry, ['checkout', '-q', '-b', 'feature/expiry-alerts']);
const expiryV1 = `// Expiry dates: which items need using up soon.

const DAY = 24 * 60 * 60 * 1000;

export function daysLeft(expires, today = new Date()) {
  return Math.floor((new Date(expires) - today) / DAY);
}

export function expiringSoon(items, withinDays = 3, today = new Date()) {
  const soon = [];
  for (const [name, item] of items) {
    if (!item.expires) continue;
    const left = daysLeft(item.expires, today);
    if (left <= withinDays) soon.push({ name, left });
  }
  return soon.sort((a, b) => a.left - b.left);
}
`;
const inventoryExpiry = inventoryV1
  .replace("import { toGrams, fromGrams, format } from './units.js';", "import { toGrams, fromGrams, format } from './units.js';\nimport { expiringSoon } from './expiry.js';")
  .replace(
    '  add(name, amount, unit) {\n    const grams = toGrams(amount, unit);\n    const current = this.items.get(name) ?? { grams: 0, unit };\n    current.grams += grams;',
    '  add(name, amount, unit, expires) {\n    const grams = toGrams(amount, unit);\n    const current = this.items.get(name) ?? { grams: 0, unit };\n    current.grams += grams;\n    if (expires) {\n      current.expires = expires;\n    }',
  )
  .replace(
    "    return lines.join('\\n');\n  }\n}",
    "    return lines.join('\\n');\n  }\n\n  alerts(today = new Date()) {\n    return expiringSoon(this.items, 3, today).map(({ name, left }) =>\n      left < 0 ? `${name} expired ${-left} days ago` : `${name} expires in ${left} days`,\n    );\n  }\n}",
  );
commit(pantry, 'Track expiry dates and warn about items that expire soon', PEOPLE.lena, {
  'src/expiry.js': expiryV1,
  'src/inventory.js': inventoryExpiry,
  'src/cli.js': cliV1
    .replace("const [command, name, amount, unit] = process.argv.slice(2);", "const [command, name, amount, unit, expires] = process.argv.slice(2);")
    .replace("  inv.add(name, Number(amount), unit);", "  inv.add(name, Number(amount), unit, expires);")
    .replace("} else {\n  console.log(inv.report());\n}", "} else if (command === 'alerts') {\n  console.log(inv.alerts().join('\\n') || 'Nothing expires in the next 3 days.');\n} else {\n  console.log(inv.report());\n}"),
  'README.md': readmeV1.replace('    pantry report\n', '    pantry add milk 1 kg 2026-11-20\n    pantry report\n    pantry alerts\n') + '\nAdd an expiry date (YYYY-MM-DD) as the last argument to get alerts.\n',
});
commit(pantry, 'Test the expiry alerts', PEOPLE.lena, {
  'test/expiry.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysLeft, expiringSoon } from '../src/expiry.js';

const today = new Date('2026-11-10T12:00:00Z');

test('counts whole days left', () => {
  assert.equal(daysLeft('2026-11-12', today), 1);
});

test('lists items expiring within three days, soonest first', () => {
  const items = new Map([
    ['milk', { expires: '2026-11-11' }],
    ['rice', { expires: '2027-01-01' }],
    ['eggs', { expires: '2026-11-09' }],
  ]);
  assert.deepEqual(expiringSoon(items, 3, today).map((i) => i.name), ['eggs', 'milk']);
});
`,
});

// main moves on after the branches were cut.
git(pantry, ['checkout', '-q', 'main']);
commit(pantry, 'Explain where the data file lives', PEOPLE.mira, {
  'README.md': readmeV1 + '\nThe inventory is saved to `pantry.json` in the current directory.\n',
});

// ---------------------------------------------------------------- tidewatch
const tide = join(REPOS, 'tidewatch');
mkdirSync(tide);
git(tide, ['init', '-q', '-b', 'main']);
const parseV1 = `"""Reads tide predictions from a simple CSV export."""

import csv
from dataclasses import dataclass
from datetime import datetime


@dataclass
class Tide:
    when: datetime
    height_m: float
    kind: str  # "high" or "low"


def parse(path):
    tides = []
    with open(path, newline="") as handle:
        for row in csv.DictReader(handle):
            tides.append(
                Tide(
                    when=datetime.fromisoformat(row["time"]),
                    height_m=float(row["height"]),
                    kind=row["type"].strip().lower(),
                )
            )
    return tides
`;
const reportV1 = `"""Prints a day-by-day tide report."""

from itertools import groupby


def report(tides):
    lines = []
    for day, group in groupby(tides, key=lambda t: t.when.date()):
        lines.append(day.strftime("%A %d %B"))
        for tide in group:
            lines.append("  %s %s %.1f m" % (tide.when.strftime("%H:%M"), tide.kind, tide.height_m))
    return "\\n".join(lines)
`;
const sample = `time,height,type
2026-11-02T03:14:00,4.2,High
2026-11-02T09:31:00,0.8,Low
2026-11-02T15:40:00,4.0,High
2026-11-02T21:52:00,1.0,Low
2026-11-03T04:01:00,4.3,High
`;
commit(tide, 'Parse tide CSV exports and print a daily report', PEOPLE.dev, {
  'tidewatch/__init__.py': '',
  'tidewatch/parse.py': parseV1,
  'tidewatch/report.py': reportV1,
  'samples/harbour.csv': sample,
  'run.sh': '#!/bin/sh\npython3 -c "from tidewatch.parse import parse; from tidewatch.report import report; print(report(parse(\'samples/harbour.csv\')))"\n',
  'README.md': '# Tidewatch\n\nTurns tide prediction exports into a readable daily report.\n',
});
git(tide, ['checkout', '-q', '-b', 'refactor/report-columns']);
const logo = Buffer.alloc(64);
for (let i = 0; i < logo.length; i++) logo[i] = (i * 37) % 256;
commit(tide, 'Line the report up in columns and add a logo', PEOPLE.lena, {
  'tidewatch/report.py': `"""Prints a day-by-day tide report in aligned columns."""

from itertools import groupby

COLUMNS = ("Time", "Tide", "Height")


def _row(time, kind, height):
    return f"  {time:<6} {kind:<5} {height:>6}"


def report(tides):
    lines = []
    for day, group in groupby(tides, key=lambda t: t.when.date()):
        lines.append(day.strftime("%A %d %B"))
        lines.append(_row(*COLUMNS))
        for tide in group:
            lines.append(_row(tide.when.strftime("%H:%M"), tide.kind, f"{tide.height_m:.1f} m"))
    return "\\n".join(lines)
`,
  'docs/logo.bin': logo,
});
chmodSync(join(tide, 'run.sh'), 0o755);
commit(tide, 'Make run.sh executable', PEOPLE.lena, {});
git(tide, ['checkout', '-q', 'main']);
git(tide, ['checkout', '-q', '-b', 'experiment/csv-export']);
commit(tide, 'Export the report as CSV', PEOPLE.dev, {
  'tidewatch/export.py': '"""Writes tides back out as CSV."""\n\nimport csv\n\n\ndef export(tides, path):\n    with open(path, "w", newline="") as handle:\n        writer = csv.writer(handle)\n        writer.writerow(["time", "height", "type"])\n        for t in tides:\n            writer.writerow([t.when.isoformat(), t.height_m, t.kind])\n',
});
git(tide, ['checkout', '-q', 'main']);

// ---------------------------------------------------------------- reviews
const registry = new RepoRegistry([REPOS]);
let reviewClock = Date.UTC(2026, 11, 10, 10, 0, 0);
const store = new ReviewStore(DATA, { now: () => new Date((reviewClock += 7 * 60 * 1000)) });

/**
 * @param {string} repo
 * @param {string} base
 * @param {string} head
 */
function snapshot(repo, base, head) {
  const s = registry.snapshot(repo, base, head);
  return { headOid: s.headOid, baseOid: s.baseOid, mergeBase: s.mergeBase };
}

const expiry = store.create({
  repo: 'pantry',
  title: 'Track expiry dates and warn about items that expire soon',
  description: 'Adds an optional expiry date to `pantry add` and a new `pantry alerts` command.\n\nQuestions for reviewers: is three days the right window, and should expired items be listed?',
  baseRef: 'main',
  headRef: 'feature/expiry-alerts',
  author: PEOPLE.lena.name,
  patchSet: snapshot('pantry', 'main', 'feature/expiry-alerts'),
});
const t1 = store.addComment(expiry.id, { patchSet: 1, path: 'src/expiry.js', side: 'new', line: 6, body: 'Subtracting two Dates works, but it reads oddly. `Date.parse(expires) - today.getTime()` says what is going on.', author: PEOPLE.mira.name });
store.addComment(expiry.id, { parentId: t1.id, body: 'Agreed, will change it.', author: PEOPLE.lena.name });
const t2 = store.addComment(expiry.id, { patchSet: 1, path: 'src/expiry.js', side: 'new', line: 6, body: 'Also: Math.floor makes "expires later today" count as 0 days, which then shows as "expires in 0 days". Is that what we want?', author: PEOPLE.dev.name });
store.addComment(expiry.id, { patchSet: 1, path: 'src/inventory.js', side: 'new', line: 15, body: 'If the same item is added twice with different dates, the later call wins. Keeping the earliest date seems safer.', author: PEOPLE.mira.name });
store.addComment(expiry.id, { patchSet: 1, path: 'README.md', side: 'new', line: 7, body: 'Nice, the example makes the date format obvious.', author: PEOPLE.dev.name });
store.updateComment(expiry.id, t1.id, { resolved: true, author: PEOPLE.lena.name });
void t2;
store.addReview(expiry.id, { patchSet: 1, verdict: 'request_changes', body: 'Please keep the earliest expiry date when an item is added again.', author: PEOPLE.mira.name });

// Lena pushes a fix, and the change gets a second patch set.
git(pantry, ['checkout', '-q', 'feature/expiry-alerts']);
commit(pantry, 'Keep the earliest expiry date and use Date.parse', PEOPLE.lena, {
  'src/expiry.js': expiryV1.replace('  return Math.floor((new Date(expires) - today) / DAY);', '  return Math.floor((Date.parse(expires) - today.getTime()) / DAY);'),
  'src/inventory.js': inventoryExpiry.replace('    if (expires) {\n      current.expires = expires;\n    }', '    if (expires && (!current.expires || expires < current.expires)) {\n      current.expires = expires;\n    }'),
});
git(pantry, ['checkout', '-q', 'main']);
store.addPatchSet(expiry.id, snapshot('pantry', 'main', 'feature/expiry-alerts'));
store.addComment(expiry.id, { patchSet: 2, path: 'src/inventory.js', side: 'new', line: 14, body: 'Comparing ISO date strings with < works because they sort like dates. Worth a short comment?', author: PEOPLE.dev.name });

const rounding = store.create({
  repo: 'pantry',
  title: 'Keep one decimal place for ounces and pounds',
  description: '`fromGrams(210, "oz")` returned 7, which hides almost half an ounce.',
  baseRef: 'main',
  headRef: 'fix/ounce-rounding',
  author: PEOPLE.dev.name,
  patchSet: snapshot('pantry', 'main', 'fix/ounce-rounding'),
});
store.addReview(rounding.id, { patchSet: 1, verdict: 'approve', body: 'Small and well tested. Thanks!', author: PEOPLE.mira.name });

store.create({
  repo: 'tidewatch',
  title: 'Line the report up in columns',
  description: 'The report is easier to scan with aligned columns. Also adds a placeholder logo.',
  baseRef: 'main',
  headRef: 'refactor/report-columns',
  author: PEOPLE.lena.name,
  patchSet: snapshot('tidewatch', 'main', 'refactor/report-columns'),
});

const csvChange = store.create({
  repo: 'tidewatch',
  title: 'Export the report as CSV',
  description: 'An experiment; probably not needed.',
  baseRef: 'main',
  headRef: 'experiment/csv-export',
  author: PEOPLE.dev.name,
  patchSet: snapshot('tidewatch', 'main', 'experiment/csv-export'),
});
store.setStatus(csvChange.id, 'abandoned');

console.log(`Created sample repositories in ${REPOS}: ${registry.names().join(', ')}`);
console.log(`Created ${store.list().length} sample reviews. Start the server with: npm start`);
