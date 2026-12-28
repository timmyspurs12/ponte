const fs = require('fs');
const { EVM } = require('@ethereumjs/evm');
const { Common, Hardfork } = require('@ethereumjs/common');
const { SimpleStateManager } = require('@ethereumjs/statemanager');
const { createAddressFromString, hexToBytes, bytesToHex } = require('@ethereumjs/util');
const { AbiCoder, keccak256 } = require('/tmp/p1-remediation/node_modules/ethers');
const RAW = '/home/user/ponte/p1-evidence-packet/raw';
const creation = fs.readFileSync(`${RAW}/rebuilt-creation.hex`, 'utf8').trim();
const manifest = JSON.parse(require('child_process').execFileSync('git', ['-C','/tmp/p1-remediation','show','3ee4da9:contracts/ponte-registry-deployment-manifest.json']).toString());

async function makeEvm() {
  const { createCustomCommon, Mainnet } = require('@ethereumjs/common'); const common = createCustomCommon({ chainId: 421614, networkId: 421614, name: 'arb-sepolia' }, Mainnet, { hardfork: Hardfork.Prague });
  const stateManager = new SimpleStateManager();
  return new EVM({ common, stateManager });
}
const ADMIN = manifest.roles.administrator, ATTESTOR = manifest.roles.initialAttestor;
const ENC = AbiCoder.defaultAbiCoder();
async function deploy(evm) {
  const data = creation + ENC.encode(['address','address'], [ADMIN, ATTESTOR]).slice(2);
  const deployer = createAddressFromString('0x' + 'd1'.repeat(20));
  await evm.stateManager.putAccount(deployer, require('@ethereumjs/statemanager').SimpleStateManager ? undefined : undefined).catch(()=>{});
  const res = await evm.runCall({ caller: deployer, origin: deployer, data: hexToBytes(data), gasLimit: 30000000n, gasPrice: 1n });
  return { res, deployer };
}
module.exports = { makeEvm, deploy, ADMIN, ATTESTOR, ENC, keccak256 };
if (require.main === module) {
  (async () => {
    const evm = await makeEvm();
    const { res } = await deploy(evm);
    console.log('exception:', res.execResult.exceptionError?.error ?? 'none');
    const runtime = bytesToHex(res.execResult.returnValue);
    console.log('runtime bytes:', (runtime.length-2)/2, 'keccak:', keccak256(runtime));
    console.log('manifest runtime hash:', manifest.deployment.runtimeBytecodeHash);
  })().catch(e => console.error('ERR', e.stack.split('\n').slice(0,4).join('\n')));
}
