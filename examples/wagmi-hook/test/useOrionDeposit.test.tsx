import { type ReactNode } from 'react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { type Address, getAddress, http } from 'viem';
import { mainnet } from 'viem/chains';
import { createConfig, WagmiProvider } from 'wagmi';
import { connect } from 'wagmi/actions';
import { mock } from 'wagmi/connectors';
import { decodeDistributionDepositLogs } from '@orionfinanceai/distribution-sdk/viem';
import {
  isSendCallsUnsupported,
  OrionPreflightError,
  useOrionDeposit,
} from '../src/useOrionDeposit';
import { distributorId, type Fork, getRouterAddress, HOLDER, startFork, vaultAbi } from './fork';
import { noBatchingConnector } from './providers';

const BENEFICIARY: Address = getAddress('0x00000000000000000000000000000000000b0b01');
const erc20Abi = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [{ type: 'address' }, { type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

// React Testing Library needs this flag outside of a test runner it recognises.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('isSendCallsUnsupported', () => {
  it('detects "method not supported" codes, also when wrapped', () => {
    expect(isSendCallsUnsupported(Object.assign(new Error('x'), { code: 4200 }))).toBe(true);
    expect(isSendCallsUnsupported(Object.assign(new Error('x'), { code: -32601 }))).toBe(true);
    expect(isSendCallsUnsupported(new Error('outer', { cause: { code: -32004 } }))).toBe(true);
  });
  it('does not fall back after a user rejection or an unrelated error', () => {
    expect(isSendCallsUnsupported(Object.assign(new Error('x'), { code: 4001 }))).toBe(false);
    expect(isSendCallsUnsupported(new Error('boom'))).toBe(false);
    expect(isSendCallsUnsupported(undefined)).toBe(false);
  });
});

describe('useOrionDeposit on a mainnet fork', () => {
  let fork: Fork;
  beforeAll(async () => {
    fork = await startFork();
  }, 120_000);
  afterAll(() => fork?.stop());

  const pending = (who: Address) =>
    fork.client.readContract({
      address: fork.vault,
      abi: vaultAbi,
      functionName: 'pendingDepositOf',
      args: [who],
    });

  async function setup(
    connector: ReturnType<typeof mock> | ReturnType<typeof noBatchingConnector>,
  ) {
    // wagmi's mock connector sends wallet requests to the chain's default RPC url, not to the
    // transport. Point that at the fork so no request can reach a live network.
    const chain = { ...mainnet, rpcUrls: { default: { http: [fork.rpc] } } } as typeof mainnet;
    const config = createConfig({
      chains: [chain],
      connectors: [connector],
      transports: { [mainnet.id]: http(fork.rpc) },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <WagmiProvider config={config} reconnectOnMount={false}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
        >
          {children}
        </QueryClientProvider>
      </WagmiProvider>
    );
    const rendered = renderHook(() => useOrionDeposit({ distributorId }), { wrapper });
    // Connect after mounting: the provider resets connections that exist before it mounts.
    await act(async () => {
      await connect(config, { connector: config.connectors[0]! });
    });
    await waitFor(() => expect(config.state.status).toBe('connected'));
    return rendered;
  }

  const allowance = () =>
    fork.client.readContract({
      address: fork.asset,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [HOLDER, getRouterAddress(1)],
    });

  it('sends one EIP-5792 batch when the wallet supports it', async () => {
    const { result } = await setup(mock({ accounts: [HOLDER] }));
    const before = await pending(HOLDER);
    let res: Awaited<ReturnType<typeof result.current.depositAsync>> | undefined;
    await act(async () => {
      res = await result.current.depositAsync({ vault: fork.vault, assets: fork.amount });
    });
    expect(res?.method).toBe('sendCalls');
    expect(res?.hashes).toHaveLength(2); // approve, deposit
    await waitFor(() => expect(result.current.status).toBe('success'));

    expect((await pending(HOLDER)) - before).toBe(fork.amount);
    expect(await allowance()).toBe(0n); // exact approval, fully consumed

    const receipt = await fork.client.getTransactionReceipt({ hash: res!.hashes.at(-1)! });
    expect(decodeDistributionDepositLogs(receipt.logs, { router: getRouterAddress(1) })).toEqual([
      {
        distributorId,
        vault: fork.vault,
        beneficiary: HOLDER,
        payer: HOLDER,
        assets: fork.amount,
      },
    ]);
  }, 60_000);

  it('falls back to approve then deposit when the wallet has no batching', async () => {
    const { result } = await setup(noBatchingConnector(fork.rpc));
    const before = await pending(HOLDER);
    let res: Awaited<ReturnType<typeof result.current.depositAsync>> | undefined;
    await act(async () => {
      res = await result.current.depositAsync({ vault: fork.vault, assets: fork.amount });
    });
    expect(res?.method).toBe('sequential');
    expect(res?.hashes).toHaveLength(2);
    expect((await pending(HOLDER)) - before).toBe(fork.amount);
    expect(await allowance()).toBe(0n);
  }, 60_000);

  it('queues the deposit for a different beneficiary; the payer stays the connected account', async () => {
    const { result } = await setup(mock({ accounts: [HOLDER] }));
    const payerBefore = await pending(HOLDER);
    expect(await pending(BENEFICIARY)).toBe(0n);
    let res: Awaited<ReturnType<typeof result.current.depositAsync>> | undefined;
    await act(async () => {
      res = await result.current.depositAsync({
        vault: fork.vault,
        assets: fork.amount,
        beneficiary: BENEFICIARY,
      });
    });
    expect(await pending(BENEFICIARY)).toBe(fork.amount);
    expect(await pending(HOLDER)).toBe(payerBefore);
    const receipt = await fork.client.getTransactionReceipt({ hash: res!.hashes.at(-1)! });
    expect(
      decodeDistributionDepositLogs(receipt.logs, { router: getRouterAddress(1) })[0],
    ).toMatchObject({
      beneficiary: BENEFICIARY,
      payer: HOLDER,
    });
  }, 60_000);

  it('rejects before sending anything when preflight fails', async () => {
    const { result } = await setup(mock({ accounts: [HOLDER] }));
    const nonce = await fork.client.getTransactionCount({ address: HOLDER });
    let caught: unknown;
    await act(async () => {
      // HOLDER is not a registered Orion vault.
      caught = await result.current
        .depositAsync({ vault: HOLDER, assets: fork.amount })
        .catch((e) => e);
    });
    expect(caught).toBeInstanceOf(OrionPreflightError);
    expect((caught as OrionPreflightError).issues).toContainEqual({
      code: 'VAULT_NOT_REGISTERED',
      party: 'vault',
    });
    expect(await fork.client.getTransactionCount({ address: HOLDER })).toBe(nonce);
  }, 60_000);
});
