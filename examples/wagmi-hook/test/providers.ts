import { type EIP1193Provider, getAddress } from 'viem';
import { injected } from 'wagmi/connectors';
import { HOLDER } from './fork';

/**
 * A minimal EIP-1193 wallet for tests: HOLDER is its only account, signing is delegated to the
 * anvil fork (HOLDER is impersonated there), and `wallet_sendCalls` is rejected the way a wallet
 * without EIP-5792 support rejects it. It stands in for such a wallet; it is not a real one.
 */
export function noBatchingConnector(rpc: string) {
  const provider = {
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts')
        return [getAddress(HOLDER)];
      if (method === 'wallet_sendCalls' || method === 'wallet_getCapabilities') {
        throw Object.assign(new Error(`The method "${method}" is not supported`), { code: 4200 });
      }
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const json = (await res.json()) as {
        result?: unknown;
        error?: { message: string; code: number };
      };
      if (json.error) throw Object.assign(new Error(json.error.message), { code: json.error.code });
      return json.result;
    },
    on() {},
    removeListener() {},
  } as unknown as EIP1193Provider;
  return injected({ target: () => ({ id: 'noBatching', name: 'No batching wallet', provider }) });
}
