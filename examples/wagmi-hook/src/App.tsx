import { useState } from 'react';
import { isAddress } from 'viem';
import { useAccount, useConnect, useDisconnect } from 'wagmi';
import { distributorIdFromString } from '@orionfinanceai/distribution-sdk/viem';
import { useOrionDeposit } from './useOrionDeposit';

// A fake demo id. Use your own distributor id in a real app.
const distributorId = distributorIdFromString('example-app');

export function App() {
  const { address } = useAccount();
  const { connectors, connect } = useConnect();
  const { disconnect } = useDisconnect();
  const { depositAsync, status, result, error } = useOrionDeposit({ distributorId });
  const [vault, setVault] = useState('');
  const [assets, setAssets] = useState('');

  const valid = isAddress(vault) && /^\d+$/.test(assets) && BigInt(assets) > 0n;

  return (
    <main style={{ maxWidth: 480, margin: '2rem auto', fontFamily: 'system-ui' }}>
      <h1>Orion deposit (demo)</h1>
      {address ? (
        <p>
          Connected: {address} <button onClick={() => disconnect()}>Disconnect</button>
        </p>
      ) : (
        connectors.map((c) => (
          <button key={c.uid} onClick={() => connect({ connector: c })}>
            Connect {c.name}
          </button>
        ))
      )}
      <label>
        Vault address
        <input value={vault} onChange={(e) => setVault(e.target.value)} style={{ width: '100%' }} />
      </label>
      <label>
        Amount (underlying units)
        <input
          value={assets}
          onChange={(e) => setAssets(e.target.value)}
          style={{ width: '100%' }}
        />
      </label>
      <button
        disabled={!address || !valid || status === 'pending'}
        onClick={() => depositAsync({ vault: vault as `0x${string}`, assets: BigInt(assets) })}
      >
        {status === 'pending' ? 'Depositing...' : 'Deposit'}
      </button>
      {result && (
        <p>
          Done via {result.method}: {result.hashes.at(-1)}
        </p>
      )}
      {error && <p role="alert">{error.message}</p>}
    </main>
  );
}
