// ABI drift check: compares the SDK's router ABI (built dist) against the compiled artifact of
// OrionFinanceAI/protocol-plugins. Usage: node scripts/check-abi.mjs <path-to-artifact.json>
// (or set ROUTER_ARTIFACT). Run `pnpm build` first.
import { readFileSync } from 'node:fs';
import { routerAbi } from '../dist/index.js';

const path = process.argv[2] ?? process.env.ROUTER_ARTIFACT;
if (!path) {
  console.error('Usage: node scripts/check-abi.mjs <OrionDistributionRouter.json>');
  process.exit(2);
}
const artifact = JSON.parse(readFileSync(path, 'utf8'));

const sig = (i) => `${i.type}${i.indexed ? ' indexed' : ''} ${i.name ?? ''}`.trim();
const key = (e) =>
  `${e.type} ${e.name ?? ''}(${(e.inputs ?? []).map(sig).join(',')})` +
  `->(${(e.outputs ?? []).map(sig).join(',')}) ${e.stateMutability ?? ''}`;
const toSet = (abi) => new Set(abi.map(key));

// Library errors (OZ) may be present in the SDK for decoding but are not always in the artifact.
const OPTIONAL = new Set(['ReentrancyGuardReentrantCall', 'SafeERC20FailedOperation']);
const sdk = toSet(routerAbi.filter((e) => !OPTIONAL.has(e.name)));
const onchain = toSet(artifact.abi.filter((e) => !OPTIONAL.has(e.name)));

const missing = [...onchain].filter((k) => !sdk.has(k));
const extra = [...sdk].filter((k) => !onchain.has(k));
if (missing.length || extra.length) {
  console.error('ABI drift detected');
  for (const k of missing) console.error('  missing in SDK:', k);
  for (const k of extra) console.error('  not in contract:', k);
  process.exit(1);
}
console.log(`ABI matches (${onchain.size} entries)`);
