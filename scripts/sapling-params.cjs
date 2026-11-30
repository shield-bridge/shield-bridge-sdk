#!/usr/bin/env node

/**
 * Fetch the Sapling proving parameters once, verify them, and optionally copy them
 * into a directory:
 *
 *   node scripts/sapling-params.cjs dist
 *     -> dist/sapling-spend.params + dist/sapling-output.params
 *
 * @tezos-x/octez.js-sapling no longer ships the parameters inside the npm package (it
 * downloads them at runtime from a third-party mirror by default). The SDK keeps
 * shipping them in dist/ instead, so the worker loads them from the consumer's own
 * origin and no third party sees a request at proof time.
 *
 * URLs and SHA-256 digests come from the manifest octez.js-sapling pins; every file is
 * checked against its digest before use. Downloads are cached under
 * node_modules/.cache/sapling-params, so rebuilds and test runs are offline.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const manifest = require('@tezos-x/octez.js-sapling/dist/lib/sapling-params-manifest.json');

const cacheDir = path.resolve(
  __dirname,
  '..',
  'node_modules',
  '.cache',
  'sapling-params',
);

// Canonical Zcash download first, the octez.js mirror as a fallback.
const FILES = [
  {
    name: 'sapling-spend.params',
    sha256: manifest.spendParams.sha256,
    urls: [manifest.spendParams.zcashUrl, manifest.spendParams.octezUrl],
  },
  {
    name: 'sapling-output.params',
    sha256: manifest.outputParams.sha256,
    urls: [manifest.outputParams.zcashUrl, manifest.outputParams.octezUrl],
  },
];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const mb = (n) => (n / 1024 / 1024).toFixed(1);

async function download({ name, sha256: expected, urls }) {
  const failures = [];
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const actual = sha256(buf);
      if (actual !== expected) {
        throw new Error(
          `SHA-256 mismatch (expected ${expected}, got ${actual})`,
        );
      }
      return buf;
    } catch (err) {
      failures.push(`${url}: ${err.message}`);
    }
  }
  throw new Error(`Could not fetch ${name}:\n  ${failures.join('\n  ')}`);
}

/**
 * Make sure both verified parameter files are in the cache and return where they are.
 * @returns {Promise<{ spend: { path: string, sha256: string }, output: { path: string, sha256: string } }>}
 */
async function ensureSaplingParams() {
  fs.mkdirSync(cacheDir, { recursive: true });
  const [spend, output] = await Promise.all(
    FILES.map(async (file) => {
      const cached = path.join(cacheDir, file.name);
      if (
        !fs.existsSync(cached) ||
        sha256(fs.readFileSync(cached)) !== file.sha256
      ) {
        const buf = await download(file);
        // Write-then-rename so a parallel reader never sees a partial file.
        const tmp = `${cached}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, cached);
        console.log(`Downloaded ${file.name} (${mb(buf.length)} MB)`);
      }
      return { path: cached, sha256: file.sha256 };
    }),
  );
  return { spend, output };
}

module.exports = { ensureSaplingParams };

if (require.main === module) {
  const outDir = process.argv[2] && path.resolve(process.argv[2]);
  ensureSaplingParams()
    .then((params) => {
      if (!outDir) return;
      fs.mkdirSync(outDir, { recursive: true });
      for (const { path: file } of [params.spend, params.output]) {
        fs.copyFileSync(file, path.join(outDir, path.basename(file)));
        console.log(
          `Wrote ${path.basename(file)} (${mb(fs.statSync(file).size)} MB)`,
        );
      }
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
