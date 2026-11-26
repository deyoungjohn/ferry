import { parseEvmChainConfig } from '@ferry/core';
import { ferryHtlcAbi } from '@ferry/htlc-evm/abi';
import { encodeAbiParameters, encodeEventTopics, sha256 } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { EvmChainAdapter } from '../src/index.js';

const HTLC = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x2222222222222222222222222222222222222222';
const SECRET = `0x${'ab'.repeat(32)}` as const;
const LOCK_ID = `0x${'cd'.repeat(32)}` as const;
const CLAIM_TX = `0x${'ef'.repeat(32)}` as const;

const claimedLog = {
  address: HTLC,
  topics: encodeEventTopics({
    abi: ferryHtlcAbi,
    eventName: 'Claimed',
    args: { id: LOCK_ID },
  }),
  data: encodeAbiParameters([{ type: 'bytes32' }], [SECRET]),
  blockNumber: 1_000n,
  blockHash: `0x${'01'.repeat(32)}`,
  transactionHash: CLAIM_TX,
  logIndex: 0,
  removed: false,
};

describe('a claim event that is not searchable yet', () => {
  it('is found on a later read, although the contract already showed the claim', async () => {
    // The contract says "claimed" at once; the node's log search catches up later.
    const getLogs = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(async ({ fromBlock, toBlock }) =>
        fromBlock <= 1_000n && toBlock >= 1_000n ? [claimedLog] : [],
      );
    const client = {
      getBlockNumber: async () => 1_000n,
      getLogs,
      readContract: async () => [
        TOKEN,
        '0x3333333333333333333333333333333333333333',
        '0x4444444444444444444444444444444444444444',
        5_000_000n,
        sha256(SECRET),
        2_000_000_000n,
        2,
      ],
    };
    const adapter = new EvmChainAdapter({
      config: parseEvmChainConfig({
        id: 'base',
        chainId: 8453,
        rpcUrls: ['http://127.0.0.1:1'],
        explorerUrl: 'https://basescan.org',
        htlcAddress: HTLC,
        nativeGas: 'ETH',
        finality: { fast: 2, safe: 'finalized' },
        assets: [{ symbol: 'USDC', decimals: 6, address: TOKEN, permit: true }],
        relayCostUsd: 0.02,
      }),
      client: client as never,
      deployBlock: 900n,
    });

    const first = await adapter.getLock(LOCK_ID);
    expect(first).toMatchObject({ status: 'claimed', secret: null });

    const second = await adapter.getLock(LOCK_ID);
    expect(second).toMatchObject({
      status: 'claimed',
      secret: SECRET,
      claimTx: { txId: CLAIM_TX },
    });
  });
});
