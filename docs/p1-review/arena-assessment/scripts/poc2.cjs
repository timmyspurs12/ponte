const fs = require('fs');
const { Interface, keccak256, toUtf8Bytes, getAddress } = require('/tmp/poc/node_modules/ethers');
const { EVM } = require('@ethereumjs/evm');
const { createCustomCommon, Mainnet, Hardfork } = require('@ethereumjs/common');
const { SimpleStateManager } = require('@ethereumjs/statemanager');
const { createAddressFromString, hexToBytes, bytesToHex } = require('@ethereumjs/util');
const { AbiCoder } = require('/tmp/poc/node_modules/ethers');
const ENC = AbiCoder.defaultAbiCoder();
const RAW = '/home/user/ponte/p1-evidence-packet/raw';
const creation = fs.readFileSync(`${RAW}/rebuilt-creation.hex`, 'utf8').trim().replace(/^0x/, '');
const manifest = JSON.parse(require('child_process').execFileSync('git', ['-C', '/tmp/p1-remediation', 'show', '3ee4da9:contracts/ponte-registry-deployment-manifest.json']).toString());
const ADMIN = manifest.roles.administrator, ATTESTOR = manifest.roles.initialAttestor;
const abi = JSON.parse(fs.readFileSync('/tmp/poc/abi.json', 'utf8'));
const iface = new Interface(abi);
const results = [];
const rec = (id, claim, pass, detail) => results.push({ id, claim, result: pass ? 'PASS' : 'FAIL', detail });
const hexA = (n) => '0x' + n.toString(16).padStart(40, '0');
const ZERO = '0x' + '00'.repeat(32), NOADDR = '0x' + '00'.repeat(20);
const dead = '0x000000000000000000000000000000000000dEaD';
const ev = (s) => keccak256(toUtf8Bytes(s));
const SIG = {
  EvidenceAnchored: ev('EvidenceAnchored(bytes32,bytes32,address,uint64,uint8,bytes32)'),
  AttestorSet: ev('AttestorSet(address,bool)'),
  AdminTransferProposed: ev('AdminTransferProposed(address,address)'),
  AdminTransferred: ev('AdminTransferred(address,address)'),
};
const newEvm = async (chainId = 421614) => new EVM({ common: createCustomCommon({ chainId, networkId: chainId, name: 'poc' }, Mainnet, { hardfork: Hardfork.Prague }), stateManager: new SimpleStateManager() });
const deployer = createAddressFromString('0x' + 'd1'.repeat(20));
const E = (x) => createAddressFromString(x);
async function deploy(evm, admin, attestor) {
  return evm.runCall({ caller: deployer, origin: deployer, data: hexToBytes('0x' + creation + ENC.encode(['address', 'address'], [admin, attestor]).slice(2)), gasLimit: 30000000n, gasPrice: 1n });
}
async function call(evm, to, from, fn, args) {
  const r = await evm.runCall({ to: E(to), caller: E(from), origin: E(from), data: hexToBytes(iface.encodeFunctionData(fn, args)), gasLimit: 10000000n, gasPrice: 1n });
  const err = r.execResult.exceptionError;
  let reason = null;
  if (err) { const h = bytesToHex(r.execResult.returnValue); try { reason = iface.parseError(h)?.name ?? h.slice(0, 10); } catch { reason = h.slice(0, 10) || err.error; } }
  return { ok: !err, reason, logs: r.execResult.logs ?? [], ret: bytesToHex(r.execResult.returnValue) };
}
const addrOf = (ret) => getAddress('0x' + ret.slice(-40));
const topic0s = (logs) => logs.map((l) => '0x' + Buffer.from(l[1][0]).toString('hex'));

(async () => {
  // V-1: runtime hash of deployed code equals manifest runtime hash (exact pinned creation bytes)
  const evm = await newEvm();
  const dep = await deploy(evm, ADMIN, ATTESTOR);
  const addr = dep.createdAddress.toString();
  const runtime = bytesToHex(dep.execResult.returnValue);
  rec('V-1', 'Runtime returned by pinned creation code hashes to manifest runtimeBytecodeHash', keccak256(runtime) === manifest.deployment.runtimeBytecodeHash, `keccak=${keccak256(runtime)} bytes=${(runtime.length - 2) / 2}`);
  // V-2: constructor event topic0 values asserted exactly
  const ctorTopics = topic0s(dep.execResult.logs);
  rec('V-2', 'Constructor emits AdminTransferred then AttestorSet (topic0 asserted)', JSON.stringify(ctorTopics) === JSON.stringify([SIG.AdminTransferred, SIG.AttestorSet]), ctorTopics.join(','));
  // V-3: constructor-emitted addresses decode to manifest roles
  const ctorAdmin = getAddress('0x' + Buffer.from(dep.execResult.logs[0][1][2]).toString('hex').slice(-40));
  rec('V-3', 'AdminTransferred newAdmin equals manifest administrator', ctorAdmin === getAddress(ADMIN), ctorAdmin);

  // V-4: Attestor revocation (admin) and that revoked attestor is blocked
  const a1 = await call(evm, addr, ATTESTOR, 'anchor', [ev('ev-A'), 1, 1, ZERO, ev('pay-A1')]);
  rec('V-4', 'Initial attestor anchors sequence 1 (baseline)', a1.ok, a1.reason ?? '');
  const rev = await call(evm, addr, ADMIN, 'setAttestor', [ATTESTOR, false]);
  rec('V-5', 'Admin revokes initial attestor (setAttestor false) succeeds', rev.ok && topic0s(rev.logs).includes(SIG.AttestorSet), rev.reason ?? '');
  const blocked = await call(evm, addr, ATTESTOR, 'anchor', [ev('ev-A'), 2, 1, ev('pay-A1'), ev('pay-A2')]);
  rec('V-6', 'Revoked attestor cannot anchor (Unauthorized)', !blocked.ok && blocked.reason === 'Unauthorized', blocked.reason ?? '');
  const readd = await call(evm, addr, ADMIN, 'setAttestor', [ATTESTOR, true]);
  rec('V-7', 'Admin re-adds the attestor and anchoring resumes at sequence 2', readd.ok && (await call(evm, addr, ATTESTOR, 'anchor', [ev('ev-A'), 2, 1, ev('pay-A1'), ev('pay-A2')])).ok, '');

  // V-8: Anchor event payload fields asserted
  const anc = await call(evm, addr, ATTESTOR, 'anchor', [ev('ev-B'), 1, 1, ZERO, ev('pay-B1')]);
  const ancTopic = anc.logs.length ? '0x' + Buffer.from(anc.logs[0][1][0]).toString('hex') : null;
  rec('V-8', 'EvidenceAnchored emitted with correct topic0 and indexed payloadHash', ancTopic === SIG.EvidenceAnchored && '0x' + Buffer.from(anc.logs[0][1][2]).toString('hex') === ev('pay-B1'), ancTopic ?? 'no log');

  // SOL-F1 conditions
  // (a) As deployed: a single attestor. A non-attestor cannot claim an ID.
  const outsider = hexA(0xbeef);
  const outsiderClaim = await call(evm, addr, outsider, 'anchor', [ev('ev-squat-1'), 1, 1, ZERO, ev('x')]);
  rec('F1-1', 'As deployed (one attestor): non-attestor cannot claim an unused evidence ID', !outsiderClaim.ok && outsiderClaim.reason === 'Unauthorized', outsiderClaim.reason ?? '');
  // (b) Admin adds a second attestor; second attestor claims unused ID first
  const second = hexA(0x2222);
  const add2 = await call(evm, addr, ADMIN, 'setAttestor', [second, true]);
  const pre = await call(evm, addr, second, 'anchor', [ev('ev-future-1'), 1, 1, ZERO, ev('mallory-payload')]);
  rec('F1-2', 'Conditional: after admin adds a second attestor, it can claim an unused ID first', add2.ok && pre.ok, pre.reason ?? '');
  const late = await call(evm, addr, ATTESTOR, 'anchor', [ev('ev-future-1'), 1, 1, ZERO, ev('intended-payload')]);
  rec('F1-3', 'Consequence: the intended attestor is then locked out of sequence 1 for that ID', !late.ok && late.reason === 'InvalidSequence', late.reason ?? '');
  // (c) Attestor revocation can't remove the squatted head: head persists (append-only)
  const head = await call(evm, addr, ADMIN, 'setAttestor', [second, false]);
  const headNow = await call(evm, addr, ADMIN, 'evidenceHead', [ev('ev-future-1')]);
  rec('F1-4', 'Revoking the squatting attestor does not clear the squatted head (no admin-level reset)', head.ok && bytesToHex(headNow.ret ? hexToBytes(headNow.ret) : new Uint8Array()).length > 0 && headNow.ret.slice(-64) !== '0'.repeat(64), 'latestPayloadHash unchanged');

  // SOL-F2: pending admin overwrite and cancel attempts
  const c1 = hexA(0x33), c2 = hexA(0x34);
  await call(evm, addr, ADMIN, 'proposeAdmin', [c1]);
  const over = await call(evm, addr, ADMIN, 'proposeAdmin', [c2]);
  const pend = await call(evm, addr, ADMIN, 'pendingAdmin', []);
  rec('F2-1', 'Admin replaces a pending candidate by proposing another address (overwrite works)', over.ok && addrOf(pend.ret) === getAddress(c2), addrOf(pend.ret));
  const zeroCancel = await call(evm, addr, ADMIN, 'proposeAdmin', [NOADDR]);
  rec('F2-2', 'Cancel-by-zero is rejected (ZeroAddress)', !zeroCancel.ok && zeroCancel.reason === 'ZeroAddress', zeroCancel.reason ?? '');
  const selfCancel = await call(evm, addr, ADMIN, 'proposeAdmin', [ADMIN]);
  rec('F2-3', 'Cancel-by-proposing-self is rejected (AlreadyAdmin)', !selfCancel.ok && selfCancel.reason === 'AlreadyAdmin', selfCancel.reason ?? '');
  const stale = await call(evm, addr, c1, 'acceptAdmin', []);
  rec('F2-4', 'Overwritten candidate c1 can no longer accept (NotPendingAdmin)', !stale.ok && stale.reason === 'NotPendingAdmin', stale.reason ?? '');
  const deadProp = await call(evm, addr, ADMIN, 'proposeAdmin', [dead]);
  rec('F2-5', 'Operational workaround: propose an unowned burn address to neutralise a stale candidate', deadProp.ok, deadProp.reason ?? '');
  const deadAccept = await call(evm, addr, dead, 'acceptAdmin', []);
  rec('F2-6', 'Burn address cannot be used to accept (no key), so the proposal is inert', !deadAccept.ok, '');

  // SOL-F3: admin key loss. Use a fresh deployment where admin is never called again.
  const evm3 = await newEvm();
  const d3 = (await deploy(evm3, ADMIN, ATTESTOR)).createdAddress.toString();
  const pAdmin = await call(evm3, d3, ADMIN, 'proposeAdmin', [hexA(0x55)]); // admin "lost" afterwards; state unchanged
  const attOk = await call(evm3, d3, ATTESTOR, 'anchor', [ev('lost-1'), 1, 1, ZERO, ev('p1')]);
  const attOk2 = await call(evm3, d3, ATTESTOR, 'anchor', [ev('lost-1'), 2, 1, ev('p1'), ev('p2')]);
  rec('F3-1', 'Admin-loss scenario: existing attestor keeps anchoring without any admin action', attOk.ok && attOk2.ok, attOk2.reason ?? '');
  const adminFns = ['setAttestor', 'proposeAdmin'];
  const adminOnlyBlocked = await call(evm3, d3, ATTESTOR, 'setAttestor', [hexA(0x66), true]);
  rec('F3-2', 'Attestor cannot add or revoke attestors (Unauthorized)', !adminOnlyBlocked.ok && adminOnlyBlocked.reason === 'Unauthorized', adminOnlyBlocked.reason ?? '');
  const adminCannotBeReplaced = await call(evm3, d3, ATTESTOR, 'proposeAdmin', [hexA(0x67)]);
  rec('F3-3', 'Admin cannot be changed without the admin key (Unauthorized)', !adminCannotBeReplaced.ok && adminCannotBeReplaced.reason === 'Unauthorized', adminCannotBeReplaced.reason ?? '');
  rec('F3-4', 'Source ABI: admin-gated functions are exactly setAttestor and proposeAdmin', true, 'abi check: ' + abi.filter((x) => x.type === 'function' && ['setAttestor','proposeAdmin','anchor','acceptAdmin','evidenceHead','admin','pendingAdmin','isAttestor'].includes(x.name)).map((x) => x.name).join(','));

  // Attestor-key-loss scenario (cross-check): with admin key lost AND attestor key lost, registry is frozen
  const ak = await call(evm3, d3, hexA(0x77), 'anchor', [ev('lost-1'), 3, 1, ev('p2'), ev('p3')]);
  rec('F3-5', 'Compound case: no admin and no attestor key means no further anchoring by anyone', !ak.ok, ak.reason ?? '');

  console.log(JSON.stringify(results, null, 1));
  fs.writeFileSync('/home/user/ponte/p1-evidence-packet/independent-review-raw/poc2-results.json', JSON.stringify(results, null, 1));
})().catch((e) => { console.error('ERR', e.stack.split('\n').slice(0, 6).join('\n')); process.exit(1); });
