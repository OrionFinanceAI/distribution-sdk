/**
 * viem layer: preflight checks and an extension for `client.extend(...)`.
 * Requires the optional peer dependency `viem`.
 */
import {
  type Account,
  type Address,
  type Chain,
  type Client,
  type Hex,
  type Transport,
  isAddress,
  isHex,
  keccak256,
  parseAbi,
  size,
  stringToHex,
} from 'viem';
import {
  call,
  getChainId,
  readContract,
  waitForTransactionReceipt,
  writeContract,
} from 'viem/actions';
import { OrionDistributionError, buildDepositCalls, getRouterAddress, routerAbi } from './index.js';

export * from './index.js';

const configAbi = parseAbi([
  'function isOrionVault(address vault) view returns (bool)',
  'function isDecommissioningVault(address vault) view returns (bool)',
  'function isSystemIdle() view returns (bool)',
  'function minDepositAmount() view returns (uint256)',
]);
const vaultAbi = parseAbi([
  'function asset() view returns (address)',
  'function pendingDepositOf(address account) view returns (uint256)',
  'function cancelDepositRequest(uint256 amount)',
]);
const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

/** Convention: `keccak256(utf8(name))`. Not a secret and not authenticated. */
export function distributorIdFromString(name: string): Hex {
  if (!name) throw new OrionDistributionError('INVALID_DISTRIBUTOR_ID', 'name must not be empty');
  return keccak256(stringToHex(name));
}

export type PreflightIssue =
  | 'VAULT_NOT_REGISTERED'
  | 'VAULT_DECOMMISSIONING'
  | 'SYSTEM_NOT_IDLE'
  | 'BELOW_MIN_DEPOSIT'
  | 'INSUFFICIENT_BALANCE'
  | 'INSUFFICIENT_ALLOWANCE'
  | 'SIMULATION_REVERTED';

export interface DepositState {
  router: Address;
  config: Address;
  asset: Address;
  isVault: boolean;
  isDecommissioning: boolean;
  isSystemIdle: boolean;
  minDepositAmount: bigint;
  balance: bigint;
  allowance: bigint;
  /** Existing queued (unsettled) deposit of `user` in this vault. */
  pendingDeposit: bigint;
}

export interface SimulateDepositResult {
  ok: boolean;
  issues: PreflightIssue[];
  state: DepositState;
  /** Revert reason from the eth_call simulation, if it ran and failed. */
  simulationError?: string;
}

export interface ActionsOptions {
  /** Default distributor id used when a call does not pass one. */
  distributorId?: Hex;
  /** UNSAFE: overrides the hardcoded router address. Testing only. */
  unsafeRouterAddress?: Address;
}

export interface DepositParams {
  vault: Address;
  /** Depositing account. Defaults to the client's account. */
  user?: Address;
  assets: bigint;
  distributorId?: Hex;
}

type AnyClient = Client<Transport, Chain | undefined, Account | undefined>;

function checksumOk(name: string, value: string): asserts value is Address {
  if (!isAddress(value)) {
    throw new OrionDistributionError('INVALID_ADDRESS', `${name} is not a valid address`);
  }
}

export function orionDistributionActions(options: ActionsOptions = {}) {
  return (client: AnyClient) => {
    const resolveChainId = async () => client.chain?.id ?? (await getChainId(client));
    const resolveRouter = async () =>
      options.unsafeRouterAddress ?? getRouterAddress(await resolveChainId());
    const resolveDistributor = (id?: Hex): Hex => {
      const value = id ?? options.distributorId;
      if (!value || !isHex(value) || size(value) !== 32) {
        throw new OrionDistributionError('INVALID_DISTRIBUTOR_ID', 'distributorId must be bytes32');
      }
      return value;
    };
    const resolveUser = (user?: Address): Address => {
      const value = user ?? client.account?.address;
      if (!value) throw new OrionDistributionError('INVALID_ADDRESS', 'no user account available');
      checksumOk('user', value);
      return value;
    };

    const getDepositState = async (params: {
      vault: Address;
      user?: Address;
    }): Promise<DepositState> => {
      checksumOk('vault', params.vault);
      const user = resolveUser(params.user);
      const router = await resolveRouter();
      const config = await readContract(client, {
        address: router,
        abi: routerAbi,
        functionName: 'config',
      });
      const vaultCfg = (functionName: 'isOrionVault' | 'isDecommissioningVault') =>
        readContract(client, {
          address: config,
          abi: configAbi,
          functionName,
          args: [params.vault],
        });
      // A non-registered address may not implement asset(); only read vault data if registered.
      const [isVault, isDecommissioning, isSystemIdle, minDepositAmount] = await Promise.all([
        vaultCfg('isOrionVault'),
        vaultCfg('isDecommissioningVault'),
        readContract(client, { address: config, abi: configAbi, functionName: 'isSystemIdle' }),
        readContract(client, { address: config, abi: configAbi, functionName: 'minDepositAmount' }),
      ]);
      if (!isVault) {
        return {
          router,
          config,
          asset: '0x0000000000000000000000000000000000000000',
          isVault,
          isDecommissioning,
          isSystemIdle,
          minDepositAmount,
          balance: 0n,
          allowance: 0n,
          pendingDeposit: 0n,
        };
      }
      const asset = await readContract(client, {
        address: params.vault,
        abi: vaultAbi,
        functionName: 'asset',
      });
      const [balance, allowance, pendingDeposit] = await Promise.all([
        readContract(client, {
          address: asset,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [user],
        }),
        readContract(client, {
          address: asset,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [user, router],
        }),
        readContract(client, {
          address: params.vault,
          abi: vaultAbi,
          functionName: 'pendingDepositOf',
          args: [user],
        }),
      ]);
      return {
        router,
        config,
        asset,
        isVault,
        isDecommissioning,
        isSystemIdle,
        minDepositAmount,
        balance,
        allowance,
        pendingDeposit,
      };
    };

    const simulateDeposit = async (params: DepositParams): Promise<SimulateDepositResult> => {
      const user = resolveUser(params.user);
      const distributorId = resolveDistributor(params.distributorId);
      const state = await getDepositState({ vault: params.vault, user });
      const issues: PreflightIssue[] = [];
      if (!state.isVault) issues.push('VAULT_NOT_REGISTERED');
      if (state.isDecommissioning) issues.push('VAULT_DECOMMISSIONING');
      if (!state.isSystemIdle) issues.push('SYSTEM_NOT_IDLE');
      if (params.assets < state.minDepositAmount) issues.push('BELOW_MIN_DEPOSIT');
      if (state.isVault && state.balance < params.assets) issues.push('INSUFFICIENT_BALANCE');
      if (state.isVault && state.allowance < params.assets) issues.push('INSUFFICIENT_ALLOWANCE');
      // eth_call only when it can be meaningful: the router needs allowance to pull funds.
      if (issues.length === 0) {
        const [, deposit] = buildDepositCalls({
          chainId: await resolveChainId(),
          vault: params.vault,
          distributorId,
          assets: params.assets,
          asset: state.asset,
          unsafeRouterAddress: state.router,
        });
        try {
          await call(client, { account: user, to: deposit.to, data: deposit.data });
        } catch (e) {
          issues.push('SIMULATION_REVERTED');
          return {
            ok: false,
            issues,
            state,
            simulationError: e instanceof Error ? e.message : String(e),
          };
        }
      }
      return { ok: issues.length === 0, issues, state };
    };

    const requestDepositWithDistribution = async (
      params: DepositParams,
    ): Promise<{ hash: Hex; approvalHash?: Hex }> => {
      const user = resolveUser(params.user);
      const distributorId = resolveDistributor(params.distributorId);
      const account = client.account;
      if (!account || account.address.toLowerCase() !== user.toLowerCase()) {
        throw new OrionDistributionError(
          'INVALID_ADDRESS',
          'the client account must be the depositing user (the router credits msg.sender)',
        );
      }
      const pre = await simulateDeposit({ ...params, user, distributorId });
      const blocking = pre.issues.filter((i) => i !== 'INSUFFICIENT_ALLOWANCE');
      if (blocking.length) throw new Error(`Deposit preflight failed: ${blocking.join(', ')}`);
      let approvalHash: Hex | undefined;
      if (pre.state.allowance < params.assets) {
        // Exact-amount approval, never unlimited.
        approvalHash = await writeContract(client, {
          chain: client.chain,
          account,
          address: pre.state.asset,
          abi: erc20Abi,
          functionName: 'approve',
          args: [pre.state.router, params.assets],
        });
        const receipt = await waitForTransactionReceipt(client, { hash: approvalHash });
        if (receipt.status !== 'success') throw new Error('Approval transaction reverted');
        const again = await simulateDeposit({ ...params, user, distributorId });
        if (!again.ok) throw new Error(`Deposit preflight failed: ${again.issues.join(', ')}`);
      }
      const hash = await writeContract(client, {
        chain: client.chain,
        account,
        address: pre.state.router,
        abi: routerAbi,
        functionName: 'requestDepositWithDistribution',
        args: [params.vault, distributorId, params.assets],
      });
      return { hash, approvalHash };
    };

    return { getDepositState, simulateDeposit, requestDepositWithDistribution };
  };
}
