import { fallback, http, type Transport } from 'viem';

/** RPC calls made through these transports since the last read, keyed "host method". */
const callCounts = new Map<string, number>();

/** The calls counted since the last read, then starts a new count. */
export function takeRpcCallCounts(): Map<string, number> {
  const copy = new Map(callCounts);
  callCounts.clear();
  return copy;
}

function countRequest(url: string) {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // keep the raw string
  }
  return (request: Request) => {
    void request
      .clone()
      .json()
      .then((body: unknown) => {
        const calls = Array.isArray(body) ? body : [body];
        for (const call of calls) {
          const method = String((call as { method?: unknown })?.method ?? '?');
          const key = `${host} ${method}`;
          callCounts.set(key, (callCounts.get(key) ?? 0) + 1);
        }
      })
      .catch(() => undefined);
  };
}

/**
 * One transport over a chain's endpoints, in order. A failing or rate-limited endpoint (HTTP 429)
 * hands the request to the next one at once: no retries inside an endpoint, because viem's
 * default of three retries turned one rate-limited request into four. Every request is counted.
 */
export function rpcTransport(urls: readonly string[]): Transport {
  if (urls.length === 0) throw new Error('No RPC endpoint is configured');
  if (urls.length === 1)
    return http(urls[0], {
      retryCount: 1,
      onFetchRequest: countRequest(urls[0]!),
    });
  return fallback(
    urls.map((url) =>
      http(url, { retryCount: 0, onFetchRequest: countRequest(url) }),
    ),
    { retryCount: 1 },
  );
}
