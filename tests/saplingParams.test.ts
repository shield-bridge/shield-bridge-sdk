/**
 * Unit tests for how the SDK hands the Sapling proving parameters to octez.js-sapling:
 * always OUR copies (never its third-party default mirror), always with pinned digests,
 * and verifiable even where WebCrypto is unavailable (plain-http origins).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { saplingParamsSha256 } from '../src/constants';
import { toSaplingParamsSource, ensureSha256Digest } from '../src/saplingCore';

const require = createRequire(import.meta.url);

describe('saplingParamsSha256', () => {
  it('matches the digests octez.js-sapling pins for the same files', () => {
    const manifest = require('@tezos-x/octez.js-sapling/dist/lib/sapling-params-manifest.json');
    expect(saplingParamsSha256.spend).toBe(manifest.spendParams.sha256);
    expect(saplingParamsSha256.output).toBe(manifest.outputParams.sha256);
  });
});

describe('toSaplingParamsSource', () => {
  const digests = {
    spendParamsSha256: saplingParamsSha256.spend,
    outputParamsSha256: saplingParamsSha256.output,
  };

  it('browser: fetches whatever URLs it is given, with the pinned digests', () => {
    const urls = {
      spend: 'https://app.example/assets/sapling-spend.params',
      output: 'https://app.example/assets/sapling-output.params',
    };
    expect(toSaplingParamsSource(urls, false)).toEqual({
      spendParamsUrl: urls.spend,
      outputParamsUrl: urls.output,
      ...digests,
    });
    // A relative URL is still a URL in a worker (resolved against its location).
    expect(
      toSaplingParamsSource(
        {
          spend: '/p/sapling-spend.params',
          output: '/p/sapling-output.params',
        },
        false,
      ),
    ).toMatchObject({ spendParamsUrl: '/p/sapling-spend.params' });
  });

  it('Node: reads filesystem paths and file:// URLs from disk', () => {
    expect(
      toSaplingParamsSource(
        {
          spend: '/opt/sdk/sapling-spend.params',
          output: '/opt/sdk/sapling-output.params',
        },
        true,
      ),
    ).toEqual({
      spendParamsPath: '/opt/sdk/sapling-spend.params',
      outputParamsPath: '/opt/sdk/sapling-output.params',
      ...digests,
    });
    expect(
      toSaplingParamsSource(
        {
          spend: 'file:///opt/my%20sdk/sapling-spend.params',
          output: 'file:///C:/sdk/sapling-output.params',
        },
        true,
      ),
    ).toMatchObject({
      spendParamsPath: '/opt/my sdk/sapling-spend.params',
      outputParamsPath: 'C:/sdk/sapling-output.params',
    });
  });

  it('Node: still fetches http(s) URLs (e.g. Lambda loading from a CDN)', () => {
    const urls = {
      spend: 'https://cdn.example/sapling-spend.params',
      output: 'https://cdn.example/sapling-output.params',
    };
    expect(toSaplingParamsSource(urls, true)).toEqual({
      spendParamsUrl: urls.spend,
      outputParamsUrl: urls.output,
      ...digests,
    });
  });
});

describe('ensureSha256Digest', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves a working WebCrypto alone', () => {
    const before = globalThis.crypto.subtle;
    ensureSha256Digest();
    expect(globalThis.crypto.subtle).toBe(before);
  });

  it('provides a correct SHA-256 digest where crypto.subtle is missing', async () => {
    // A plain-http origin exposes crypto.getRandomValues but not crypto.subtle.
    vi.stubGlobal('crypto', { getRandomValues: () => undefined });
    ensureSha256Digest();

    const data = new Uint8Array(100_000).map((_, i) => i % 251);
    const expected = createHash('sha256').update(data).digest('hex');
    const { subtle } = globalThis.crypto;

    // octez.js-sapling calls it with a Uint8Array; an ArrayBuffer must work too.
    for (const input of [data, data.buffer, data.subarray(0)]) {
      const digest = await subtle.digest('SHA-256', input);
      expect(Buffer.from(digest).toString('hex')).toBe(expected);
    }
    await expect(subtle.digest('SHA-1', data)).rejects.toThrow('Unsupported');
  });
});
