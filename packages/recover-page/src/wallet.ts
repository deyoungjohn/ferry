import {
  listDeployedContracts,
  loadChainConfig,
  PREDICTED_FERRY_HTLC_ADDRESS,
  PREVIOUS_FERRY_HTLC_ADDRESS,
} from '@ferry/chain-config/browser';
import {
  EVM_RECOVERY_KEY_TYPED_DATA,
  type Hex32,
  type LockChainStatus,
} from '@ferry/core';
import { ferryHtlcAbi } from '@ferry/htlc-evm/abi';
import {
  type LockReader,
  type WalletChain,
  type WalletEvmSwap,
} from '@ferry/recover-cli/wallet-scan';
import {
  createPublicClient,
  encodeFunctionData,
  http,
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
): Promise<{ owner: `0x${string}`; signature: `0x${string}` }> {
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
