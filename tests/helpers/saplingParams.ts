import { createRequire } from 'node:module';
import { initSapling } from '@tezos-x/octez.js-sapling';

const require = createRequire(import.meta.url);

/**
 * Point octez.js-sapling at the verified parameter files cached by
 * scripts/sapling-params.cjs (downloaded once, then offline), so tests that generate
 * real proofs never fall back to its third-party default mirror.
 */
export async function useLocalSaplingParams(): Promise<void> {
  const { ensureSaplingParams } = require('../../scripts/sapling-params.cjs');
  const { spend, output } = await ensureSaplingParams();
  await initSapling({
    params: {
      spendParamsPath: spend.path,
      outputParamsPath: output.path,
      spendParamsSha256: spend.sha256,
      outputParamsSha256: output.sha256,
    },
  });
}
