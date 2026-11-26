import {
  binToHex,
  cashAddressToLockingBytecode,
  decodeTransaction,
  hash160,
  hexToBin,
  sha256,
} from '@bitauth/libauth';
import {
  buildRefundTransaction,
  deriveHtlcAddresses,
  deriveLegacyHtlcAddresses,
  FulcrumClient,
  KNOWN_TOKEN_CATEGORIES,
  displayToInternalCategory,
  type BuiltTransaction,
  type ElectrumHistoryItem,
  type ElectrumUtxo,
} from '@ferry/htlc-bch';
import type { Hex32 } from '@ferry/core';
import {
  scanBchFry1Transactions,
  type BchFry1Tx,
  type BchWalletSwap,
} from '@ferry/recover-cli/wallet-scan';

/** What the scan needs from a Bitcoin Cash server. Replaced by fakes in tests. */
export interface BchSource {
  getHistory(scriptHash: string): Promise<ElectrumHistoryItem[]>;
  /** The locking bytecode of every output of a transaction, as hex. */
  getOutputs(txid: string): Promise<string[]>;
  listUnspent(scriptHash: string): Promise<ElectrumUtxo[]>;
  getTipHeight(): Promise<number>;
}

export const ADDRESS_GAP = 20;
export const MAX_ADDRESSES = 1_000;
export const MAX_TRANSACTIONS = 600;
/** Swaps of both directions share the indexes, so the gap here is generous. */
const SWAP_INDEX_GAP = 100;
const BATCH = 10;

export function scriptHashOfBytecode(lockingBytecodeHex: string): string {
  return binToHex(
    sha256.hash(hexToBin(lockingBytecodeHex.replace(/^0x/, ''))).reverse(),
  );
}

/** One address per line or separated by spaces or commas. The prefix may be left out. */
export function parseAddressList(text: string): {
  bytecodes: string[];
  invalid: string[];
} {
  const bytecodes = new Set<string>();
  const invalid: string[] = [];
  for (const item of text.split(/[\s,;]+/).filter(Boolean)) {
    const full = item.includes(':') ? item : `bitcoincash:${item}`;
    const decoded = cashAddressToLockingBytecode(full.toLowerCase());
    if (typeof decoded === 'string' || decoded.prefix !== 'bitcoincash') {
      invalid.push(item);
    } else {
      bytecodes.add(binToHex(decoded.bytecode));
    }
  }
  return { bytecodes: [...bytecodes], invalid };
}

/**
 * Every address a connected wallet has used, on its receive (0) and change (1) branches, from
 * the first, until twenty in a row have no history.
 */
export async function walkWalletAddresses(
  getPubkey: (childIndex: number, index: bigint) => Uint8Array | undefined,
  source: BchSource,
  onProgress?: (checked: number) => void,
): Promise<string[]> {
  const used: string[] = [];
  let checked = 0;
  for (const child of [0, 1]) {
    let unused = 0;
    let index = 0;
    while (unused < ADDRESS_GAP && checked < MAX_ADDRESSES) {
      const batch: string[] = [];
      for (let i = 0; i < BATCH; i += 1, index += 1) {
        const key = getPubkey(child, BigInt(index));
        if (key) batch.push(`76a914${binToHex(hash160(key))}88ac`);
      }
      if (batch.length === 0) break;
      const histories = await Promise.all(
        batch.map((code) => source.getHistory(scriptHashOfBytecode(code))),
      );
      for (const [i, history] of histories.entries()) {
        checked += 1;
        if (history.length > 0) {
          used.push(batch[i]!);
          unused = 0;
        } else {
          unused += 1;
        }
      }
      onProgress?.(checked);
    }
  }
  return used;
}

export type ScannedLockState = 'waiting' | 'refundable' | 'finished';

export interface ScannedLock {
  swap: BchWalletSwap;
  state: ScannedLockState;
  tipHeight: number;
  refund?: BuiltTransaction;
  /** Why a refund that is due could not be built. */
  problem?: string;
}

export interface BchScanResult {
  locks: ScannedLock[];
  /** True when there were more transactions than the page reads. */
  truncated: boolean;
}

/** The contract settings of a lock, from the terms its own transaction published. */
function paramsFor(swap: BchWalletSwap) {
  const category = KNOWN_TOKEN_CATEGORIES.mainnet?.[swap.terms.token];
  if (!category)
    throw new Error(`No known token category for ${swap.terms.token}`);
  return {
    hashLock: hexToBin(swap.hashLock.slice(2)),
    recipientLockingBytecode: swap.terms.recipientLockingBytecode,
    refundLockingBytecode: swap.terms.refundLockingBytecode,
    tokenCategory: displayToInternalCategory(category),
    tokenAmount: swap.terms.tokenAmount,
    refundHeight: swap.terms.refundHeight,
    maxFee: BigInt(swap.terms.maxFee),
  };
}

async function inspectLock(
  swap: BchWalletSwap,
  source: BchSource,
  tipHeight: number,
): Promise<ScannedLock> {
  const params = paramsFor(swap);
  // The current contract first, then the earlier version of it that older swaps used.
  const versions = [
    { legacy: false, derived: deriveHtlcAddresses(params, 'mainnet') },
    { legacy: true, derived: deriveLegacyHtlcAddresses(params, 'mainnet') },
  ];
  for (const version of versions) {
    const bytecode = binToHex(version.derived.lockingBytecode);
    const rows = await source.listUnspent(scriptHashOfBytecode(bytecode));
    const row = rows[0];
    if (!row) continue;
    if (tipHeight < swap.terms.refundHeight)
      return { swap, state: 'waiting', tipHeight };
    try {
      const refund = buildRefundTransaction({
        params,
        network: 'mainnet',
        useLegacyArtifact: version.legacy,
        utxo: {
          txid: row.tx_hash,
          vout: row.tx_pos,
          satoshis: BigInt(row.value),
          lockingBytecode: `0x${bytecode}`,
        },
      });
      return { swap, state: 'refundable', tipHeight, refund };
    } catch (error) {
      return {
        swap,
        state: 'refundable',
        tipHeight,
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { swap, state: 'finished', tipHeight };
}

/**
 * Read the history of the given addresses, find the Ferry locks made under this recovery key, and
 * say which can be refunded. A refund needs no signature: the contract pays the refund address
 * written into the lock.
 */
export async function scanBchLocks(input: {
  root: Hex32;
  bytecodes: readonly string[];
  source: BchSource;
  maxTransactions?: number;
  onProgress?: (message: string) => void;
}): Promise<BchScanResult> {
  const max = input.maxTransactions ?? MAX_TRANSACTIONS;
  const heights = new Map<string, number>();
  for (const [index, bytecode] of input.bytecodes.entries()) {
    input.onProgress?.(
      `Reading address history (${index + 1}/${input.bytecodes.length})…`,
    );
    const history = await input.source.getHistory(
      scriptHashOfBytecode(bytecode),
    );
    for (const item of history) heights.set(item.tx_hash, item.height);
  }
  // Newest first (unconfirmed at the very front): a stuck swap is more likely to be recent.
  const age = (height: number) =>
    height <= 0 ? Number.MAX_SAFE_INTEGER : height;
  const all = [...heights.keys()].sort(
    (a, b) => age(heights.get(b)!) - age(heights.get(a)!),
  );
  const txids = all.slice(0, max);
  const transactions: BchFry1Tx[] = [];
  for (let start = 0; start < txids.length; start += BATCH) {
    const batch = txids.slice(start, start + BATCH);
    const outputs = await Promise.all(
      batch.map((txid) => input.source.getOutputs(txid)),
    );
    for (const [i, codes] of outputs.entries()) {
      transactions.push({
        txid: batch[i]!,
        outputs: codes.map((lockingBytecode) => ({ lockingBytecode })),
      });
    }
    input.onProgress?.(
      `Reading transactions (${Math.min(start + BATCH, txids.length)}/${txids.length})…`,
    );
  }
  const { swaps } = scanBchFry1Transactions({
    root: input.root,
    transactions,
    network: 'mainnet',
    gap: SWAP_INDEX_GAP,
  });
  const tipHeight = swaps.length > 0 ? await input.source.getTipHeight() : 0;
  const locks: ScannedLock[] = [];
  const seen = new Set<string>();
  for (const swap of swaps) {
    const key = `${swap.txid}-${swap.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locks.push(await inspectLock(swap, input.source, tipHeight));
  }
  return { locks, truncated: all.length > max };
}

/** A source over public Fulcrum servers: one connection, moving to the next server on failure. */
export async function connectBchSource(
  urls: readonly string[],
): Promise<BchSource & { close(): void }> {
  let at = 0;
  let client: FulcrumClient | null = null;
  const connected = async () => {
    if (client) return client;
    const next = new FulcrumClient(urls[at % urls.length]!, {
      timeoutMs: 20_000,
    });
    await next.connect();
    client = next;
    return next;
  };
  const ask = async <T>(run: (c: FulcrumClient) => Promise<T>): Promise<T> => {
    let failure: unknown;
    for (let attempt = 0; attempt < urls.length * 2; attempt += 1) {
      let used: FulcrumClient | null = null;
      try {
        used = await connected();
        return await run(used);
      } catch (error) {
        failure = error;
        if (!used || client === used) {
          used?.close();
          client = null;
          at += 1;
        }
      }
    }
    throw new Error(
      `No Bitcoin Cash server answered. ${failure instanceof Error ? failure.message : String(failure)}`,
    );
  };
  return {
    getHistory: (hash) => ask((c) => c.getHistory(hash)),
    getOutputs: async (txid) => {
      const raw = await ask((c) => c.getTransaction(txid));
      const decoded = decodeTransaction(hexToBin(String(raw)));
      if (typeof decoded === 'string') return [];
      return decoded.outputs.map((o) => `0x${binToHex(o.lockingBytecode)}`);
    },
    listUnspent: (hash) => ask((c) => c.listUnspent(hash, 'include_tokens')),
    getTipHeight: () => ask((c) => c.getTipHeight()),
    close: () => client?.close(),
  };
}
