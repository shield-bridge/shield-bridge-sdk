/**
 * Core sapling worker functions — no Comlink, no threading.
 *
 * This module contains all the sapling operations (key management, proof
 * generation, balance/transaction queries) without any Comlink or Web Worker
 * dependency.  It is the single source of truth that both:
 *
 * - `worker.ts` wraps with Comlink.expose() for browser Web Workers / Node.js
 *   worker_threads, and
 * - `index.ts` can import directly for thread-free ("direct execution") mode
 *   (e.g. AWS Lambda, CLI tools).
 *
 * The module maintains singleton state (spending key, toolkit, etc.) which is
 * safe because each execution context (Web Worker, worker_thread, or the main
 * thread in direct mode) loads its own copy.
 */

import { RpcReadAdapter } from '@tezos-x/octez.js';
import {
  SaplingToolkit,
  InMemorySpendingKey,
  InMemoryViewingKey,
  SaplingTransactionViewer,
  initSapling,
  preloadSaplingParams as loadVerifiedSaplingParams,
} from '@tezos-x/octez.js-sapling';
import { RpcClient } from '@tezos-x/octez.js-rpc';
import { PrefixV2, b58Encode, bytesToString } from '@tezos-x/octez.js-utils';
import * as sapling from '@tezos-x/sapling-wasm';
import { sha256 } from '@noble/hashes/sha2.js';
import * as bip39 from 'bip39';
import BigNumber from 'bignumber.js';

import type { SaplingParamsSource } from '@tezos-x/octez.js-sapling';
import type {
  SaplingContractDetails,
  ParametersSaplingTransaction as TaquitoSaplingTxParams,
  ParametersUnshieldedTransaction as TaquitoUnshieldTxParams,
} from '@tezos-x/octez.js-sapling/dist/types/types';
import type {
  ParametersSaplingTransaction,
  ParametersUnshieldedTransaction,
} from './types.js';
import {
  makeCachingReadProvider,
  createDefaultDiffStore,
  type SaplingDiffStore,
  type DiffTarget,
} from './saplingDiffCache.js';
import {
  incrementalBalance,
  clearForViewingKey,
  type BalanceViewer,
} from './saplingBalanceCache.js';
import { saplingParamsSha256 } from './constants.js';

// Re-export the contract-details type so consumers can reference it
export type { SaplingContractDetails };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SECRET_KEY_METHOD = 'secretKey';
const MNEMONIC_METHOD = 'mnemonic';
const VIEWING_KEY_METHOD = 'viewingKey';

// ---------------------------------------------------------------------------
// Sapling parameter lazy-loading
// ---------------------------------------------------------------------------

/**
 * Custom locations for sapling parameters (set by consumer via setSaplingParamsUrl).
 * When `null`, default resolution is used.
 */
let saplingParamsUrls: { spend: string; output: string } | null = null;

/** Whether sapling parameters have been initialized */
let saplingParamsInitialized = false;

/** In-flight loading promise (prevents duplicate loading) */
let saplingParamsLoading: Promise<void> | null = null;

/* eslint-disable no-restricted-globals */
/** Browser web worker (has a script location) vs Node.js. */
const workerLocation = (): Location | undefined =>
  typeof self !== 'undefined'
    ? (self as { location?: Location }).location
    : undefined;
/* eslint-enable no-restricted-globals */

/**
 * Resolve the default sapling params locations based on the runtime environment.
 * - Browser web worker: URLs relative to the worker script
 * - Node.js:            files next to this file on disk
 */
function getDefaultParamsUrls(): { spend: string; output: string } {
  const location = workerLocation();
  if (location) {
    const base = location.href.replace(/\/[^/]*$/, '/');
    return {
      spend: `${base}sapling-spend.params`,
      output: `${base}sapling-output.params`,
    };
  }

  // eslint-disable-next-line no-eval
  const path = eval('require')('path');
  const dir = path.dirname(__filename);
  return {
    spend: path.join(dir, 'sapling-spend.params'),
    output: path.join(dir, 'sapling-output.params'),
  };
}

/**
 * Describe our parameter locations to octez.js-sapling, which loads them and checks
 * each file against its SHA-256 before the prover uses it. Without an explicit source
 * it would download them from its own third-party mirror — the SDK always points it at
 * the consumer-hosted copies instead.
 *
 * In Node.js a filesystem path or `file://` URL is read from disk (Node's fetch cannot
 * read files); everything else is fetched.
 */
export function toSaplingParamsSource(
  { spend, output }: { spend: string; output: string },
  isNode: boolean = !workerLocation(),
): SaplingParamsSource {
  const digests = {
    spendParamsSha256: saplingParamsSha256.spend,
    outputParamsSha256: saplingParamsSha256.output,
  };
  const isHttp = (location: string) => /^https?:\/\//i.test(location);

  if (isNode && !isHttp(spend) && !isHttp(output)) {
    const toPath = (location: string): string => {
      if (!location.startsWith('file://')) return location;
      const pathname = decodeURIComponent(new URL(location).pathname);
      // file:///C:/dir/file -> C:/dir/file
      return /^\/[A-Za-z]:\//.test(pathname) ? pathname.slice(1) : pathname;
    };
    return {
      spendParamsPath: toPath(spend),
      outputParamsPath: toPath(output),
      ...digests,
    };
  }
  return { spendParamsUrl: spend, outputParamsUrl: output, ...digests };
}

/**
 * Make a local-file source loadable from inside the bundled Node worker.
 *
 * octez.js-sapling reads local files through a computed `require()`, which a bundler
 * cannot resolve — in dist/saplingWorker.cjs it fails with "Cannot find module
 * 'node:fs/promises'". So read the files here and hand them over as object URLs; the
 * library fetches those and still checks them against the digests. `release()` frees
 * them once loading is done.
 *
 * Any other source is passed through, as is a file source when there is no host
 * `require` (an unbundled ES module, where the library's own file reading works).
 */
function asLoadableSource(source: SaplingParamsSource): {
  params: SaplingParamsSource;
  release: () => void;
} {
  const passthrough = { params: source, release: () => {} };
  if (!source.spendParamsPath || !source.outputParamsPath) return passthrough;

  let readFileSync: (file: string) => BlobPart;
  try {
    // eslint-disable-next-line no-eval
    ({ readFileSync } = eval('require')('fs'));
  } catch {
    return passthrough;
  }
  const [spendParamsUrl, outputParamsUrl] = [
    source.spendParamsPath,
    source.outputParamsPath,
  ].map((file) => URL.createObjectURL(new Blob([readFileSync(file)])));
  return {
    params: {
      spendParamsUrl,
      outputParamsUrl,
      spendParamsSha256: saplingParamsSha256.spend,
      outputParamsSha256: saplingParamsSha256.output,
    },
    release: () => {
      URL.revokeObjectURL(spendParamsUrl);
      URL.revokeObjectURL(outputParamsUrl);
    },
  };
}

/**
 * octez.js-sapling verifies the parameter files with WebCrypto, which browsers only
 * expose on secure origins (https / localhost). On a plain-http origin — LAN testing,
 * where the app runs as a session-only account — provide the one call it needs, backed
 * by a pure-JS SHA-256, so the parameters are still verified there. A no-op wherever
 * `crypto.subtle` exists.
 */
export function ensureSha256Digest(): void {
  const webCrypto = globalThis.crypto as { subtle?: unknown } | undefined;
  if (!webCrypto || webCrypto.subtle) return;
  Object.defineProperty(webCrypto, 'subtle', {
    configurable: true,
    value: {
      async digest(algorithm: string, data: ArrayBuffer | ArrayBufferView) {
        if (algorithm !== 'SHA-256') {
          throw new Error(`Unsupported digest algorithm: ${algorithm}`);
        }
        const bytes = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        const hash = sha256(bytes);
        return hash.buffer.slice(
          hash.byteOffset,
          hash.byteOffset + hash.byteLength,
        );
      },
    },
  });
}

/**
 * Initialize sapling parameters (lazy load from the consumer's origin / disk).
 * Called automatically before any proof generation.
 */
const initSaplingParams = async (): Promise<void> => {
  if (saplingParamsInitialized) return;
  if (saplingParamsLoading) return saplingParamsLoading;

  saplingParamsLoading = (async () => {
    try {
      console.log('Loading sapling parameters...');
      const startTime = Date.now();

      ensureSha256Digest();
      const { params, release } = asLoadableSource(
        toSaplingParamsSource(saplingParamsUrls ?? getDefaultParamsUrls()),
      );
      try {
        await initSapling({ params });
        await loadVerifiedSaplingParams();
      } finally {
        release();
      }

      saplingParamsInitialized = true;
      console.log(`Sapling parameters loaded in ${Date.now() - startTime}ms`);
    } catch (error) {
      console.error('Failed to load sapling parameters:', error);
      throw error;
    } finally {
      saplingParamsLoading = null;
    }
  })();

  return saplingParamsLoading;
};

/** Check if sapling params are loaded */
const areSaplingParamsLoaded = (): boolean => saplingParamsInitialized;

/** Preload sapling params (call early to reduce latency) */
const preloadSaplingParams = (): void => {
  initSaplingParams().catch(console.error);
};

// ---------------------------------------------------------------------------
// Module-level singleton state
// ---------------------------------------------------------------------------

let iMSK: InMemorySpendingKey | null = null;
let iMVK: InMemoryViewingKey | null = null;
let sTk: SaplingToolkit | null = null;
let isViewOnly = false;
let currentSaplingDetails: SaplingContractDetails | null = null;
let currentRpcAdapter: RpcReadAdapter | null = null;
let currentRpcUrl: string | null = null;

// ---------------------------------------------------------------------------
// Incremental sapling-diff cache (see saplingDiffCache.ts)
// ---------------------------------------------------------------------------
// When enabled, balance/transaction reads fetch only the diff DELTA (finalized prefix from a
// persisted offset + the fresh unconfirmed tail) instead of the full pool diff every time.
// The audited decrypt/spend path is unchanged — only the fetch is cheaper. Disabled => exactly
// the prior behaviour (full get_diff at head). Falls back to a full fetch on any cache error.
let diffCacheEnabled = false;
// v2: incremental DECRYPT (balance) cache. Opt-in (default off) — it caches decrypted notes and
// reimplements the balance sum, so it is gated behind a runtime self-check + full fallback.
let balanceCacheEnabled = false;
let diffStore: SaplingDiffStore | null = null;
let diffStoreResolved = false;

const setDiffCacheEnabled = (enabled: boolean): void => {
  diffCacheEnabled = enabled;
};

const setBalanceCacheEnabled = (enabled: boolean): void => {
  balanceCacheEnabled = enabled;
};

/** Inject a persistent store (Node/Lambda/tests). The browser auto-uses IndexedDB. */
const setDiffCacheStore = (store: SaplingDiffStore | null): void => {
  diffStore = store;
  diffStoreResolved = true;
};

/** Resolve the cache store, auto-creating the default (IndexedDB) one on first use. */
const resolveStore = (): SaplingDiffStore | null => {
  if (!diffStoreResolved) {
    diffStore = createDefaultDiffStore();
    diffStoreResolved = true;
  }
  return diffStore;
};

/**
 * The read provider the balance/tx viewer should use: the incremental caching wrapper when the
 * cache is enabled and a store is available, otherwise the plain RPC adapter (prior behaviour).
 */
const resolveReadProvider = (): RpcReadAdapter => {
  const adapter = currentRpcAdapter!;
  if (!diffCacheEnabled || !currentRpcUrl) return adapter;
  const store = resolveStore();
  if (!store) return adapter;
  return makeCachingReadProvider(adapter, currentRpcUrl, store);
};

/** The viewing key (FVK hex) for the loaded account — used to namespace/evict the balance cache. */
const currentFvkHex = async (): Promise<string | null> => {
  if (isViewOnly && iMVK)
    return Buffer.from(iMVK.getFullViewingKey()).toString('hex');
  if (iMSK) {
    const vk = await iMSK.getSaplingViewingKeyProvider();
    return Buffer.from(vk.getFullViewingKey()).toString('hex');
  }
  return null;
};

const saplingContractIdOf = () =>
  currentSaplingDetails!.saplingId
    ? { saplingId: currentSaplingDetails!.saplingId }
    : { contractAddress: currentSaplingDetails!.contractAddress };

const diffTargetOf = (): DiffTarget =>
  currentSaplingDetails!.saplingId
    ? { kind: 'id', id: currentSaplingDetails!.saplingId }
    : { kind: 'contract', id: currentSaplingDetails!.contractAddress };

// ---------------------------------------------------------------------------
// loadSaplingSecret idempotency cache
// ---------------------------------------------------------------------------
//
// A pooled worker is reused across many operations with an unchanging key and
// (usually) the same set/rpc. Without this guard every call re-runs
// InMemorySpendingKey.fromMnemonic (PBKDF2 + WASM key derivation) and rebuilds
// the SaplingToolkit + RPC adapter. Reusing the live handles is safe because
// SaplingToolkit and SaplingTransactionViewer always re-read on-chain state at
// 'head' on each call, so balances/roots are never served stale.
//
// The cache key holds the raw `sk` for an exact in-memory compare. This is not
// a new exposure: the same plaintext `sk` is already passed into the worker on
// every loadSaplingSecret call and the derived key material (iMSK) already lives
// here for the worker's lifetime; both die when the worker is terminated. We
// deliberately do NOT hash it — hashing would add a WebCrypto dependency that
// throws in non-secure browser contexts (no crypto.subtle), and the secret is
// invariant per worker so the key never needs to be cryptographic.
let lastSkType: string | null = null;
let lastSk: string | null = null;
let lastContractKey: string | null = null;
let lastRpcUrl: string | null = null;

const resetLoadCacheKeys = (): void => {
  lastSkType = null;
  lastSk = null;
  lastContractKey = null;
  lastRpcUrl = null;
};

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

const createExtendedSpendingKey = async (mnemonic: string) => {
  const fullSeed = await bip39.mnemonicToSeed(mnemonic);
  const first32 = fullSeed.subarray(0, 32);
  const second32 = fullSeed.subarray(32);
  const seed = Buffer.from(
    // eslint-disable-next-line no-bitwise
    first32.map((byte, index) => byte ^ second32[index]),
  );
  const spendingKeyArr = new Uint8Array(
    await sapling.getExtendedSpendingKey(seed, 'm/'),
  );

  return b58Encode(spendingKeyArr, PrefixV2.SaplingSpendingKey);
};

const loadSaplingSecret = async ({
  sk,
  saplingDetails,
  rpcUrl,
  skType = MNEMONIC_METHOD,
}: {
  sk: string;
  saplingDetails: SaplingContractDetails;
  rpcUrl: string;
  skType: 'secretKey' | 'mnemonic' | 'viewingKey';
}) => {
  const contractKey = `${
    saplingDetails.saplingId ?? saplingDetails.contractAddress
  }:${saplingDetails.memoSize}`;

  // Warm-worker fast path: the same key + contract + rpc are already loaded and
  // the required handles are live — reuse them without re-deriving the key or
  // rebuilding the toolkit. On-chain reads still happen at 'head' per call.
  const handlesLive =
    skType === VIEWING_KEY_METHOD
      ? isViewOnly && iMVK !== null
      : !isViewOnly && iMSK !== null && sTk !== null;
  if (
    skType === lastSkType &&
    sk === lastSk &&
    contractKey === lastContractKey &&
    rpcUrl === lastRpcUrl &&
    currentSaplingDetails !== null &&
    currentRpcAdapter !== null &&
    handlesLive
  ) {
    return;
  }

  try {
    // Reset previous state
    iMSK = null;
    iMVK = null;
    isViewOnly = false;

    if (skType === SECRET_KEY_METHOD) {
      iMSK = new InMemorySpendingKey(sk);
    } else if (skType === MNEMONIC_METHOD) {
      iMSK = await InMemorySpendingKey.fromMnemonic(sk);
    } else if (skType === VIEWING_KEY_METHOD) {
      iMVK = new InMemoryViewingKey(sk);
      isViewOnly = true;
    } else {
      throw new Error('Invalid account loading method provided');
    }

    // Store sapling details and RPC adapter for later use
    currentSaplingDetails = saplingDetails;
    currentRpcAdapter = new RpcReadAdapter(new RpcClient(rpcUrl));
    currentRpcUrl = rpcUrl;
  } catch (err) {
    iMSK = null;
    iMVK = null;
    sTk = null;
    isViewOnly = false;
    currentSaplingDetails = null;
    currentRpcAdapter = null;
    currentRpcUrl = null;
    resetLoadCacheKeys();
    throw err;
  }

  try {
    if (!isViewOnly) {
      sTk = new SaplingToolkit(
        { saplingSigner: iMSK! },
        saplingDetails,
        currentRpcAdapter,
      );
    } else {
      // View-only mode — no SaplingToolkit needed for transactions
      sTk = null;
    }
  } catch (err) {
    iMSK = null;
    iMVK = null;
    sTk = null;
    isViewOnly = false;
    currentSaplingDetails = null;
    currentRpcAdapter = null;
    currentRpcUrl = null;
    resetLoadCacheKeys();
    throw err;
  }

  // Record cache keys now that the load fully succeeded.
  lastSkType = skType;
  lastSk = sk;
  lastContractKey = contractKey;
  lastRpcUrl = rpcUrl;
};

const getViewingKey = async (): Promise<string> => {
  if (isViewOnly && iMVK) {
    const fvk = iMVK.getFullViewingKey();
    return Buffer.from(fvk).toString('hex');
  }
  if (iMSK) {
    const viewingKeyProvider = await iMSK.getSaplingViewingKeyProvider();
    const fvk = viewingKeyProvider.getFullViewingKey();
    return Buffer.from(fvk).toString('hex');
  }
  throw new Error('No spending key or viewing key loaded');
};

const getPaymentAddress = async () => {
  if (isViewOnly && iMVK) {
    return iMVK.getAddress();
  }
  if (iMSK) {
    const viewingKeyProvider = await iMSK.getSaplingViewingKeyProvider();
    return viewingKeyProvider.getAddress();
  }
  throw new Error('No spending key or viewing key loaded');
};

const prepareShieldedTransaction = async (
  shieldTransactions: ParametersSaplingTransaction[],
) => {
  if (isViewOnly) {
    throw new Error(
      'Cannot prepare transactions with a viewing key. A spending key is required.',
    );
  }
  await initSaplingParams();
  return sTk!.prepareShieldedTransaction(
    shieldTransactions as TaquitoSaplingTxParams[],
  );
};

const prepareUnshieldedTransaction = async (
  unshieldTransaction: ParametersUnshieldedTransaction,
) => {
  if (isViewOnly) {
    throw new Error(
      'Cannot prepare transactions with a viewing key. A spending key is required.',
    );
  }
  await initSaplingParams();
  return sTk!.prepareUnshieldedTransaction(
    unshieldTransaction as TaquitoUnshieldTxParams,
  );
};

const prepareSaplingTransaction = async (
  saplingTransactions: ParametersSaplingTransaction[] = [],
) => {
  if (isViewOnly) {
    throw new Error(
      'Cannot prepare transactions with a viewing key. A spending key is required.',
    );
  }
  await initSaplingParams();
  return sTk!.prepareSaplingTransaction(
    saplingTransactions as TaquitoSaplingTxParams[],
  );
};

/**
 * Build the read-only transaction viewer used by getSaplingBalance/getSaplingTransactions.
 * When the incremental diff cache is active, build the viewer directly over the caching read
 * provider (deriving the viewing key from the spending key for full accounts, which leaves
 * `sTk` — and therefore proof generation — completely untouched). When the cache is off, the
 * exact prior construction path is preserved.
 */
const buildViewer = async (): Promise<SaplingTransactionViewer> => {
  const provider = resolveReadProvider();
  const cachingActive = provider !== currentRpcAdapter;

  if (!cachingActive) {
    if (isViewOnly && iMVK) {
      if (!currentSaplingDetails || !currentRpcAdapter) {
        throw new Error('Sapling details not initialized');
      }
      const saplingContractId = currentSaplingDetails.saplingId
        ? { saplingId: currentSaplingDetails.saplingId }
        : { contractAddress: currentSaplingDetails.contractAddress };
      return new SaplingTransactionViewer(
        iMVK,
        saplingContractId,
        currentRpcAdapter,
      );
    }
    if (sTk) return sTk.getSaplingTransactionViewer();
    throw new Error('No sapling toolkit or viewing key available');
  }

  if (!currentSaplingDetails) {
    throw new Error('Sapling details not initialized');
  }
  let vk: InMemoryViewingKey;
  if (isViewOnly && iMVK) {
    vk = iMVK;
  } else if (iMSK) {
    vk = await iMSK.getSaplingViewingKeyProvider();
  } else {
    throw new Error('No sapling toolkit or viewing key available');
  }
  const saplingContractId = currentSaplingDetails.saplingId
    ? { saplingId: currentSaplingDetails.saplingId }
    : { contractAddress: currentSaplingDetails.contractAddress };
  return new SaplingTransactionViewer(vk, saplingContractId, provider);
};

const getSaplingBalance = async () => {
  // v2: incremental balance (decrypt-only-new) when opted in and a store is available. Drives the
  // per-account balance cache, which self-checks against the stock getBalance() and falls back on
  // any divergence or error — so it can never silently surface a wrong balance.
  if (
    balanceCacheEnabled &&
    diffCacheEnabled &&
    currentRpcUrl &&
    currentSaplingDetails
  ) {
    const store = resolveStore();
    let vk: InMemoryViewingKey | null = null;
    if (isViewOnly && iMVK) vk = iMVK;
    else if (iMSK) vk = await iMSK.getSaplingViewingKeyProvider();
    if (store && vk) {
      const viewer = new SaplingTransactionViewer(
        vk,
        saplingContractIdOf(),
        resolveReadProvider(),
      );
      const fvkHex = Buffer.from(vk.getFullViewingKey()).toString('hex');
      const balance = await incrementalBalance({
        store,
        rpcUrl: currentRpcUrl,
        target: diffTargetOf(),
        viewer: viewer as unknown as BalanceViewer,
        fvkHex,
      });
      return balance.toNumber();
    }
  }
  const txViewer = await buildViewer();
  const balance = await txViewer.getBalance();
  return balance.toNumber();
};

/** Evict this account's cached balances (call on account forget — removes decrypted data at rest). */
const clearShieldedBalanceCache = async (): Promise<void> => {
  const store = resolveStore();
  if (!store) return;
  const fvkHex = await currentFvkHex();
  if (fvkHex) await clearForViewingKey(store, fvkHex);
};

// Readable conversion of a raw note (mirrors octez.js's internal `readableFormat`, which isn't
// re-exported): value bytes → base-16 number, memo bytes → utf8 (trailing zero-padding stripped),
// payment address bytes → zet1… b58.
const noteValue = (v: Uint8Array): number =>
  new BigNumber(Buffer.from(v).toString('hex'), 16).toNumber();
const noteMemo = (m: Uint8Array): string => {
  const hex = Buffer.from(m).toString('hex');
  const match = hex.match(/^(.*?)(?:00)+$/);
  const trimmed = match ? match[1] : hex;
  return trimmed === '' ? '' : bytesToString(trimmed);
};
const noteAddress = (a: Uint8Array): string =>
  b58Encode(a, PrefixV2.SaplingAddress);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** A raw note as returned by SaplingTransactionViewer.getIncomingAndOutgoingTransactionsRaw(). */
export interface RawSaplingNote {
  value: Uint8Array;
  memo: Uint8Array;
  paymentAddress: Uint8Array;
  randomCommitmentTrapdoor: Uint8Array;
  isSpent?: boolean;
}

/**
 * What makes two decrypted notes the SAME note: its commitment trapdoor (rcm), recipient and
 * value together — the inputs of the note commitment.
 *
 * The rcm alone is not enough. Transactions built before the GHSA-6r9w-cxjj-5776 fix
 * (octez.js-sapling <= 25.0.1) drew ONE rcm per transaction, so a payment to someone else
 * carries the same rcm as your own change from that transaction, and those stay on chain.
 */
const noteKey = (t: RawSaplingNote): string =>
  `${hex(t.randomCommitmentTrapdoor)}:${hex(t.paymentAddress)}:${hex(t.value)}`;

/**
 * Format raw incoming/outgoing notes and tag the "self-sent" set. A note you created to YOURSELF
 * (change, or a shield to your own address) is decryptable as BOTH receiver and sender, so the
 * same note shows up in the incoming AND outgoing lists. Matching the notes themselves (see
 * noteKey) flags that set EXACTLY — no address or memo heuristics — so the app can separate real
 * receives/sends from internal change no matter which diversified address the change went to.
 * Pure + exported for unit testing.
 */
export function notesToHistory(raw: {
  incoming: RawSaplingNote[];
  outgoing: RawSaplingNote[];
}) {
  const incomingNotes = new Set(raw.incoming.map(noteKey));
  const outgoingNotes = new Set(raw.outgoing.map(noteKey));
  return {
    incoming: raw.incoming.map((t) => ({
      value: noteValue(t.value),
      memo: noteMemo(t.memo),
      paymentAddress: noteAddress(t.paymentAddress),
      isSpent: !!t.isSpent,
      isChange: outgoingNotes.has(noteKey(t)),
    })),
    outgoing: raw.outgoing.map((t) => ({
      value: noteValue(t.value),
      memo: noteMemo(t.memo),
      paymentAddress: noteAddress(t.paymentAddress),
      isChange: incomingNotes.has(noteKey(t)),
    })),
  };
}

const getSaplingTransactions = async () => {
  const txViewer = await buildViewer();
  // RAW viewer (same decryption cost as the readable one — it's what readable wraps) so we get each
  // note's rcm for the self-sent / change detection in notesToHistory.
  const raw = await txViewer.getIncomingAndOutgoingTransactionsRaw();
  return notesToHistory(raw);
};

const reInitializeSapling = () => {
  iMSK = null;
  iMVK = null;
  sTk = null;
  isViewOnly = false;
  currentSaplingDetails = null;
  currentRpcAdapter = null;
  currentRpcUrl = null;
  resetLoadCacheKeys();
};

/**
 * Set custom base URL for sapling parameters.
 * Must be called before any proof generation (before initSaplingParams).
 */
const setSaplingParamsUrl = (baseUrl: string): void => {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  saplingParamsUrls = {
    spend: `${normalizedBase}sapling-spend.params`,
    output: `${normalizedBase}sapling-output.params`,
  };
};

/**
 * Set explicit URLs for individual sapling parameter files.
 * Must be called before any proof generation (before initSaplingParams).
 */
const setSaplingParamsUrls = (urls: {
  spend: string;
  output: string;
}): void => {
  saplingParamsUrls = { ...urls };
};

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export const saplingWorkerCore = {
  createExtendedSpendingKey,
  loadSaplingSecret,
  getPaymentAddress,
  getViewingKey,
  prepareShieldedTransaction,
  prepareUnshieldedTransaction,
  prepareSaplingTransaction,
  getSaplingBalance,
  getSaplingTransactions,
  reInitializeSapling,
  initSaplingParams,
  areSaplingParamsLoaded,
  preloadSaplingParams,
  setSaplingParamsUrl,
  setSaplingParamsUrls,
  setDiffCacheEnabled,
  setBalanceCacheEnabled,
  setDiffCacheStore,
  clearShieldedBalanceCache,
};

export type SaplingWorkerCore = typeof saplingWorkerCore;
