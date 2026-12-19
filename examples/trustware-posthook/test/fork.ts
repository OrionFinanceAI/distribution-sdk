// Starts a local anvil fork of Ethereum mainnet from MAINNET_RPC_URL and prepares a funded,
// impersonated account plus a vault that accepts deposits. Nothing here touches a real network
// except read-only fork requests to MAINNET_RPC_URL. The URL is never written to disk.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  type Address,
  createPublicClient,
  createTestClient,
  http,
  parseAbi,
  type PublicClient,
} from 'viem';
import { mainnet } from 'viem/chains';
import {
  distributorIdFromString,
  getRouterAddress,
  orionDistributionActions,
} from '@orionfinanceai/distribution-sdk/viem';

/** A mainnet account with a large balance of the vault asset; impersonated on the fork only. */
export const HOLDER: Address = '0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341';
export const distributorId = distributorIdFromString('example-app');

export const vaultAbi = parseAbi([
  'function pendingDepositOf(address) view returns (uint256)',
  'function cancelDepositRequest(uint256 amount)',
]);
const configAbi = parseAbi(['function getAllOrionVaults(uint8) view returns (address[])']);

export interface Fork {
  rpc: string;
  client: PublicClient;
  vault: Address;
  asset: Address;
  amount: bigint;
  stop: () => void;
}

export async function startFork(): Promise<Fork> {
  const forkUrl = process.env.MAINNET_RPC_URL;
  if (!forkUrl) throw new Error('Set MAINNET_RPC_URL to a mainnet RPC endpoint to fork from');

  const port = 20_000 + Math.floor(Math.random() * 10_000);
  const rpc = `http://127.0.0.1:${port}`;
  const anvil: ChildProcess = spawn(
    'anvil',
    ['--fork-url', forkUrl, '--port', String(port), '--silent'],
    {
      stdio: 'ignore',
    },
  );
  const client = createPublicClient({ chain: mainnet, transport: http(rpc) });
  for (let i = 0; ; i++) {
    try {
      await client.getChainId();
      break;
    } catch (e) {
      if (anvil.exitCode !== null || anvil.pid === undefined) {
        throw new Error('anvil is not running (is Foundry installed and on PATH?)');
      }
      if (i > 60) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  const admin = createTestClient({ mode: 'anvil', chain: mainnet, transport: http(rpc) });
  await admin.impersonateAccount({ address: HOLDER });
  await admin.setBalance({ address: HOLDER, value: 10n ** 18n });

  // Find a registered vault that would accept a deposit from the holder. Only the allowance may
  // be missing: the demo grants it as part of the deposit.
  const orion = client.extend(orionDistributionActions({ distributorId }));
  const { config } = await orion.getDepositState({
    vault: HOLDER,
    payer: HOLDER,
    beneficiary: HOLDER,
  });
  const vaults = await client.readContract({
    address: config,
    abi: configAbi,
    functionName: 'getAllOrionVaults',
    args: [0],
  });
  for (const vault of vaults) {
    const state = await orion.getDepositState({ vault, payer: HOLDER, beneficiary: HOLDER });
    const amount = state.minDepositAmount > 1_000_000n ? state.minDepositAmount : 1_000_000n;
    if (state.balance < amount * 10n) continue;
    const check = await orion.simulateDeposit({
      vault,
      assets: amount,
      payer: HOLDER,
      beneficiary: HOLDER,
    });
    if (check.issues.every((i) => i.code === 'INSUFFICIENT_ALLOWANCE')) {
      return { rpc, client, vault, asset: state.asset, amount, stop: () => anvil.kill() };
    }
  }
  anvil.kill();
  throw new Error('no vault accepts a deposit from the holder on this fork');
}

export { getRouterAddress };
