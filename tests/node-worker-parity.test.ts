/**
 * Node worker_thread parity test.
 *
 * Proves that the Node worker bundle (dist/saplingWorker.cjs) actually boots in
 * a Node worker_thread and completes a Comlink round-trip — i.e. that Node
 * "parallel" mode works like the browser, not crashing on the worker's
 * `eval('require')` under package.json "type":"module".
 *
 * It also generates a REAL proof through that bundle, which is the only check that
 * the shipped artifact can load the parameter files in dist/ and reach the wasm
 * prover — both go through code paths a bundler can break without any type error.
 *
 * Requires a prior `npm run build` (the .cjs bundle must exist). When the bundle
 * is absent the suite is skipped rather than failed, so `npm test` without a
 * build stays green; the release flow builds before testing, which exercises it.
 */
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as Comlink from 'comlink';

const require = createRequire(import.meta.url);
const distWorker = path.resolve(__dirname, '../dist/saplingWorker.cjs');
const built = existsSync(distWorker);

describe.skipIf(!built)(
  'Node worker_thread parity — dist/saplingWorker.cjs',
  () => {
    it('boots the .cjs worker in a Node worker_thread and completes a Comlink round-trip', async () => {
      // node-adapter is a CJS/UMD module; require it the way index.ts does.
      const nodeEndpoint = require('comlink/dist/umd/node-adapter');
      const worker = new Worker(distWorker);
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const proxy = Comlink.wrap<any>(nodeEndpoint(worker));
        // Trivial method — no network, no params load. Its success proves the
        // worker module loaded (no "require is not defined in ES module scope"
        // crash) and that Comlink expose/wrap works across the thread boundary.
        const loaded = await proxy.areSaplingParamsLoaded();
        expect(typeof loaded).toBe('boolean');
        expect(loaded).toBe(false);
      } finally {
        await worker.terminate();
      }
    }, 60_000);

    it('generates a shield proof with the parameters shipped in dist/', async () => {
      // The only RPC calls proving a shield makes: the chain id (anti-replay) and the
      // current sapling state (its root).
      const rpc = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url?.endsWith('/chain_id')) {
          res.end(JSON.stringify('NetXdQprcVkpaWU'));
        } else if (req.url?.includes('single_sapling_get_diff')) {
          res.end(
            JSON.stringify({
              root: '00'.repeat(32),
              commitments_and_ciphertexts: [],
              nullifiers: [],
            }),
          );
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
      await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));

      const nodeEndpoint = require('comlink/dist/umd/node-adapter');
      const worker = new Worker(distWorker);
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const proxy = Comlink.wrap<any>(nodeEndpoint(worker));
        await proxy.loadSaplingSecret({
          sk: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
          saplingDetails: {
            contractAddress: 'KT1Q81ZGgciw6tLfbwuPuYiJ8WyxkwzJeESQ',
            memoSize: 8,
          },
          rpcUrl: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
          skType: 'mnemonic',
        });
        const { address } = await proxy.getPaymentAddress();

        const hex: string = await proxy.prepareShieldedTransaction([
          { to: address, amount: '1000000', mutez: true },
        ]);

        // One 499-byte output (memo size 8) and no spends: see shield-cross-validation.
        const bytes = Buffer.from(hex, 'hex');
        expect(bytes.readUInt32BE(0)).toBe(0);
        expect(bytes.readUInt32BE(4)).toBe(499);
        expect(await proxy.areSaplingParamsLoaded()).toBe(true);
      } finally {
        await worker.terminate();
        rpc.close();
      }
    }, 120_000);
  },
);
