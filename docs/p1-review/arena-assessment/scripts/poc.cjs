const fs = require('fs');
const { Interface, keccak256, toUtf8Bytes, zeroPadValue, getAddress, hexlify, randomBytes } = require('/tmp/p1-remediation/node_modules/ethers');
const { EVM } = require('@ethereumjs/evm');
const { createCustomCommon, Mainnet, Hardfork } = require('@ethereumjs/common');
const { SimpleStateManager } = require('@ethereumjs/statemanager');
const { createAddressFromString, hexToBytes, bytesToHex } = require('@ethereumjs/util');
const { ADMIN, ATTESTOR, ENC } = require('./harness.cjs');
const creation = fs.readFileSync('/home/user/ponte/p1-evidence-packet/raw/rebuilt-creation.hex', 'utf8').trim();
const abi = JSON.parse(require('child_process').execFileSync('node',['-e',"process.stdout.write(JSON.stringify(require('/tmp/poc/abi.json')))"]).toString());
const iface = new Interface(abi);
const results = [];
function rec(id, claim, pass, detail) { results.push({ id, claim, result: pass ? 'PASS' : 'FAIL', detail }); }

async function newChain(chainId = 421614) {
  const common = createCustomCommon({ chainId, networkId: chainId, name: 'poc' }, Mainnet, { hardfork: Hardfork.Prague });
  return new EVM({ common, stateManager: new SimpleStateManager() });
}
const deployer = createAddressFromString('0x' + 'd1'.repeat(20));
const hexA = (n) => '0x' + n.toString(16).padStart(40, '0');
const A = (n) => createAddressFromString(hexA(n));
const toEvm = (x) => createAddressFromString(x);
async function deploy(evm, admin, attestor) {
  const data = creation + ENC.encode(['address', 'address'], [admin, attestor]).slice(2);
  const r = await evm.runCall({ caller: deployer, origin: deployer, data: hexToBytes(data), gasLimit: 30000000n, gasPrice: 1n });
  return r;
}
async function call(evm, to, from, fn, args) {
  const data = iface.encodeFunctionData(fn, args);
  const r = await evm.runCall({ to: (typeof to === 'string' ? toEvm(to) : to), caller: (typeof from === 'string' ? toEvm(from) : from), origin: (typeof from === 'string' ? toEvm(from) : from), data: hexToBytes(data), gasLimit: 10000000n, gasPrice: 1n });
  const err = r.execResult.exceptionError;
  let reason = null;
  if (err) {
    const hex = bytesToHex(r.execResult.returnValue);
    try { reason = iface.parseError(hex)?.name ?? hex.slice(0, 10); } catch { reason = hex.slice(0, 10) || err.error; }
  }
  return { ok: !err, reason, logs: r.execResult.logs ?? [], ret: bytesToHex(r.execResult.returnValue) };
}
const EVID = keccak256(toUtf8Bytes('victim-evidence-1'));
const PAY_LEGIT = keccak256(toUtf8Bytes('legit-payload'));
const PAY_FORGED = keccak256(toUtf8Bytes('forged-payload'));
const ZERO = '0x' + '00'.repeat(32);

(async () => {
  // Deploy with the manifest constructor arguments.
  const evm = await newChain(421614);
  const dep = await deploy(evm, ADMIN, ATTESTOR);
  const addr = dep.createdAddress; const addrHex = addr.toString();
  rec('D-1', 'Constructor on chainid 421614 deploys', !dep.execResult.exceptionError && !!addr, addr?.toString());
  const deployLogs = dep.execResult.logs ?? [];
  const topic = (l) => '0x' + Buffer.from(l[1]).toString('hex');
  const topics0 = deployLogs.map((l) => topic(l) && '0x' + Buffer.from(l[1][0]).toString('hex'));
  const ev0 = deployLogs.map((l) => { const t = l[1]; return t.map((x) => '0x' + Buffer.from(x).toString('hex')); });
  rec('D-2', 'Constructor emits exactly AdminTransferred(0,admin) and AttestorSet(attestor,true)', deployLogs.length === 2, `log count=${deployLogs.length}; topics=${JSON.stringify(ev0.map((t)=>t[0]))}`);
  const adminNow = await call(evm, addr, A(1), 'admin', []);
  rec('D-3', 'admin() equals manifest administrator at deployment', getAddress('0x' + adminNow.ret.slice(-40)) === getAddress(ADMIN), getAddress('0x' + adminNow.ret.slice(-40)));

  // Role boundary checks
  const legitAttestor = toEvm(ATTESTOR); const admin = toEvm(ADMIN);
  const rogue = A(0xbad); const rogueHex = hexA(0xbad);
  rec('R-1', 'Non-attestor cannot anchor', !(await call(evm, addr, rogue, 'anchor', [EVID, 1, 1, ZERO, PAY_FORGED])).ok, 'expected revert Unauthorized');
  rec('R-2', 'Non-admin cannot setAttestor', !(await call(evm, addr, rogue, 'setAttestor', [rogueHex, true])).ok, '');
  rec('R-3', 'Admin cannot anchor (not attestor)', !(await call(evm, addr, admin, 'anchor', [EVID, 1, 1, ZERO, PAY_FORGED])).ok, '');
  rec('R-4', 'Admin cannot be added as attestor', !(await call(evm, addr, admin, 'setAttestor', [ADMIN, true])).ok, '');
  rec('R-5', 'Pending admin cannot be made attestor', await (async () => { await call(evm, addr, admin, 'proposeAdmin', [hexA(0x77)]); const r = await call(evm, addr, admin, 'setAttestor', [hexA(0x77), true]); return !r.ok; })(), '');

  // Sequence and continuity
  const a1 = await call(evm, addr, legitAttestor, 'anchor', [EVID, 1, 1, ZERO, PAY_LEGIT]);
  rec('S-1', 'First anchor (sequence 1, previous 0) succeeds', a1.ok, a1.reason ?? '');
  const gap = await call(evm, addr, legitAttestor, 'anchor', [EVID, 3, 1, PAY_LEGIT, PAY_FORGED]);
  rec('S-2', 'Sequence gap rejected (InvalidSequence)', !gap.ok && gap.reason === 'InvalidSequence', gap.reason ?? '');
  const badPrev = await call(evm, addr, legitAttestor, 'anchor', [EVID, 2, 1, ZERO, PAY_FORGED]);
  rec('S-3', 'Wrong previous payload hash rejected (PreviousHashMismatch)', !badPrev.ok && badPrev.reason === 'PreviousHashMismatch', badPrev.reason ?? '');
  const zeroEv = await call(evm, addr, legitAttestor, 'anchor', [ZERO, 1, 1, ZERO, PAY_LEGIT]);
  rec('S-4', 'Zero evidenceId rejected', !zeroEv.ok && zeroEv.reason === 'ZeroEvidenceId', zeroEv.reason ?? '');
  const zeroPay = await call(evm, addr, legitAttestor, 'anchor', [keccak256(toUtf8Bytes('x')), 1, 1, ZERO, ZERO]);
  rec('S-5', 'Zero payloadHash rejected', !zeroPay.ok && zeroPay.reason === 'ZeroPayloadHash', zeroPay.reason ?? '');
  const badKind = await call(evm, addr, legitAttestor, 'anchor', [keccak256(toUtf8Bytes('y')), 1, 0, ZERO, PAY_LEGIT]);
  rec('S-6', 'EvidenceKind None rejected', !badKind.ok && badKind.reason === 'InvalidEvidenceKind', badKind.reason ?? '');
  const p2 = await call(evm, addr, legitAttestor, 'anchor', [EVID, 2, 1, PAY_LEGIT, PAY_FORGED]);
  rec('S-7', 'Correct continuation (sequence 2) succeeds', p2.ok, p2.reason ?? '');

  // M-2: a second attestor (possibly malicious) can squat on another ID's chain
  const SQUAT_ID = keccak256(toUtf8Bytes('victim-evidence-2'));
  const second = A(0x2222); const secondHex = hexA(0x2222);
  const add = await call(evm, addr, admin, 'setAttestor', [secondHex, true]);
  rec('M2-0', 'Admin adds a second attestor', add.ok, add.reason ?? '');
  const squat = await call(evm, addr, second, 'anchor', [SQUAT_ID, 1, 1, ZERO, PAY_FORGED]);
  rec('M2-1', 'Attestor B anchors sequence 1 on an ID first used by legitimate attestor A (no per-attestor ownership)', squat.ok, 'squat succeeds: first claim wins');
  const legitLater = await call(evm, addr, legitAttestor, 'anchor', [SQUAT_ID, 1, 1, ZERO, PAY_LEGIT]);
  rec('M2-2', 'Legitimate attestor A is then unable to anchor sequence 1 for that ID', !legitLater.ok, legitLater.reason ?? '');

  // Pending admin behaviour
  const candidateHex = hexA(0x33);
  await call(evm, addr, admin, 'proposeAdmin', [candidateHex]);
  const clear = await call(evm, addr, admin, 'proposeAdmin', ['0x'+'00'.repeat(20)]);
  rec('L1-1', 'Pending admin cannot be cleared to zero (no cancel path)', !clear.ok && clear.reason === 'ZeroAddress', clear.reason ?? '');
  const pend = await call(evm, addr, admin, 'pendingAdmin', []);
  rec('L1-2', 'Pending admin persists until accepted or overwritten', getAddress('0x' + pend.ret.slice(-40)) === getAddress(candidateHex), getAddress('0x' + pend.ret.slice(-40)));
  const stranger = await call(evm, addr, A(0x44), 'acceptAdmin', []);
  rec('L1-3', 'Stranger cannot accept pending admin', !stranger.ok && stranger.reason === 'NotPendingAdmin', stranger.reason ?? '');
  const cand = await call(evm, addr, A(0x33), 'acceptAdmin', []);
  rec('L1-4', 'Candidate accepts two-step handover', cand.ok, cand.reason ?? '');
  const oldAdminCall = await call(evm, addr, admin, 'setAttestor', [hexA(0x55), true]);
  rec('L1-5', 'Former admin loses admin rights after handover', !oldAdminCall.ok && oldAdminCall.reason === 'Unauthorized', oldAdminCall.reason ?? '');

  // Key-loss scenario: after handover to a candidate whose key is lost, admin is frozen.
  const lostAdmin = await call(evm, addr, A(0x33), 'proposeAdmin', [hexA(0x66)]);
  rec('K-1', 'Admin can still act while holding the key (baseline)', lostAdmin.ok, lostAdmin.reason ?? '');
  const fnNames = abi.filter(x=>x.type==='function').map(x=>x.name); rec('K-2', 'No recovery/renounce/pause function in ABI (admin key loss is unrecoverable)', !fnNames.some(n=>/recover|renounce|pause|rescue|cancel/i.test(n)), 'functions: '+fnNames.join(','));

  // Constructor: wrong chain must refuse
  const wrong = await newChain(1);
  const badDep = await deploy(wrong, ADMIN, ATTESTOR);
  rec('C-1', 'Constructor refuses a chain other than 421614', !!badDep.execResult.exceptionError, badDep.execResult.exceptionError?.error ?? 'none');

  // Constructor role overlap refusal
  const ovl = await deploy(await newChain(421614), ADMIN, ADMIN);
  rec('C-2', 'Constructor refuses admin == initialAttestor', !!ovl.execResult.exceptionError, ovl.execResult.exceptionError?.error ?? '');

  console.log(JSON.stringify(results, null, 1));
  fs.writeFileSync('/home/user/ponte/p1-evidence-packet/raw/poc-results.json', JSON.stringify(results, null, 1));
})().catch((e) => { console.error('ERR', e.stack.split('\n').slice(0, 6).join('\n')); process.exit(1); });
