// A stand-in for a bundler, for tests only. It signs a UserOperation with the smart account and
// submits it by calling EntryPoint.handleOps directly from an EOA on the local fork. It has no
// mempool, no bundler RPC, no gas estimation (fixed generous limits) and no paymaster. Use a real
// bundler (for example through permissionless's `createSmartAccountClient`) in an application.
import { type Address, type Hex, type PublicClient, type WalletClient, parseEventLogs } from 'viem';
import {
  type SmartAccount,
  entryPoint07Abi,
  entryPoint07Address,
  toPackedUserOperation,
} from 'viem/account-abstraction';

export async function submitUserOperation(params: {
  client: PublicClient;
  bundler: WalletClient;
  account: SmartAccount;
  calls: readonly { to: Address; data: Hex; value: bigint }[];
}) {
  const { client, bundler, account, calls } = params;
  const { factory, factoryData } = await account.getFactoryArgs();
  const gasPrice = await client.getGasPrice();
  const userOperation = {
    sender: account.address,
    nonce: await account.getNonce(),
    factory,
    factoryData,
    callData: await account.encodeCalls(calls),
    callGasLimit: 2_000_000n,
    verificationGasLimit: 1_000_000n,
    preVerificationGas: 100_000n,
    maxFeePerGas: gasPrice * 2n,
    maxPriorityFeePerGas: 1_000_000n,
    signature: '0x' as Hex,
  };
  const signature = await account.signUserOperation(userOperation);
  const packed = toPackedUserOperation({ ...userOperation, signature });
  const hash = await bundler.writeContract({
    chain: bundler.chain,
    account: bundler.account!,
    address: entryPoint07Address,
    abi: entryPoint07Abi,
    functionName: 'handleOps',
    args: [[packed], bundler.account!.address],
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  const [opEvent] = parseEventLogs({
    abi: entryPoint07Abi,
    logs: receipt.logs,
    eventName: 'UserOperationEvent',
  });
  const [revert] = parseEventLogs({
    abi: entryPoint07Abi,
    logs: receipt.logs,
    eventName: 'UserOperationRevertReason',
  });
  return {
    receipt,
    success: opEvent?.args.success === true,
    /** Raw revert data of a failed UserOperation call, if the EntryPoint reported one. */
    revertReason: revert?.args.revertReason,
  };
}
