import { EVM_RECOVERY_KEY_TYPED_DATA } from '@ferry/core';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverTypedDataAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Eip1193 } from '../src/ports.js';
import {
  politeLockReader,
  refundCall,
  signRecoveryKey,
  swapState,
  walletRecoveryChains,
} from '../src/wallet.js';

const account = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
);

function fakeWallet(requests: unknown[] = []): Eip1193 {
  return {
    async request({ method, params }: { method: string; params?: unknown }) {
      requests.push({ method, params });
      if (method === 'eth_requestAccounts') return [account.address];
      if (method === 'eth_signTypedData_v4') {
        const [, json] = params as [string, string];
        const typed = JSON.parse(json);
        const types = { ...typed.types };
        delete types.EIP712Domain;
        return account.signTypedData({
          domain: typed.domain,
          types,
          primaryType: typed.primaryType,
          message: typed.message,
        });
      }
      throw new Error(`unexpected ${method}`);
    },
  } as Eip1193;
}

const swap = {
  index: 0,
  chainId: 8453,
  chainName: 'Base',
  lockId: `0x${'ab'.repeat(32)}`,
  hashLock: `0x${'cd'.repeat(32)}`,
  status: 'locked',
  htlcAddress: '0xfC28c2596C553353578a5a444d2316514009DAdF',
  evmDeadline: 2_000_000_000n,
} as const;

describe('wallet recovery in the standalone page', () => {
  it('signs the same message as the site, with no chain id', async () => {
    const requests: unknown[] = [];
    const { owner, signature } = await signRecoveryKey(fakeWallet(requests));
    expect(owner).toBe(account.address);
    const sent = JSON.parse(
      (requests[1] as { params: [string, string] }).params[1],
    );
    expect(sent.domain).toEqual({ name: 'Ferry', version: '1' });
    expect(sent.domain.chainId).toBeUndefined();
    expect(
      await recoverTypedDataAddress({
        ...EVM_RECOVERY_KEY_TYPED_DATA,
        signature,
      }),
    ).toBe(account.address);
  });

  it('scans every mainnet chain and includes both contract addresses', () => {
    const chains = walletRecoveryChains();
    expect(chains.length).toBeGreaterThanOrEqual(6);
    for (const chain of chains) {
      expect(chain.rpcUrls.length).toBeGreaterThan(0);
      expect(chain.htlcAddresses.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('builds a refund call to the contract and chain the lock was found on', () => {
    const call = refundCall({ ...swap });
    expect(call.to).toBe(swap.htlcAddress);
    expect(call.chainId).toBe(8453);
    expect(call.value).toBe(0n);
    expect(call.data.startsWith('0x')).toBe(true);
    expect(call.data).toContain('ab'.repeat(32));
  });

  it('says what can be done: wait, refund, or nothing', () => {
    const before = swapState({ ...swap }, 1_000_000_000);
    expect(before.kind).toBe('waiting');
    expect(before.label).toMatch(/^Refund after /);
    expect(swapState({ ...swap }, 2_000_000_000).kind).toBe('refundable');
    expect(swapState({ ...swap, status: 'refunded' }, 0).kind).toBe('done');
    expect(swapState({ ...swap, status: 'claimed' }, 0).label).toBe(
      'Already claimed',
    );
  });
});

describe('politeLockReader', () => {
  it('asks again when a chain is busy, then gives the answer', async () => {
    let calls = 0;
    const read = politeLockReader(async () => {
      calls += 1;
      if (calls < 3) throw new Error('busy');
      return { status: 'locked' as const };
    }, [1, 1, 1]);
    const input = {} as Parameters<typeof read>[0];
    await expect(read(input)).resolves.toEqual({ status: 'locked' });
    expect(calls).toBe(3);
  });

  it('gives up after the last retry and reports the error', async () => {
    const read = politeLockReader(async () => {
      throw new Error('down');
    }, [1, 1]);
    await expect(read({} as Parameters<typeof read>[0])).rejects.toThrow(
      'down',
    );
  });
});
