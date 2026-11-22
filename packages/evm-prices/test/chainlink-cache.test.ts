import { describe, expect, it } from 'vitest';
import type { PublicClient } from 'viem';
import {
  CHAINLINK_ROUND_CACHE_MS,
  viemChainlinkReader,
} from '../src/chainlink.js';

describe('Chainlink reader cache', () => {
  it('reads decimals once and a round at most once per cache window', async () => {
    const calls: string[] = [];
    const client = {
      readContract: async ({ functionName }: { functionName: string }) => {
        calls.push(functionName);
        return functionName === 'decimals' ? 8 : [1n, 100_000_000n, 1n, 1n, 1n];
      },
    } as unknown as PublicClient;
    let now = 1_000_000;
    const reader = viemChainlinkReader(client, () => now);
    const feed = '0x0000000000000000000000000000000000000001';
    await reader.decimals(feed);
    await reader.decimals(feed);
    await reader.latestRoundData(feed);
    await reader.latestRoundData(feed);
    expect(calls).toEqual(['decimals', 'latestRoundData']);
    now += CHAINLINK_ROUND_CACHE_MS + 1;
    await reader.latestRoundData(feed);
    expect(calls).toEqual(['decimals', 'latestRoundData', 'latestRoundData']);
  });
});
