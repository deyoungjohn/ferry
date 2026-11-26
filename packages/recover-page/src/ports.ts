import { binToHex, hexToBin, sha256 } from '@bitauth/libauth';
import {
  PREDICTED_FERRY_HTLC_ADDRESS,
  PREVIOUS_FERRY_HTLC_ADDRESS,
} from '@ferry/chain-config/browser';
import {
  evmLockId,
  type LockChainStatus,
  type RecoveryFile,
} from '@ferry/core';
import {
  FulcrumClient,
  deriveHtlcAddresses,
  deriveLegacyHtlcAddresses,
  encodeHtlcParameters,
  type HtlcUtxo,
} from '@ferry/htlc-bch';
import { ferryHtlcAbi } from '@ferry/htlc-evm/abi';
import { createPublicClient, http, parseAbiItem, type Address } from 'viem';
import type { BchReading, EvmReading, RecoveryPorts } from './logic.js';

/** Public servers, tried in order. The two Bitcoin Cash mainnet hosts are independent operators. */
export const FULCRUM_URLS = {
  mainnet: [
    'wss://bch.imaginary.cash:50004',
    'wss://blackie.c3-soft.com:50004',
  ],
  chipnet: ['wss://chipnet.imaginary.cash:50004'],
} as const;

const STATE_MAP: Record<number, LockChainStatus> = {
  0: 'none',
  1: 'locked',
  2: 'claimed',
  3: 'refunded',
};

function scriptHashOf(lockingBytecodeHex: string): string {
  const bytes = hexToBin(lockingBytecodeHex.replace(/^0x/, ''));
  return binToHex(sha256.hash(bytes).reverse());
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface PortOptions {
  /** Public RPC endpoints per EVM chain id, embedded when the page is built. */
  readonly rpcUrls: Readonly<Record<number, readonly string[]>>;
  /** Overrides, typed by the user. */
  readonly rpcOverride?: string | undefined;
  readonly fulcrumOverride?: string | undefined;
}

export function createBrowserPorts(options: PortOptions): RecoveryPorts {
  return {
    async readEvm(file: RecoveryFile): Promise<EvmReading> {
      const chainId = file.contracts.evm.chainId;
      const urls = options.rpcOverride
        ? [options.rpcOverride]
        : (options.rpcUrls[chainId] ?? []);
      if (urls.length === 0) {
        throw new Error(
          `No public endpoint is known for chain ${chainId}. Type one in "EVM endpoint".`,
        );
      }
      const lockId =
        file.contracts.evm.lockId ??
        evmLockId(
          file.terms.direction === 'EVM_TO_BCH'
            ? file.terms.userEvmAddress
            : file.terms.solverEvmAddress,
          file.hashLock,
        );
      const candidates: Address[] = [
        ...(file.contracts.evm.htlcAddress
          ? [file.contracts.evm.htlcAddress as Address]
          : []),
        PREDICTED_FERRY_HTLC_ADDRESS as Address,
        PREVIOUS_FERRY_HTLC_ADDRESS as Address,
      ].filter(
        (addr, idx, arr) =>
          arr.findIndex((a) => a.toLowerCase() === addr.toLowerCase()) === idx,
      );

      const failures: string[] = [];
      for (const url of urls) {
        try {
          const client = createPublicClient({
            transport: http(url, { timeout: 15_000 }),
            cacheTime: 0,
          });
          const block = await client.getBlock({ blockTag: 'latest' });
          let foundStatus: LockChainStatus = 'none';
          let activeAddress: Address =
            (file.contracts.evm.htlcAddress as Address) ?? candidates[0]!;

          for (const addr of candidates) {
            try {
              const tuple = await client.readContract({
                address: addr,
                abi: ferryHtlcAbi,
                functionName: 'locks',
                args: [lockId],
              });
              const st = STATE_MAP[Number(tuple[6])] ?? 'none';
              if (st !== 'none') {
                foundStatus = st;
                activeAddress = addr;
                break;
              }
            } catch {
              // ignore failure for candidate
            }
          }

          if (
            activeAddress &&
            activeAddress.toLowerCase() !==
              file.contracts.evm.htlcAddress?.toLowerCase()
          ) {
            file.contracts.evm.htlcAddress = activeAddress;
          }

          let refundTx: string | undefined;
          let refundKind: 'release' | 'keeper' | 'user' | undefined;

          if (foundStatus === 'refunded') {
            try {
              const logs = await client.getLogs({
                address: activeAddress,
                event: parseAbiItem('event Refunded(bytes32 indexed id)'),
                args: { id: lockId },
                fromBlock: 'earliest',
              });
              const firstLog = logs[0];
              if (firstLog?.transactionHash) {
                refundTx = firstLog.transactionHash;
                const tx = await client.getTransaction({
                  hash: firstLog.transactionHash,
                });
                const isRelease =
                  tx.input.startsWith('0x67d42a8b') ||
                  tx.from.toLowerCase() ===
                    file.terms.solverEvmAddress.toLowerCase();
                const isKeeper =
                  !isRelease &&
                  tx.from.toLowerCase() !==
                    file.terms.userEvmAddress.toLowerCase();
                refundKind = isRelease
                  ? 'release'
                  : isKeeper
                    ? 'keeper'
                    : 'user';
              }
            } catch {
              // ignore log error
            }
          }

          return {
            nowSeconds: Number(block.timestamp),
            lockStatus: foundStatus,
            ...(refundTx ? { refundTx, refundKind } : {}),
          };
        } catch (error) {
          failures.push(`${url}: ${messageOf(error)}`);
        }
      }
      throw new Error(`No EVM endpoint answered. ${failures.join('; ')}`);
    },

    async readBch(file: RecoveryFile): Promise<BchReading> {
      const urls = options.fulcrumOverride
        ? [options.fulcrumOverride]
        : FULCRUM_URLS[file.contracts.bch.network];
      let scriptHash = scriptHashOf(file.contracts.bch.lockingBytecode);
      let lockingBytecodeToUse = file.contracts.bch.lockingBytecode;
      const failures: string[] = [];
      for (const url of urls) {
        const client = new FulcrumClient(url, { timeoutMs: 15_000 });
        try {
          await client.connect();
          const tipHeight = await client.getTipHeight();
          let rows = await client.listUnspent(scriptHash, 'include_tokens');

          // If no unspent UTXO found, check alternate covenant (current vs legacy)
          if (rows.length === 0) {
            try {
              const canonicalParams = encodeHtlcParameters(file.terms);
              const legacyAddrs = deriveLegacyHtlcAddresses(
                canonicalParams,
                file.contracts.bch.network,
              );
              const legacyScriptHash = scriptHashOf(
                binToHex(legacyAddrs.lockingBytecode),
              );
              const currentAddrs = deriveHtlcAddresses(
                canonicalParams,
                file.contracts.bch.network,
              );
              const currentScriptHash = scriptHashOf(
                binToHex(currentAddrs.lockingBytecode),
              );

              const alternateScriptHash =
                scriptHash === currentScriptHash
                  ? legacyScriptHash
                  : currentScriptHash;
              const alternateLockingBytecode = (
                scriptHash === currentScriptHash
                  ? `0x${binToHex(legacyAddrs.lockingBytecode)}`
                  : `0x${binToHex(currentAddrs.lockingBytecode)}`
              ) as `0x${string}`;

              if (alternateScriptHash !== scriptHash) {
                const altRows = await client.listUnspent(
                  alternateScriptHash,
                  'include_tokens',
                );
                if (altRows.length > 0) {
                  rows = altRows;
                  scriptHash = alternateScriptHash;
                  lockingBytecodeToUse = alternateLockingBytecode;
                }
              }
            } catch {
              // ignore derivation failure
            }
          }

          let refundTx: string | undefined;
          let refundKind: 'release' | 'refund' | undefined;
          if (rows.length === 0 && file.terms.direction === 'BCH_TO_EVM') {
            try {
              const history = await client.getHistory(scriptHash);
              if (history.length >= 2) {
                const last = history[history.length - 1];
                if (last) {
                  refundTx = last.tx_hash;
                  refundKind = 'release';
                }
              }
            } catch {
              // ignore history probe error
            }
          }

          const utxos: HtlcUtxo[] = rows.map((row) => ({
            txid: row.tx_hash,
            vout: row.tx_pos,
            satoshis: BigInt(row.value),
            lockingBytecode: lockingBytecodeToUse,
          }));
          return {
            tipHeight,
            utxos,
            ...(refundTx ? { refundTx, refundKind } : {}),
          };
        } catch (error) {
          failures.push(`${url}: ${messageOf(error)}`);
        } finally {
          client.close();
        }
      }
      throw new Error(
        `No Bitcoin Cash server answered. ${failures.join('; ')}`,
      );
    },
  };
}

/** Send a transaction through a browser wallet (MetaMask and similar). Anyone may submit it. */
export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export async function sendWithWallet(
  provider: Eip1193,
  call: { to: string; data: string; value: bigint; chainId: number },
): Promise<string> {
  const accounts = (await provider.request({
    method: 'eth_requestAccounts',
  })) as string[];
  const from = accounts[0];
  if (!from) throw new Error('The wallet did not share an account.');
  const hexChain = `0x${call.chainId.toString(16)}`;
  try {
    await provider.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: hexChain }],
    });
  } catch (error) {
    throw new Error(
      `Switch your wallet to chain ${call.chainId} and try again. ${messageOf(error)}`,
      { cause: error },
    );
  }
  return (await provider.request({
    method: 'eth_sendTransaction',
    params: [
      {
        from,
        to: call.to,
        data: call.data,
        value: `0x${call.value.toString(16)}`,
      },
    ],
  })) as string;
}

/**
 * Send a signed Bitcoin Cash transaction. Servers are tried only until one CONNECTS; after the
 * transaction has gone out on one server it is never repeated on another.
 */
export async function broadcastBch(
  file: RecoveryFile,
  txHex: string,
  fulcrumOverride?: string,
): Promise<string> {
  return broadcastBchTx(file.contracts.bch.network, txHex, fulcrumOverride);
}

export async function broadcastBchTx(
  network: keyof typeof FULCRUM_URLS,
  txHex: string,
  fulcrumOverride?: string,
): Promise<string> {
  const urls = fulcrumOverride ? [fulcrumOverride] : FULCRUM_URLS[network];
  const failures: string[] = [];
  for (const url of urls) {
    const client = new FulcrumClient(url, { timeoutMs: 15_000 });
    try {
      await client.connect();
    } catch (error) {
      failures.push(`${url}: ${messageOf(error)}`);
      client.close();
      continue;
    }
    try {
      return await client.broadcast(txHex);
    } finally {
      client.close();
    }
  }
  throw new Error(
    `No Bitcoin Cash server answered. Nothing was sent. ${failures.join('; ')}`,
  );
}
