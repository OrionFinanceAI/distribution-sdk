import { createConfig, http } from 'wagmi';
import { mainnet } from 'wagmi/chains';
import { injected } from 'wagmi/connectors';

// The router is only deployed on Ethereum mainnet. `http()` with no URL uses viem's public
// default; use your own RPC endpoint in an app.
export const config = createConfig({
  chains: [mainnet],
  connectors: [injected()],
  transports: { [mainnet.id]: http() },
});
