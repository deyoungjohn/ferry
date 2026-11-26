import {
  deriveRecoveryRoot,
  EVM_RECOVERY_KEY_TYPED_DATA,
  evmLockId,
  swapHashLockAt,
  swapSecretAt,
  type Hex32,
} from '@ferry/core';
import type { LockReader } from '@ferry/recover-cli/wallet-scan';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverTypedDataAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Eip1193 } from '../src/ports.js';
import {
  claimCall,
  discoverWallets,
  politeLockReader,
  reverseState,
  scanWalletSwaps,
  SOLVER_EVM_ADDRESSES,
  refundCall,
  signRecoveryKey,
  solverLockState,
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

describe('reverse swaps: the solver locks for you, you claim', () => {
  const root = deriveRecoveryRoot(`0x${'11'.repeat(65)}`);
  const user = account.address;

  /** A fake chain: which (owner, hash lock) pairs exist and their state. */
  function chainWith(
    locks: { owner: string; index: number; status: 'locked' | 'claimed' }[],
  ) {
    const known = new Map(
      locks.map((l) => [
        evmLockId(l.owner, swapHashLockAt(root, l.index)),
        l.status,
      ]),
    );
    const reads: string[] = [];
    const readLock: LockReader = async ({ lockId }) => {
      reads.push(lockId);
      const status = known.get(lockId as Hex32);
      return status
        ? { status, evmDeadline: 2_000_000_000n }
        : { status: 'none' as const };
    };
    return { readLock, reads };
  }

  const chains = [
    {
      chainId: 8453,
      name: 'Base',
      rpcUrls: ['x'],
      htlcAddresses: [swap.htlcAddress],
    },
  ];

  it('finds the solver locks made for the wallet, and the wallet`s own locks', async () => {
    const { readLock } = chainWith([
      { owner: user, index: 0, status: 'locked' },
      { owner: SOLVER_EVM_ADDRESSES[0]!, index: 1, status: 'locked' },
    ]);
    const result = await scanWalletSwaps({
      root,
      owner: user,
      chains,
      readLock,
    });
    expect(result.forward.map((s) => s.index)).toEqual([0]);
    expect(result.reverse.map((s) => s.index)).toEqual([1]);
  });

  it('does not stop early when many swaps of the other kind come first', async () => {
    const forward = Array.from({ length: 30 }, (_, index) => ({
      owner: user,
      index,
      status: 'claimed' as const,
    }));
    const { readLock } = chainWith([
      ...forward,
      { owner: SOLVER_EVM_ADDRESSES[0]!, index: 30, status: 'locked' },
    ]);
    const result = await scanWalletSwaps({
      root,
      owner: user,
      chains,
      readLock,
    });
    expect(result.forward).toHaveLength(30);
    expect(result.reverse.map((s) => s.index)).toEqual([30]);
  });

  it('builds the claim with the secret for that index, and refuses a mismatch', () => {
    const found = {
      ...swap,
      index: 3,
      hashLock: swapHashLockAt(root, 3),
      lockId: evmLockId(SOLVER_EVM_ADDRESSES[0]!, swapHashLockAt(root, 3)),
    };
    const call = claimCall(found as never, root);
    expect(call.to).toBe(swap.htlcAddress);
    expect(call.data).toContain(swapSecretAt(root, 3).slice(2));
    expect(() =>
      claimCall({ ...found, hashLock: swapHashLockAt(root, 4) } as never, root),
    ).toThrow(/does not match/);
  });

  it('says what can be done with a solver lock', () => {
    expect(reverseState({ ...swap, status: 'locked' }, 0).kind).toBe(
      'claimable',
    );
    expect(reverseState({ ...swap, status: 'claimed' }, 0).kind).toBe('done');
    expect(reverseState({ ...swap, status: 'refunded' }, 0).label).toMatch(
      /taken back|refunded/i,
    );
  });
});

describe('choosing another wallet', () => {
  it('asks the wallet to show its account chooser when told to', async () => {
    const requests: { method: string }[] = [];
    const wallet = {
      async request(call: { method: string; params?: unknown }) {
        requests.push(call);
        if (
          call.method === 'wallet_requestPermissions' ||
          call.method === 'wallet_revokePermissions'
        )
          return null;
        return fakeWallet().request(call as never);
      },
    } as Eip1193;
    await signRecoveryKey(wallet, { chooseAccount: true });
    expect(requests.map((r) => r.method)).toEqual([
      'wallet_revokePermissions',
      'wallet_requestPermissions',
      'eth_requestAccounts',
      'eth_signTypedData_v4',
    ]);
  });

  it('does not ask for the chooser the first time', async () => {
    const requests: { method: string }[] = [];
    const base = fakeWallet();
    const wallet = {
      request: async (call: { method: string }) => {
        requests.push(call);
        return base.request(call as never);
      },
    } as Eip1193;
    await signRecoveryKey(wallet);
    expect(requests.map((r) => r.method)).not.toContain(
      'wallet_requestPermissions',
    );
    expect(requests.map((r) => r.method)).not.toContain(
      'wallet_revokePermissions',
    );
  });

  it('disconnects first, and carries on when the wallet cannot revoke or choose', async () => {
    const base = fakeWallet();
    const wallet = {
      request: async (call: { method: string }) => {
        if (
          call.method === 'wallet_requestPermissions' ||
          call.method === 'wallet_revokePermissions'
        )
          throw Object.assign(new Error('not supported'), { code: -32601 });
        return base.request(call as never);
      },
    } as Eip1193;
    const { owner } = await signRecoveryKey(wallet, { chooseAccount: true });
    expect(owner).toBe(account.address);
  });

  it('stops when the person closes the chooser', async () => {
    const wallet = {
      request: async () => {
        throw Object.assign(new Error('User rejected'), { code: 4001 });
      },
    } as Eip1193;
    await expect(
      signRecoveryKey(wallet, { chooseAccount: true }),
    ).rejects.toThrow(/rejected/i);
  });

  it('lists every wallet that announces itself, and falls back to the injected one', async () => {
    const announced = [
      { info: { uuid: '1', name: 'Alpha', icon: '', rdns: 'a' }, provider: {} },
      { info: { uuid: '2', name: 'Beta', icon: '', rdns: 'b' }, provider: {} },
      { info: { uuid: '1', name: 'Alpha', icon: '', rdns: 'a' }, provider: {} },
    ];
    const target = new EventTarget();
    target.addEventListener('eip6963:requestProvider', () => {
      for (const detail of announced)
        target.dispatchEvent(
          new CustomEvent('eip6963:announceProvider', { detail }),
        );
    });
    const found = await discoverWallets({ target, waitMs: 5 });
    expect(found.map((w) => w.name)).toEqual(['Alpha', 'Beta']);
    const empty = await discoverWallets({
      target: new EventTarget(),
      waitMs: 5,
      injected: {} as Eip1193,
    });
    expect(empty.map((w) => w.name)).toEqual(['Browser wallet']);
  });
});

describe('has the solver already paid this swap?', () => {
  const hashLock = `0x${'cd'.repeat(32)}` as const;
  const chains = [1, 2].map((chainId) => ({
    chainId,
    name: `chain ${chainId}`,
    rpcUrls: ['x'],
    htlcAddresses: [swap.htlcAddress],
  }));
  const reader =
    (byChain: Record<number, 'claimed' | 'locked' | 'none' | 'down'>) =>
    async ({ chain, lockId }: Parameters<LockReader>[0]) => {
      expect(lockId).toBe(evmLockId(SOLVER_EVM_ADDRESSES[0]!, hashLock));
      const status = byChain[chain.chainId]!;
      if (status === 'down') throw new Error('down');
      return { status };
    };

  it('is paid when any chain shows the solver lock claimed, even with another down', async () => {
    await expect(
      solverLockState(hashLock, chains, reader({ 1: 'down', 2: 'claimed' })),
    ).resolves.toBe('paid');
  });

  it('is not paid only when every chain answered and none is claimed', async () => {
    await expect(
      solverLockState(hashLock, chains, reader({ 1: 'none', 2: 'locked' })),
    ).resolves.toBe('not-paid');
  });

  it('is unknown when a chain could not be read', async () => {
    await expect(
      solverLockState(hashLock, chains, reader({ 1: 'none', 2: 'down' })),
    ).resolves.toBe('unknown');
  });
});
