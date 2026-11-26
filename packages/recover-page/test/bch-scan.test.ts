import {
  binToHex,
  encodeCashAddress,
  hash160,
  secp256k1,
} from '@bitauth/libauth';
import { deriveRecoveryRoot, swapHashLockAt, swapTagAt } from '@ferry/core';
import {
  encodeTermsOutput,
  parseTermsOutput,
  rebuildCovenantFromTerms,
} from '@ferry/htlc-bch';
import { describe, expect, it } from 'vitest';
import {
  parseAddressList,
  parseRescueKey,
  scanBchLocks,
  walkWalletAddresses,
  scriptHashOfBytecode,
  type BchSource,
} from '../src/bch-scan.js';

const root = deriveRecoveryRoot(`0x${'11'.repeat(65)}`);
const pubkey = (n: number) =>
  secp256k1.derivePublicKeyCompressed(new Uint8Array(32).fill(n)) as Uint8Array;
const p2pkh = (n: number) => `76a914${binToHex(hash160(pubkey(n)))}88ac`;

const MINE = p2pkh(1);
const REFUND_HEIGHT = 900_000;

function lockTerms(index: number) {
  return encodeTermsOutput({
    tag: swapTagAt(root, index),
    token: 'PUSD',
    tokenAmount: 500n,
    refundHeight: REFUND_HEIGHT,
    maxFee: 1500,
    recipientLockingBytecode: `0x${p2pkh(2)}`,
    refundLockingBytecode: `0x${MINE}`,
  });
}

/** A wallet transaction whose only output is the terms of swap `index`. */
function txWith(outputs: Uint8Array[]) {
  return outputs.map((o) => `0x${binToHex(o)}`);
}

function source(options: {
  tip: number;
  unspent: boolean;
  history?: number;
}): BchSource {
  const covenant = rebuildCovenantFromTerms(
    parseTermsOutput(lockTerms(3)),
    swapHashLockAt(root, 3),
    { network: 'mainnet' },
  );
  const covenantHash = scriptHashOfBytecode(binToHex(covenant.lockingBytecode));
  return {
    async getHistory(hash) {
      if (hash !== scriptHashOfBytecode(MINE)) return [];
      return Array.from({ length: options.history ?? 1 }, (_, i) => ({
        tx_hash: i.toString(16).padStart(64, '0'),
        height: 1,
      }));
    },
    async getOutputs() {
      return [
        `0x${binToHex(covenant.lockingBytecode)}`,
        ...txWith([lockTerms(3)]),
      ];
    },
    async listUnspent(hash) {
      return options.unspent && hash === covenantHash
        ? [{ tx_hash: '0'.repeat(64), tx_pos: 0, value: 2000, height: 1 }]
        : [];
    },
    async getTipHeight() {
      return options.tip;
    },
  };
}

describe('pasted Bitcoin Cash addresses', () => {
  it('reads cash and token addresses, one per line, and reports bad ones', () => {
    const payload = hash160(pubkey(1));
    const plain = encodeCashAddress({
      prefix: 'bitcoincash',
      type: 'p2pkh',
      payload,
    }).address;
    const token = encodeCashAddress({
      prefix: 'bitcoincash',
      type: 'p2pkhWithTokens',
      payload,
    }).address;
    const result = parseAddressList(
      `${plain}\n  ${token}  \n${plain.split(':')[1]}\nnot-an-address`,
    );
    expect(result.bytecodes).toEqual([MINE]);
    expect(result.invalid).toEqual(['not-an-address']);
  });
});

describe('walking a connected wallet', () => {
  it('collects used addresses on both branches and stops after twenty unused', async () => {
    const asked: string[] = [];
    const used = new Set([
      scriptHashOfBytecode(p2pkh(1)),
      scriptHashOfBytecode(p2pkh(16)),
    ]);
    const found = await walkWalletAddresses(
      (child, index) =>
        index > 60n ? undefined : pubkey(child * 100 + Number(index) + 1),
      {
        ...source({ tip: 1, unspent: false }),
        async getHistory(hash) {
          asked.push(hash);
          return used.has(hash) ? [{ tx_hash: '0'.repeat(64), height: 1 }] : [];
        },
      },
    );
    expect(found).toContain(p2pkh(1));
    expect(found).toContain(p2pkh(16));
    expect(asked.length).toBeLessThanOrEqual(100);
  });
});

describe('scanning for locks that can be refunded', () => {
  it('builds a refund once the refund height has passed, checked in the VM', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [root],
      bytecodes: [MINE],
      source: source({ tip: REFUND_HEIGHT + 1, unspent: true }),
    });
    expect(result.locks).toHaveLength(1);
    const lock = result.locks[0]!;
    expect(lock.state).toBe('refundable');
    expect(lock.swap.index).toBe(3);
    expect(lock.refund?.txHex.length).toBeGreaterThan(100);
  });

  it('says to wait before the refund height, and builds nothing', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [root],
      bytecodes: [MINE],
      source: source({ tip: REFUND_HEIGHT - 5, unspent: true }),
    });
    expect(result.locks[0]!.state).toBe('waiting');
    expect(result.locks[0]!.refund).toBeUndefined();
  });

  it('calls a lock with nothing left on it finished', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [root],
      bytecodes: [MINE],
      source: source({ tip: REFUND_HEIGHT + 1, unspent: false }),
    });
    expect(result.locks[0]!.state).toBe('finished');
  });

  for (const [answer, state] of [
    ['paid', 'paid'],
    ['unknown', 'unchecked'],
  ] as const) {
    it(`offers no refund when the solver lock reads ${answer}`, async () => {
      const asked: string[] = [];
      const result = await scanBchLocks({
        counterLock: async (hashLock) => {
          asked.push(hashLock);
          return answer;
        },
        roots: [root],
        bytecodes: [MINE],
        source: source({ tip: REFUND_HEIGHT + 1, unspent: true }),
      });
      expect(asked).toEqual([swapHashLockAt(root, 3)]);
      expect(result.locks[0]!.state).toBe(state);
      expect(result.locks[0]!.refund).toBeUndefined();
    });
  }

  it('says when the history was too long to read in full', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [root],
      bytecodes: [MINE],
      source: source({ tip: 1, unspent: false, history: 12 }),
      maxTransactions: 10,
    });
    expect(result.truncated).toBe(true);
  });

  it('lists an open lock without any key, with its amount and refund block', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [],
      bytecodes: [MINE],
      source: source({ tip: 10, unspent: true }),
    });
    expect(result.locks).toEqual([]);
    expect(result.unmatched).toHaveLength(1);
    expect(result.unmatched[0]!.terms.tokenAmount).toBe(500n);
    expect(result.unmatched[0]!.terms.refundHeight).toBe(REFUND_HEIGHT);
  });

  it('reports an open lock that another key does not match', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [deriveRecoveryRoot(`0x${'22'.repeat(65)}`)],
      bytecodes: [MINE],
      source: source({ tip: 10, unspent: true }),
    });
    expect(result.locks).toEqual([]);
    expect(result.unmatched).toHaveLength(1);
  });

  it('does not list a lock that was already spent', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [],
      bytecodes: [MINE],
      source: source({ tip: 10, unspent: false }),
    });
    expect(result.unmatched).toEqual([]);
  });

  it('finds the lock with whichever of two keys made it', async () => {
    const result = await scanBchLocks({
      counterLock: async () => 'not-paid' as const,
      roots: [deriveRecoveryRoot(`0x${'22'.repeat(65)}`), root],
      bytecodes: [MINE],
      source: source({ tip: REFUND_HEIGHT + 1, unspent: true }),
    });
    expect(result.locks).toHaveLength(1);
    expect(result.locks[0]!.state).toBe('refundable');
    expect(result.unmatched).toEqual([]);
  });
});

describe('a saved rescue key', () => {
  const key = `0x${'ab'.repeat(32)}`;

  it('is read from the key alone or from the whole downloaded file', () => {
    expect(parseRescueKey(`  ${key}\n`)).toBe(key);
    expect(
      parseRescueKey(
        `Ferry Rescue Key\n================\n${key}\n\nKeep this key safe.\n`,
      ),
    ).toBe(key);
    expect(parseRescueKey(key.slice(2).toUpperCase())).toBe(key);
  });

  it('refuses text with no key, a longer hex string, or two different keys', () => {
    expect(parseRescueKey('')).toBeNull();
    expect(parseRescueKey('hello')).toBeNull();
    expect(parseRescueKey(`${key}ff`)).toBeNull();
    expect(parseRescueKey(`${key} 0x${'cd'.repeat(32)}`)).toBeNull();
  });
});
