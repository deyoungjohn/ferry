import {
  listDeployedContracts,
  loadChainConfig,
  PREDICTED_FERRY_HTLC_ADDRESS,
  PREVIOUS_FERRY_HTLC_ADDRESS,
} from '@ferry/chain-config/browser';
import {
  EVM_RECOVERY_KEY_TYPED_DATA,
  RECOVERY_SCAN_GAP,
  swapSecretAt,
  swapHashLockAt,
  evmLockId,
  type Hex32,
  type LockChainStatus,
} from '@ferry/core';
import { ferryHtlcAbi } from '@ferry/htlc-evm/abi';
import {
  scanEvmRoot,
  type LockReader,
  type WalletChain,
  type WalletEvmSwap,
} from '@ferry/recover-cli/wallet-scan';
import {
  createPublicClient,
  encodeFunctionData,
  http,
  sha256,
  type Address,
} from 'viem';
import chainsData from '../../chain-config/src/data/chains.json';
import type { Eip1193 } from './ports.js';

/**
 * Extra free endpoints that answer contract reads from a web page, tried after the recorded ones.
 * Ethereum's recorded list has only one server that allows reads from a page; the other refuses
 * them. These are added for the scan only.
 */
const EXTRA_RPC_URLS: Record<number, readonly string[]> = {
  1: ['https://eth.drpc.org'],
};

/** Every mainnet chain with the contract addresses a Ferry swap may have used there. */
export function walletRecoveryChains(): WalletChain[] {
  const deployed = listDeployedContracts(chainsData);
  return loadChainConfig({ data: chainsData, network: 'mainnet' }).facts.map(
    (chain) => ({
      chainId: chain.chainId,
      name: chain.name,
      rpcUrls: [
        ...chain.rpcUrls,
        ...(EXTRA_RPC_URLS[chain.chainId] ?? []).filter(
          (url) => !chain.rpcUrls.includes(url),
        ),
      ],
      htlcAddresses: [
        PREDICTED_FERRY_HTLC_ADDRESS,
        PREVIOUS_FERRY_HTLC_ADDRESS,
        ...deployed
          .filter((item) => item.chain === chain.id)
          .map((item) => item.address),
      ].filter(
        (address, index, all) =>
          all.findIndex(
            (other) => other.toLowerCase() === address.toLowerCase(),
          ) === index,
      ),
    }),
  );
}

/**
 * Ask the browser wallet to sign the fixed recovery message. It has no chain id on purpose, so it
 * is the same on every chain, and signing it cannot move funds.
 */
export async function signRecoveryKey(
  provider: Eip1193,
  options: { chooseAccount?: boolean } = {},
): Promise<{ owner: `0x${string}`; signature: `0x${string}` }> {
  if (options.chooseAccount) {
    // A wallet that is already connected hands back its account without asking. So this first
    // takes this page's permission away (a real disconnect), then asks for it again with the
    // wallet's own account chooser. Wallets without these calls keep their current account. A wallet without the call carries on with its current account;
    // closing the chooser stops here.
    try {
      await provider.request({
        method: 'wallet_revokePermissions',
        params: [{ eth_accounts: {} }],
      });
    } catch {
      // Not every wallet can revoke; the next call still asks.
    }
    try {
      await provider.request({
        method: 'wallet_requestPermissions',
        params: [{ eth_accounts: {} }],
      });
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === 4001 || /reject|denied|cancel/i.test(String(error)))
        throw error;
    }
  }
  const accounts = (await provider.request({
    method: 'eth_requestAccounts',
  })) as string[];
  const owner = accounts[0];
  if (!owner) throw new Error('The wallet did not share an account.');
  const typed = EVM_RECOVERY_KEY_TYPED_DATA;
  const signature = (await provider.request({
    method: 'eth_signTypedData_v4',
    params: [
      owner,
      JSON.stringify({
        domain: typed.domain,
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
          ],
          ...typed.types,
        },
        primaryType: typed.primaryType,
        message: typed.message,
      }),
    ],
  })) as `0x${string}`;
  return { owner: owner as `0x${string}`, signature };
}

/** The refund transaction for a lock found by the scan. Anyone may send it. */
export function refundCall(swap: WalletEvmSwap) {
  return {
    to: swap.htlcAddress,
    data: encodeFunctionData({
      abi: ferryHtlcAbi,
      functionName: 'refund',
      args: [swap.lockId],
    }),
    value: 0n,
    chainId: swap.chainId,
  };
}

export type SwapState =
  | { kind: 'done'; label: string }
  | { kind: 'refundable'; label: string }
  | { kind: 'waiting'; label: string };

/** What the person can do with a found lock, in the words the Ferry site uses. */
export function swapState(swap: WalletEvmSwap, nowSeconds: number): SwapState {
  if (swap.status === 'refunded')
    return { kind: 'done', label: 'Already refunded' };
  if (swap.status === 'claimed')
    return { kind: 'done', label: 'Already claimed' };
  if (swap.evmDeadline === null) return { kind: 'waiting', label: 'Locked' };
  return BigInt(nowSeconds) >= swap.evmDeadline
    ? { kind: 'refundable', label: 'Refund is available' }
    : {
        kind: 'waiting',
        label: `Refund after ${new Date(Number(swap.evmDeadline) * 1000).toUTCString()}`,
      };
}

/** Indexes read at once. The scan reads every chain for each, so a few are enough. */
export const SCAN_CONCURRENCY = 6;

const STATE_MAP: Record<number, LockChainStatus> = {
  0: 'none',
  1: 'locked',
  2: 'claimed',
  3: 'refunded',
};

const clients = new Map<string, ReturnType<typeof createPublicClient>>();

/** One client per endpoint. Reads made in the same moment travel in one request. */
function clientFor(url: string) {
  let client = clients.get(url);
  if (!client) {
    client = createPublicClient({
      transport: http(url, {
        batch: { batchSize: 24, wait: 30 },
        timeout: 10_000,
        retryCount: 0,
      }),
      cacheTime: 0,
    });
    clients.set(url, client);
  }
  return client;
}

/**
 * Reads a lock like the command-line scan does, but batches the reads made together into one
 * request. Free public servers limit requests, not reads, and a scan makes hundreds of them.
 */
export const batchedLockReader: LockReader = async (input) => {
  const failures: string[] = [];
  for (const url of input.chain.rpcUrls) {
    try {
      const tuple = (await clientFor(url).readContract({
        address: input.htlcAddress as Address,
        abi: ferryHtlcAbi,
        functionName: 'locks',
        args: [input.lockId as Hex32],
      })) as readonly unknown[];
      const deadline = tuple[5];
      return {
        status: STATE_MAP[Number(tuple[6])] ?? 'none',
        ...(typeof deadline === 'bigint' ? { evmDeadline: deadline } : {}),
      };
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(
    `No EVM endpoint answered for ${input.chain.name}. ${failures.join('; ')}`,
  );
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The lock reader, gentler on free public servers: when every endpoint of a chain refuses or is
 * busy, wait and ask again before giving the chain up. Free servers answer a burst of reads with
 * errors that look like cross-origin failures in a browser.
 */
export function politeLockReader(
  read: LockReader = batchedLockReader,
  delaysMs: readonly number[] = [800, 2_000, 4_000],
): LockReader {
  return async (input) => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
      try {
        return await read(input);
      } catch (error) {
        lastError = error;
        if (attempt < delaysMs.length) await sleep(delaysMs[attempt]!);
      }
    }
    throw lastError;
  };
}

/**
 * The address the Ferry solver locks from on every chain. A swap out of Bitcoin Cash is paid by a
 * lock made from this address to the person's wallet, claimable with that swap's secret.
 */
export const SOLVER_EVM_ADDRESSES: readonly Address[] = [
  '0xD372Bf9fbE4188F041Bca5d77c7871A22CF17a5a',
];

export interface WalletSwapScan {
  /** Locks the wallet made itself: refundable after their deadline. */
  forward: WalletEvmSwap[];
  /** Locks the solver made for the wallet: claimable with the swap's secret. */
  reverse: WalletEvmSwap[];
  errors: { chain: string; message: string }[];
}

/**
 * Both kinds of swap under one recovery key. Each kind is scanned until twenty indexes in a row
 * hold nothing, but the other kind's swaps use up indexes too, so a scan reaches at least twenty
 * past the last swap the other one found.
 */
export async function scanWalletSwaps(input: {
  root: Hex32;
  owner: Address;
  chains: readonly WalletChain[];
  readLock?: LockReader;
  concurrency?: number;
  onProgress?: (progress: { scanned: number; found: number }) => void;
}): Promise<WalletSwapScan> {
  const base = {
    root: input.root,
    chains: input.chains,
    ...(input.readLock ? { readLock: input.readLock } : {}),
    ...(input.concurrency ? { concurrency: input.concurrency } : {}),
  };
  const last = (swaps: readonly WalletEvmSwap[]) =>
    swaps.reduce((max, swap) => Math.max(max, swap.index), -1);
  const errors: { chain: string; message: string }[] = [];
  const addErrors = (items: { chain: string; message: string }[]) => {
    for (const item of items)
      if (!errors.some((known) => known.chain === item.chain))
        errors.push(item);
  };
  let found = 0;
  const onProgress = (progress: { scanned: number; found: number }) =>
    input.onProgress?.({
      scanned: progress.scanned,
      found: found + progress.found,
    });

  let forward = await scanEvmRoot({
    ...base,
    owner: input.owner,
    gap: RECOVERY_SCAN_GAP,
    onProgress,
  });
  found = forward.swaps.length;
  const reverseSwaps: WalletEvmSwap[] = [];
  const seen = new Set<string>();
  const solverScan = async (gap: number) => {
    for (const solver of SOLVER_EVM_ADDRESSES) {
      const result = await scanEvmRoot({
        ...base,
        owner: solver,
        gap,
        onProgress,
      });
      addErrors(result.errors);
      for (const swap of result.swaps) {
        const key = `${swap.chainId}-${swap.htlcAddress}-${swap.lockId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        reverseSwaps.push(swap);
      }
    }
  };
  await solverScan(
    Math.max(RECOVERY_SCAN_GAP, last(forward.swaps) + 1 + RECOVERY_SCAN_GAP),
  );
  found += reverseSwaps.length;
  // The wallet's own scan may have stopped before a run of the solver's swaps ended.
  const reverseLast = last(reverseSwaps);
  if (reverseLast > last(forward.swaps) + RECOVERY_SCAN_GAP) {
    forward = await scanEvmRoot({
      ...base,
      owner: input.owner,
      gap: reverseLast + 1 + RECOVERY_SCAN_GAP,
      onProgress,
    });
  }
  addErrors(forward.errors);
  return { forward: forward.swaps, reverse: reverseSwaps, errors };
}

/** The claim for a solver lock: its secret is the wallet's own, rebuilt from the recovery key. */
export function claimCall(swap: WalletEvmSwap, root: Hex32) {
  const secret = swapSecretAt(root, swap.index);
  if (
    sha256(secret).toLowerCase() !== swap.hashLock.toLowerCase() ||
    swapHashLockAt(root, swap.index).toLowerCase() !==
      swap.hashLock.toLowerCase()
  ) {
    throw new Error(
      'The secret for this swap does not match its lock. Do not send this claim.',
    );
  }
  return {
    to: swap.htlcAddress,
    data: encodeFunctionData({
      abi: ferryHtlcAbi,
      functionName: 'claim',
      args: [swap.lockId, secret],
    }),
    value: 0n,
    chainId: swap.chainId,
  };
}

export type ReverseState =
  { kind: 'done'; label: string } | { kind: 'claimable'; label: string };

/** What can be done with a lock the solver made for the wallet. */
export function reverseState(
  swap: WalletEvmSwap,
  nowSeconds: number,
): ReverseState {
  if (swap.status === 'claimed')
    return { kind: 'done', label: 'Already claimed' };
  if (swap.status === 'refunded')
    return { kind: 'done', label: 'The solver took it back (refunded)' };
  if (swap.status === 'none') return { kind: 'done', label: 'No lock found' };
  const late =
    swap.evmDeadline !== null && BigInt(nowSeconds) >= swap.evmDeadline;
  return {
    kind: 'claimable',
    label: late
      ? 'Claim is available now, before the solver takes it back'
      : 'Claim is available',
  };
}

export interface FoundWallet {
  name: string;
  provider: Eip1193;
}

/**
 * Every browser wallet that announces itself (EIP-6963), so the person can choose between several
 * installed wallets; the single injected one when none announces.
 */
export async function discoverWallets(
  options: {
    target?: EventTarget;
    waitMs?: number;
    injected?: Eip1193 | undefined;
  } = {},
): Promise<FoundWallet[]> {
  const target = options.target ?? window;
  const found = new Map<string, FoundWallet>();
  const onAnnounce = (event: Event) => {
    const detail = (event as CustomEvent).detail as
      | { info?: { uuid?: string; name?: string }; provider?: Eip1193 }
      | undefined;
    if (!detail?.provider || !detail.info?.name) return;
    const key = detail.info.uuid ?? detail.info.name;
    if (!found.has(key))
      found.set(key, { name: detail.info.name, provider: detail.provider });
  };
  target.addEventListener('eip6963:announceProvider', onAnnounce);
  target.dispatchEvent(new Event('eip6963:requestProvider'));
  await sleep(options.waitMs ?? 250);
  target.removeEventListener('eip6963:announceProvider', onAnnounce);
  if (found.size > 0) return [...found.values()];
  const injected =
    options.injected ??
    (typeof window === 'undefined'
      ? undefined
      : (window as unknown as { ethereum?: Eip1193 }).ethereum);
  return injected ? [{ name: 'Browser wallet', provider: injected }] : [];
}

export type CounterLockState = 'paid' | 'not-paid' | 'unknown';

/**
 * For a swap out of Bitcoin Cash: whether the solver's lock for this hash lock was claimed, which
 * means the person was paid. "Not paid" is only said when every chain answered.
 */
export async function solverLockState(
  hashLock: Hex32,
  chains: readonly WalletChain[],
  read: LockReader,
): Promise<CounterLockState> {
  const reads = SOLVER_EVM_ADDRESSES.flatMap((solver) =>
    chains.flatMap((chain) =>
      chain.htlcAddresses.map((htlcAddress) =>
        read({
          chain,
          htlcAddress: htlcAddress as Address,
          lockId: evmLockId(solver, hashLock) as Hex32,
        }),
      ),
    ),
  );
  const results = await Promise.allSettled(reads);
  if (
    results.some(
      (r) => r.status === 'fulfilled' && r.value?.status === 'claimed',
    )
  )
    return 'paid';
  return results.some((r) => r.status === 'rejected') ? 'unknown' : 'not-paid';
}
