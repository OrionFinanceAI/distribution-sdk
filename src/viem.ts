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
  getAddress,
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
import {
  DISTRIBUTION_DEPOSIT_TOPIC,
  type DistributionDepositEvent,
  OrionDistributionError,
  buildDepositCalldata,
  decodeDistributionDepositLog,
  getRouterAddress,
  routerAbi,
} from './index.js';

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

export type PreflightIssueCode =
  | 'VAULT_NOT_REGISTERED'
  | 'VAULT_DECOMMISSIONING'
  | 'SYSTEM_NOT_IDLE'
  | 'BELOW_MIN_DEPOSIT'
  | 'INSUFFICIENT_BALANCE'
  | 'INSUFFICIENT_ALLOWANCE'
  | 'SIMULATION_REVERTED';

/**
 * Who an issue belongs to: the `payer` funds the deposit (balance, allowance), the `beneficiary`
 * is the depositor of record (vault access gates, surfaced by the simulation), `vault` and
 * `system` are protocol state. `unknown` is a reverted simulation whose cause is not attributable.
 */
export type PreflightParty = 'payer' | 'beneficiary' | 'vault' | 'system' | 'unknown';

export interface PreflightIssue {
  code: PreflightIssueCode;
  party: PreflightParty;
}

export interface DepositState {
  router: Address;
  config: Address;
  asset: Address;
  /** Account whose balance and allowance are read (`msg.sender` of the router call). */
  payer: Address;
  /** Depositor of record: owns the queued deposit. */
  beneficiary: Address;
  isVault: boolean;
  isDecommissioning: boolean;
  isSystemIdle: boolean;
  minDepositAmount: bigint;
  /** Underlying balance of the payer. */
  balance: bigint;
  /** Allowance from the payer to the router. */
  allowance: bigint;
  /** Existing queued (unsettled) deposit of the beneficiary in this vault. */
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
  assets: bigint;
  /** Depositor of record. Defaults to the client's account. */
  beneficiary?: Address;
  distributorId?: Hex;
}

export interface SimulateDepositParams extends DepositParams {
  /** Account that funds the deposit. Defaults to the client's account. */
  payer?: Address;
}

type AnyClient = Client<Transport, Chain | undefined, Account | undefined>;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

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
    const resolveParty = (name: 'payer' | 'beneficiary', given?: Address): Address => {
      const value = given ?? client.account?.address;
      if (!value) {
        throw new OrionDistributionError('INVALID_ADDRESS', `no ${name} account available`);
      }
      checksumOk(name, value);
      if (value.toLowerCase() === ZERO_ADDRESS) {
        throw new OrionDistributionError('ZERO_ADDRESS', `${name} must not be the zero address`);
      }
      return value;
    };

    const getDepositState = async (params: {
      vault: Address;
      beneficiary?: Address;
      payer?: Address;
    }): Promise<DepositState> => {
      checksumOk('vault', params.vault);
      const beneficiary = resolveParty('beneficiary', params.beneficiary);
      const payer = resolveParty('payer', params.payer);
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
          asset: ZERO_ADDRESS,
          payer,
          beneficiary,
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
          args: [payer],
        }),
        readContract(client, {
          address: asset,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [payer, router],
        }),
        readContract(client, {
          address: params.vault,
          abi: vaultAbi,
          functionName: 'pendingDepositOf',
          args: [beneficiary],
        }),
      ]);
      return {
        router,
        config,
        asset,
        payer,
        beneficiary,
        isVault,
        isDecommissioning,
        isSystemIdle,
        minDepositAmount,
        balance,
        allowance,
        pendingDeposit,
      };
    };

    const simulateDeposit = async (
      params: SimulateDepositParams,
    ): Promise<SimulateDepositResult> => {
      const beneficiary = resolveParty('beneficiary', params.beneficiary);
      const payer = resolveParty('payer', params.payer);
      const distributorId = resolveDistributor(params.distributorId);
      const state = await getDepositState({ vault: params.vault, beneficiary, payer });
      const issues: PreflightIssue[] = [];
      if (!state.isVault) issues.push({ code: 'VAULT_NOT_REGISTERED', party: 'vault' });
      if (state.isDecommissioning) issues.push({ code: 'VAULT_DECOMMISSIONING', party: 'vault' });
      if (!state.isSystemIdle) issues.push({ code: 'SYSTEM_NOT_IDLE', party: 'system' });
      if (params.assets < state.minDepositAmount) {
        issues.push({ code: 'BELOW_MIN_DEPOSIT', party: 'system' });
      }
      if (state.isVault && state.balance < params.assets) {
        issues.push({ code: 'INSUFFICIENT_BALANCE', party: 'payer' });
      }
      if (state.isVault && state.allowance < params.assets) {
        issues.push({ code: 'INSUFFICIENT_ALLOWANCE', party: 'payer' });
      }
      // eth_call only when it can be meaningful: the router needs allowance to pull funds.
      // Vault access gates (DepositNotAllowed / ShareHoldNotAllowed) are evaluated against the
      // beneficiary and only surface here.
      if (issues.length === 0) {
        const { deposit } = buildDepositCalldata({
          chainId: await resolveChainId(),
          vault: params.vault,
          distributorId,
          assets: params.assets,
          asset: state.asset,
          beneficiary,
          unsafeRouterAddress: state.router,
        });
        try {
          await call(client, { account: payer, to: deposit.to, data: deposit.data });
        } catch (e) {
          issues.push({ code: 'SIMULATION_REVERTED', party: 'unknown' });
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
      // The payer is always the wallet account: the router spends only msg.sender's allowance.
      const account = client.account;
      if (!account) {
        throw new OrionDistributionError('INVALID_ADDRESS', 'no wallet account available');
      }
      const payer = resolveParty('payer');
      const beneficiary = resolveParty('beneficiary', params.beneficiary);
      const distributorId = resolveDistributor(params.distributorId);
      const input = { ...params, beneficiary, payer, distributorId };
      const pre = await simulateDeposit(input);
      const blocking = pre.issues.filter((i) => i.code !== 'INSUFFICIENT_ALLOWANCE');
      if (blocking.length) throw new Error(`Deposit preflight failed: ${formatIssues(blocking)}`);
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
        const again = await simulateDeposit(input);
        if (!again.ok) throw new Error(`Deposit preflight failed: ${formatIssues(again.issues)}`);
      }
      const hash = await writeContract(client, {
        chain: client.chain,
        account,
        address: pre.state.router,
        abi: routerAbi,
        functionName: 'requestDepositWithDistribution',
        args: [params.vault, distributorId, params.assets, beneficiary],
      });
      return { hash, approvalHash };
    };

    return { getDepositState, simulateDeposit, requestDepositWithDistribution };
  };
}

const formatIssues = (issues: PreflightIssue[]) =>
  issues.map((i) => `${i.code} (${i.party})`).join(', ');

/**
 * Decodes every `DistributionDeposit` log in `logs` (e.g. `receipt.logs`) into the normalized
 * indexer shape (checksummed addresses), skipping other events. Pass `router` to keep only logs emitted by that address;
 * without it, lookalike events from other contracts are included. Uses the core decoder, so it
 * does not depend on newer viem log-parsing helpers.
 */
export function decodeDistributionDepositLogs(
  logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[],
  options: { router?: Address } = {},
): DistributionDepositEvent[] {
  const router = options.router?.toLowerCase();
  return logs
    .filter(
      (l) =>
        l.topics[0]?.toLowerCase() === DISTRIBUTION_DEPOSIT_TOPIC &&
        (!router || l.address.toLowerCase() === router),
    )
    .map((l) => decodeDistributionDepositLog(l))
    .map((e) => ({
      ...e,
      vault: getAddress(e.vault),
      beneficiary: getAddress(e.beneficiary),
      payer: getAddress(e.payer),
    }));
}
