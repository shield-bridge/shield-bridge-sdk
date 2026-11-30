/**
 * Regression test for GHSA-6r9w-cxjj-5776 (Sapling transaction builder randomness).
 *
 * The builder must draw a FRESH commitment trapdoor (rcm) for every output — change
 * included — and a FRESH spend randomizer (ar) for every spent note. The vulnerable
 * builder drew one of each per transaction, so:
 *   - every output of a transaction carried the same rcm: a recipient, who learns rcm by
 *     decrypting their own note, could test (address, amount) guesses against the other
 *     outputs' commitments, the sender's change included;
 *   - every spend of a transaction carried the same randomized key (rk = ak + ar·G) on chain.
 *
 * Builds REAL transactions (real proofs) against a mocked sapling state, then reads the
 * rcm back out of the encrypted notes with the stock viewer and the rk off the wire.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Buffer } from 'node:buffer';
import {
  InMemorySpendingKey,
  InMemoryViewingKey,
  SaplingToolkit,
  SaplingTransactionViewer,
} from '@tezos-x/octez.js-sapling';
// Not re-exported from the package root; only used here to compute the mocked state's root.
import { SaplingState } from '@tezos-x/octez.js-sapling/dist/lib/sapling-state/sapling-state.js';
import { useLocalSaplingParams } from './helpers/saplingParams';

const SENDER_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const RECIPIENT_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow';

// Arbitrary KT1 + mainnet chain id: only feed the anti-replay string, nothing is sent.
const FAKE_CONTRACT = 'KT1Q81ZGgciw6tLfbwuPuYiJ8WyxkwzJeESQ';
const FAKE_CHAIN_ID = 'NetXdQprcVkpaWU';
const MEMO_SIZE = 8;

type DiffEntry = [
  string,
  {
    cv: string;
    epk: string;
    payload_enc: string;
    nonce_enc: string;
    payload_out: string;
    nonce_out: string;
  },
];

interface MockDiff {
  root: string;
  commitments_and_ciphertexts: DiffEntry[];
  nullifiers: string[];
}

/** Read provider over a mutable in-memory sapling state. */
const makeProvider = (diff: MockDiff) =>
  ({
    async getChainId() {
      return FAKE_CHAIN_ID;
    },
    async getSaplingDiffByContract() {
      return diff;
    },
  }) as unknown as ConstructorParameters<typeof SaplingToolkit>[2];

/**
 * Split a forged sapling_transaction into its spend + output descriptions.
 *   spend  = cv(32) nf(32) rk(32) proof(192) sig(64)
 *   output = cm(32) proof(192) cv(32) epk(32) len(4) payload_enc nonce_enc(24)
 *            payload_out(80) nonce_out(24)
 */
const parseTx = (hex: string) => {
  const bytes = Buffer.from(hex, 'hex');
  let off = 0;
  const take = (n: number) => {
    const out = bytes.subarray(off, off + n);
    off += n;
    return out.toString('hex');
  };

  const spendsEnd = bytes.readUInt32BE(off) + (off += 4);
  const spends: { rk: string }[] = [];
  while (off < spendsEnd) {
    take(64); // cv + nf
    spends.push({ rk: take(32) });
    take(192 + 64); // proof + sig
  }

  const outputsEnd = bytes.readUInt32BE(off) + (off += 4);
  const outputs: DiffEntry[] = [];
  while (off < outputsEnd) {
    const cm = take(32);
    take(192); // proof
    const cv = take(32);
    const epk = take(32);
    const encLen = bytes.readUInt32BE(off);
    off += 4;
    outputs.push([
      cm,
      {
        cv,
        epk,
        payload_enc: take(encLen),
        nonce_enc: take(24),
        payload_out: take(80),
        nonce_out: take(24),
      },
    ]);
  }
  return { spends, outputs };
};

/** Merkle root of a sapling state holding exactly these commitments. */
const rootOf = async (commitments: string[]) => {
  const state = new SaplingState(32);
  const tree = await state.constructMerkleTree(commitments, 0);
  return (await state.getMerkleHash(tree, 31)).toString('hex');
};

const rcmOf = (note: { randomCommitmentTrapdoor: Uint8Array }) =>
  Buffer.from(note.randomCommitmentTrapdoor).toString('hex');

let signer: InMemorySpendingKey;
let viewingKey: InMemoryViewingKey;
let self: string;
let recipient: string;

beforeAll(async () => {
  await useLocalSaplingParams();
  signer = await InMemorySpendingKey.fromMnemonic(SENDER_MNEMONIC);
  viewingKey = await signer.getSaplingViewingKeyProvider();
  ({ address: self } = await viewingKey.getAddress());

  const other = await InMemorySpendingKey.fromMnemonic(RECIPIENT_MNEMONIC);
  ({ address: recipient } = await (
    await other.getSaplingViewingKeyProvider()
  ).getAddress());
}, 30_000);

describe('Sapling builder randomness (GHSA-6r9w-cxjj-5776)', () => {
  it('draws a fresh rcm per output and a fresh ar per spend', async () => {
    const diff: MockDiff = {
      root: '00'.repeat(32),
      commitments_and_ciphertexts: [],
      nullifiers: [],
    };
    const provider = makeProvider(diff);
    const toolkit = new SaplingToolkit(
      { saplingSigner: signer },
      { contractAddress: FAKE_CONTRACT, memoSize: MEMO_SIZE },
      provider,
    );

    // 1) Shield with two outputs (both to ourselves, so one viewer can open both).
    const shield = parseTx(
      await toolkit.prepareShieldedTransaction([
        { to: self, amount: '3000000', mutez: true },
        { to: self, amount: '2000000', mutez: true },
      ]),
    );
    expect(shield.spends).toHaveLength(0);
    expect(shield.outputs).toHaveLength(2);

    // Land those two notes in the mocked state and read their rcm back.
    diff.commitments_and_ciphertexts = shield.outputs;
    diff.root = await rootOf(shield.outputs.map(([cm]) => cm));
    const shielded = await new SaplingTransactionViewer(
      viewingKey,
      { contractAddress: FAKE_CONTRACT },
      provider,
    ).getIncomingAndOutgoingTransactionsRaw();
    expect(shielded.incoming).toHaveLength(2);
    expect
      .soft(rcmOf(shielded.incoming[0]))
      .not.toBe(rcmOf(shielded.incoming[1]));

    // 2) Transfer 4 of the 5 XTZ: spends BOTH notes -> recipient output + change output.
    const transfer = parseTx(
      await toolkit.prepareSaplingTransaction([
        { to: recipient, amount: '4000000', mutez: true },
      ]),
    );
    expect(transfer.spends).toHaveLength(2);
    expect(transfer.outputs).toHaveLength(2);

    // Same spending key, so equal rk <=> equal ar.
    expect.soft(transfer.spends[0].rk).not.toBe(transfer.spends[1].rk);

    // The sender can open both outputs with their outgoing viewing key.
    const sent = await new SaplingTransactionViewer(
      viewingKey,
      { contractAddress: FAKE_CONTRACT },
      makeProvider({
        root: diff.root,
        commitments_and_ciphertexts: transfer.outputs,
        nullifiers: [],
      }),
    ).getIncomingAndOutgoingTransactionsRaw();
    expect(sent.outgoing).toHaveLength(2); // recipient note + change note
    expect(sent.incoming).toHaveLength(1); // the change note
    expect.soft(rcmOf(sent.outgoing[0])).not.toBe(rcmOf(sent.outgoing[1]));
  }, 180_000);
});
