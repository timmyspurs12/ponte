const solc = require('/tmp/p1-remediation/contracts/node_modules/solc');
const { keccak256 } = require('/tmp/poc/node_modules/ethers');
const fs = require('fs');
console.log('solc version', solc.version());
const src = fs.readFileSync('Registry.sol', 'utf8');
for (const bytecodeHash of ['ipfs', 'none']) {
  const input = { language: 'Solidity', sources: { 'src/PonteRouteDecisionEvidenceRegistry.sol': { content: src } },
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'prague', outputSelection: { '*': { '*': ['evm.bytecode.object', 'evm.deployedBytecode.object'] } }, metadata: { bytecodeHash } } };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  (out.errors || []).filter(e => e.severity === 'error').forEach(e => console.log('ERR', e.message));
  const c = out.contracts['src/PonteRouteDecisionEvidenceRegistry.sol'].PonteRouteDecisionEvidenceRegistry;
  const cre = '0x' + c.evm.bytecode.object, rt = '0x' + c.evm.deployedBytecode.object;
  console.log(bytecodeHash, 'creation', (cre.length-2)/2, keccak256(cre), 'runtime', (rt.length-2)/2, keccak256(rt));
}
console.log('EXPECTED creation 0x940b3099535852d50430c006678e4d35aafd493e6659bda1250e5f6ea9d56573 runtime 0x4ee5b039c8cc55805c1b22d97eab5f3165693c3baa8bffb11d540c7fc0483345 (2131 bytes)');
