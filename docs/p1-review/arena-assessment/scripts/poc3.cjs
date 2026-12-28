// poc3.cjs — revision 3 corrections. Supersedes poc2.cjs F1-4, F2-6, F3-4, F3-5 claims.
// poc.cjs and poc2.cjs (and their outputs) are retained unchanged for historical transparency.
const fs = require('fs');
const path = require('path');
const { Interface, keccak256, toUtf8Bytes, getAddress, AbiCoder } = require('/tmp/poc/node_modules/ethers');
const { EVM } = require('@ethereumjs/evm');
const { createCustomCommon, Mainnet, Hardfork } = require('@ethereumjs/common');
const { SimpleStateManager } = require('@ethereumjs/statemanager');
const { createAddressFromString, hexToBytes, bytesToHex } = require('@ethereumjs/util');
const ENC = AbiCoder.defaultAbiCoder();
const RAW = '/home/user/ponte/p1-evidence-packet/raw';
const OUT = process.env.OUT_DIR || '/home/user/ponte/p1-evidence-packet/independent-review-raw';
const creation = fs.readFileSync(`${RAW}/rebuilt-creation.hex`, 'utf8').trim().replace(/^0x/, '');
const manifest = JSON.parse(require('child_process').execFileSync('git', ['-C', '/tmp/p1-remediation', 'show', '3ee4da9:contracts/ponte-registry-deployment-manifest.json']).toString());
const ADMIN = manifest.roles.administrator, ATTESTOR = manifest.roles.initialAttestor;
const abi = JSON.parse(fs.readFileSync('/tmp/poc/abi.json', 'utf8'));
const iface = new Interface(abi);
const results = [];
const rec = (id, claim, pass, detail, kind = 'behaviour') => results.push({ id, kind, claim, result: pass ? 'PASS' : 'FAIL', detail });
// Notes are NOT executed checks: they record source reasoning, assumptions, or method. They never carry PASS/FAIL.
const note = (id, claim, kind) => results.push({ id, kind, claim, result: 'NOTE', detail: 'not an executed check' });
const hexA = (n) => '0x' + n.toString(16).padStart(40, '0');
const ZERO32 = '0x' + '00'.repeat(32), NOADDR = '0x' + '00'.repeat(20);
const DEAD = '0x000000000000000000000000000000000000dEaD';
const ev = (s) => keccak256(toUtf8Bytes(s));
const OUTSIDER = hexA(0xbeef);
const log = []; // every call made, for computed counts

const deployer = createAddressFromString('0x' + 'd1'.repeat(20));
const E = (x) => createAddressFromString(x);
async function freshChain() {
  return new EVM({ common: createCustomCommon({ chainId: 421614, networkId: 421614, name: 'poc3' }, Mainnet, { hardfork: Hardfork.Prague }), stateManager: new SimpleStateManager() });
}
async function deploy(evm, admin = ADMIN, attestor = ATTESTOR) {
  const r = await evm.runCall({ caller: deployer, origin: deployer, data: hexToBytes('0x' + creation + ENC.encode(['address', 'address'], [admin, attestor]).slice(2)), gasLimit: 30000000n, gasPrice: 1n });
  if (r.execResult.exceptionError) throw new Error('deploy failed');
  return r.createdAddress.toString();
}
async function call(evm, to, from, fn, args) {
  const r = await evm.runCall({ to: E(to), caller: E(from), origin: E(from), data: hexToBytes(iface.encodeFunctionData(fn, args)), gasLimit: 10000000n, gasPrice: 1n });
  const err = r.execResult.exceptionError;
  let reason = null;
  if (err) { const h = bytesToHex(r.execResult.returnValue); try { reason = iface.parseError(h)?.name ?? h.slice(0, 10); } catch { reason = h.slice(0, 10) || err.error; } }
  log.push({ from, fn, ok: !err, reason });
  return { ok: !err, reason, ret: bytesToHex(r.execResult.returnValue) };
}
async function read(evm, to, fn, args = []) {
  const r = await evm.runCall({ to: E(to), caller: E(OUTSIDER), origin: E(OUTSIDER), data: hexToBytes(iface.encodeFunctionData(fn, args)), gasLimit: 10000000n, gasPrice: 1n });
  return { raw: bytesToHex(r.execResult.returnValue), dec: iface.decodeFunctionResult(fn, bytesToHex(r.execResult.returnValue)) };
}
const addrOf = (raw) => getAddress('0x' + raw.slice(-40));

(async () => {
  // ---------- F1-4R: squatted head captured before and after revocation ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    const S = hexA(0x2222), P = ev('squat-payload'), X = ev('contested-id');
    await call(evm, reg, ADMIN, 'setAttestor', [S, true]);
    const anc = await call(evm, reg, S, 'anchor', [X, 1, 1, ZERO32, P]);
    const h1 = await read(evm, reg, 'evidenceHead', [X]);
    const h1Seq = h1.dec[0].latestSequence, h1Payload = h1.dec[0].latestPayloadHash, h1Raw = h1.raw;
    const rev = await call(evm, reg, ADMIN, 'setAttestor', [S, false]);
    const h2 = await read(evm, reg, 'evidenceHead', [X]);
    const h2Seq = h2.dec[0].latestSequence, h2Payload = h2.dec[0].latestPayloadHash;
    rec('F1-4R-a', 'Squatting attestor anchors sequence 1 on an unused ID', anc.ok, `ok=${anc.ok}`);
    rec('F1-4R-b', 'Head captured after first anchor equals (sequence 1, squatter payload) exactly', h1Seq === 1n && h1Payload === P, `latestSequence=${h1Seq} latestPayloadHash=${h1Payload}`);
    rec('F1-4R-c', 'Squatting attestor revoked by admin', rev.ok, `ok=${rev.ok}`);
    rec('F1-4R-d', 'latestSequence identical before and after revocation (exact equality)', h2Seq === h1Seq, `before=${h1Seq} after=${h2Seq}`);
    rec('F1-4R-e', 'latestPayloadHash identical before and after revocation (exact equality)', h2Payload === h1Payload, `before=${h1Payload} after=${h2Payload}`);
    rec('F1-4R-f', 'Complete returned head bytes identical before and after revocation', h2.raw === h1Raw, `bytes equal=${h2.raw === h1Raw}`);
    const legitBlocked = await call(evm, reg, ATTESTOR, 'anchor', [X, 1, 1, ZERO32, ev('intended-payload')]);
    rec('F1-4R-g', 'Intended attestor still refused sequence 1 on the squatted ID after revocation (InvalidSequence)', !legitBlocked.ok && legitBlocked.reason === 'InvalidSequence', legitBlocked.reason ?? '');
    const squatterNow = await call(evm, reg, S, 'anchor', [X, 2, 1, P, ev('squat-2')]);
    rec('F1-4R-h', 'Revoked squatter cannot extend its head (Unauthorized)', !squatterNow.ok && squatterNow.reason === 'Unauthorized', squatterNow.reason ?? '');
  }

  // ---------- F3-A: administrator lost, no pending administrator ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    const pre = await read(evm, reg, 'pendingAdmin');
    rec('F3A-0', 'Fresh deployment: pendingAdmin is zero', addrOf(pre.raw) === getAddress(NOADDR) || pre.dec[0] === NOADDR, pre.dec[0]);
    const pA = await call(evm, reg, ATTESTOR, 'proposeAdmin', [hexA(0x33)]);
    const pO = await call(evm, reg, OUTSIDER, 'proposeAdmin', [hexA(0x33)]);
    rec('F3A-1', 'Ordinary attestor cannot initiate administrator replacement (Unauthorized)', !pA.ok && pA.reason === 'Unauthorized', pA.reason ?? '');
    rec('F3A-2', 'Outsider cannot initiate administrator replacement (Unauthorized)', !pO.ok && pO.reason === 'Unauthorized', pO.reason ?? '');
    const aA = await call(evm, reg, ATTESTOR, 'acceptAdmin', []);
    const aO = await call(evm, reg, OUTSIDER, 'acceptAdmin', []);
    rec('F3A-3', 'With no pending administrator, acceptAdmin reverts for the attestor (NoPendingAdmin)', !aA.ok && aA.reason === 'NoPendingAdmin', aA.reason ?? '');
    rec('F3A-4', 'With no pending administrator, acceptAdmin reverts for an outsider (NoPendingAdmin)', !aO.ok && aO.reason === 'NoPendingAdmin', aO.reason ?? '');
    const sA = await call(evm, reg, ATTESTOR, 'setAttestor', [hexA(0x44), true]);
    rec('F3A-5', 'Ordinary attestor cannot change the attestor set (Unauthorized)', !sA.ok && sA.reason === 'Unauthorized', sA.reason ?? '');
    const adm = await read(evm, reg, 'admin');
    const pend = await read(evm, reg, 'pendingAdmin');
    rec('F3A-6', 'After all attempts: admin unchanged and pendingAdmin still zero', getAddress(adm.dec[0]) === getAddress(ADMIN) && pend.dec[0] === NOADDR, `admin=${adm.dec[0]} pending=${pend.dec[0]}`);
    const att = await call(evm, reg, ATTESTOR, 'anchor', [ev('fa-1'), 1, 1, ZERO32, ev('fa-p1')]);
    rec('F3A-7', 'Existing attestor can still anchor (no admin action needed)', att.ok, `ok=${att.ok}`);
    note('F3A-8', 'Source-reasoning: no in-contract path changes admin without a prior pending proposal by the admin (proposeAdmin is the only writer of pendingAdmin and is admin-gated; acceptAdmin cannot run with pendingAdmin zero). Source-level claim; corroborated by F3A-1..F3A-4.', 'source-reasoning');
  }

  // ---------- F3-B: administrator lost after proposing a valid candidate ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    const C = hexA(0x55);
    const prop = await call(evm, reg, ADMIN, 'proposeAdmin', [C]);
    const pendAfterProp = await read(evm, reg, 'pendingAdmin');
    rec('F3B-1', 'Admin proposes a valid candidate (not admin, not attestor) before the loss', prop.ok && pendAfterProp.dec[0] === getAddress(C), `pending=${pendAfterProp.dec[0]}`);
    const logMark = log.length; // admin is lost here: no further admin calls are made in this scenario
    const acc = await call(evm, reg, C, 'acceptAdmin', []);
    const adminCallsAfterProposal = log.slice(logMark).filter((x) => x.from === ADMIN).length;
    rec('F3B-2', 'Pending candidate calls acceptAdmin and succeeds', acc.ok, `ok=${acc.ok}`);
    rec('F3B-3', 'Computed count of original-admin transactions after the proposal is zero', adminCallsAfterProposal === 0, `adminCallsAfterProposal=${adminCallsAfterProposal}`);
    const adm = await read(evm, reg, 'admin');
    const pend = await read(evm, reg, 'pendingAdmin');
    rec('F3B-4', 'Candidate becomes admin; pendingAdmin cleared to zero', getAddress(adm.dec[0]) === getAddress(C) && pend.dec[0] === NOADDR, `admin=${adm.dec[0]} pending=${pend.dec[0]}`);
    const oldAdm = await call(evm, reg, ADMIN, 'setAttestor', [hexA(0x66), true]);
    rec('F3B-5', 'Former administrator is refused afterwards (Unauthorized)', !oldAdm.ok && oldAdm.reason === 'Unauthorized', oldAdm.reason ?? '');
    const newAdm = await call(evm, reg, C, 'setAttestor', [hexA(0x66), true]);
    rec('F3B-6', 'New administrator can administer (setAttestor succeeds)', newAdm.ok, `ok=${newAdm.ok}`);
    note('F3B-7', 'Source-reasoning: acceptAdmin checks pendingAdmin == msg.sender and not an attestor, with no admin signature, no time limit, and no expiry. The authorization is the admin\'s earlier proposal. Corroborated by F3B-2..F3B-4.', 'source-reasoning');
  }

  // ---------- F3-C: administrator lost; pending candidate's key unavailable (modelled as: candidate never calls) ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    const C = hexA(0x56);
    await call(evm, reg, ADMIN, 'proposeAdmin', [C]);
    // Model of "candidate key unavailable": no call from C is made below. This is an assumption about key custody, not something the EVM can prove.
    const aA = await call(evm, reg, ATTESTOR, 'acceptAdmin', []);
    const aO = await call(evm, reg, OUTSIDER, 'acceptAdmin', []);
    rec('F3C-1', 'Attestor cannot accept the pending handover (NotPendingAdmin)', !aA.ok && aA.reason === 'NotPendingAdmin', aA.reason ?? '');
    rec('F3C-2', 'Outsider cannot accept the pending handover (NotPendingAdmin)', !aO.ok && aO.reason === 'NotPendingAdmin', aO.reason ?? '');
    const pO = await call(evm, reg, OUTSIDER, 'proposeAdmin', [hexA(0x57)]);
    const pA = await call(evm, reg, ATTESTOR, 'proposeAdmin', [hexA(0x57)]);
    rec('F3C-3', 'Nobody other than the lost administrator can overwrite the pending candidate (Unauthorized)', !pO.ok && !pA.ok && pO.reason === 'Unauthorized' && pA.reason === 'Unauthorized', `${pO.reason}/${pA.reason}`);
    const pend = await read(evm, reg, 'pendingAdmin');
    const adm = await read(evm, reg, 'admin');
    rec('F3C-4', 'Pending candidate and admin are unchanged after refused attempts', getAddress(pend.dec[0]) === getAddress(C) && getAddress(adm.dec[0]) === getAddress(ADMIN), `pending=${pend.dec[0]} admin=${adm.dec[0]}`);
    const att = await call(evm, reg, ATTESTOR, 'anchor', [ev('fc-1'), 1, 1, ZERO32, ev('fc-p1')]);
    rec('F3C-5', 'Existing attestor can still anchor while the handover is stuck', att.ok, `ok=${att.ok}`);
    note('F3C-6', 'Source-reasoning: no expiry, cancel or timeout path exists in the source. The stuck state persists indefinitely. The EVM run covers one execution and cannot demonstrate indefinite persistence; that part is source reasoning.', 'source-reasoning');
    note('F3C-7', 'Assumption (not EVM-provable): whether C\'s private key is lost, destroyed, or held by someone is a custody fact outside the EVM. Only the on-chain consequence (no caller can accept unless it is C) is observed here.', 'assumption');
  }

  // ---------- F3-4R: computed authorization classification (replaces hard-coded F3-4) ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    const probes = {
      setAttestor: ['setAttestor', [hexA(0x70), true]],
      proposeAdmin: ['proposeAdmin', [hexA(0x71)]],
      acceptAdmin: ['acceptAdmin', []],
      anchor: ['anchor', [ev('p34'), 1, 1, ZERO32, ev('p34-p1')]],
    };
    const outcome = {};
    for (const [name, [fn, args]] of Object.entries(probes)) {
      const o = await call(evm, reg, OUTSIDER, fn, args);
      const a = fn === 'anchor' ? null : await call(evm, reg, ATTESTOR, fn, args);
      outcome[name] = { outsider: o.reason ?? 'ok', attestor: a ? (a.reason ?? 'ok') : 'n/a' };
    }
    // attestor anchor is the only write that the attestor should succeed at; run it last
    const attAnchor = await call(evm, reg, ATTESTOR, 'anchor', probes.anchor[1]);
    outcome.anchor.attestor = attAnchor.reason ?? 'ok';
    const adminOk = {
      setAttestor: (await call(evm, reg, ADMIN, 'setAttestor', [hexA(0x70), true])).ok,
      proposeAdmin: (await call(evm, reg, ADMIN, 'proposeAdmin', [hexA(0x71)])).ok,
    };
    // Classification computed from observed reasons, not written in advance.
    const classify = (name) => {
      const o = outcome[name];
      if (name === 'anchor') return o.attestor === 'ok' && o.outsider === 'Unauthorized' ? 'attestor-gated' : 'unclassified';
      if (name === 'acceptAdmin') return o.outsider === 'NoPendingAdmin' && o.attestor === 'NoPendingAdmin' ? 'no-pending precondition observed (candidate-only authorization tested separately)' : 'unclassified';
      return o.outsider === 'Unauthorized' && o.attestor === 'Unauthorized' && adminOk[name] ? 'admin-gated' : 'unclassified';
    };
    const expected = { setAttestor: 'admin-gated', proposeAdmin: 'admin-gated', acceptAdmin: 'no-pending precondition observed (candidate-only authorization tested separately)', anchor: 'attestor-gated' };
    for (const name of Object.keys(expected)) {
      const got = classify(name);
      const recId = name === 'acceptAdmin' ? 'F3-4R-acceptAdmin-precondition' : `F3-4R-${name}`;
      const recClaim = name === 'acceptAdmin' ? 'PRECONDITION ONLY: with pendingAdmin zero, acceptAdmin reverts NoPendingAdmin for an outsider and for an attestor. This does NOT test candidate-only authorization (see F3-4R-acceptAdmin-candidate-*).' : `Observed authorization class of ${name} (computed from outsider and attestor reverts and admin success)`;
      rec(recId, recClaim, got === expected[name], `outsider=${outcome[name].outsider} attestor=${outcome[name].attestor} class=${got}`);
    }
    note('F3-4R-note', 'ABI alone does not establish gating. This classification comes from executed probes, so it is observation, not an inference from function names.', 'method');
  }

  // ---------- F3-4R-acceptAdmin-candidate: candidate-only authorization on a fresh deployment ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    const C = hexA(0x58);
    const prop = await call(evm, reg, ADMIN, 'proposeAdmin', [C]);
    const pend0 = await read(evm, reg, 'pendingAdmin');
    rec('F3-4R-acceptAdmin-candidate-0', 'Administrator proposes a valid candidate; pendingAdmin equals the candidate before any acceptAdmin probe', prop.ok && getAddress(pend0.dec[0]) === getAddress(C), `pending=${pend0.dec[0]}`);
    const probeO = await call(evm, reg, OUTSIDER, 'acceptAdmin', []);
    rec('F3-4R-acceptAdmin-candidate-1', 'Outsider calling acceptAdmin with a pending candidate reverts NotPendingAdmin', !probeO.ok && probeO.reason === 'NotPendingAdmin', probeO.reason ?? 'ok');
    const probeA = await call(evm, reg, ATTESTOR, 'acceptAdmin', []);
    rec('F3-4R-acceptAdmin-candidate-2', 'Existing attestor calling acceptAdmin with a pending candidate reverts NotPendingAdmin', !probeA.ok && probeA.reason === 'NotPendingAdmin', probeA.reason ?? 'ok');
    const pend1 = await read(evm, reg, 'pendingAdmin');
    rec('F3-4R-acceptAdmin-candidate-3', 'pendingAdmin still equals the candidate after the two refused probes', getAddress(pend1.dec[0]) === getAddress(C), `pending=${pend1.dec[0]}`);
    const acc = await call(evm, reg, C, 'acceptAdmin', []);
    rec('F3-4R-acceptAdmin-candidate-4', 'Proposed candidate calling acceptAdmin succeeds', acc.ok, `ok=${acc.ok} reason=${acc.reason ?? ''}`);
    const adm = await read(evm, reg, 'admin');
    const pend2 = await read(evm, reg, 'pendingAdmin');
    rec('F3-4R-acceptAdmin-candidate-5', 'admin() equals the candidate after acceptance', getAddress(adm.dec[0]) === getAddress(C), `admin=${adm.dec[0]}`);
    rec('F3-4R-acceptAdmin-candidate-6', 'pendingAdmin() is zero after acceptance', pend2.dec[0] === NOADDR, `pending=${pend2.dec[0]}`);
  }

  // ---------- F3-5R: renamed. Outsider refusal probe. NOT a key-loss or key-compromise simulation. ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    const o = await call(evm, reg, OUTSIDER, 'anchor', [ev('f35'), 1, 1, ZERO32, ev('f35-p1')]);
    rec('F3-5R-a', 'Outsider anchor is refused (Unauthorized). Source-level probe only; it does not simulate admin-key loss or attestor-key compromise.', !o.ok && o.reason === 'Unauthorized', o.reason ?? '', 'behaviour');
    note('F3-5R-b', 'Compound administrator-loss plus attestor-compromise conclusions are source reasoning, combining F3A/F3C (admin loss, no revocation) with the assumption that an attacker holds an attestor key. They are not executed as one scenario here.', 'source-reasoning');
  }

  // ---------- F2-6R: limitation demonstration (replaces the impossible claim in F2-6) ----------
  {
    const evm = await freshChain();
    const reg = await deploy(evm);
    await call(evm, reg, ADMIN, 'proposeAdmin', [DEAD]);
    const acc = await call(evm, reg, DEAD, 'acceptAdmin', []);
    const adm = await read(evm, reg, 'admin');
    rec('F2-6R', 'LIMITATION DEMONSTRATED: the EVM lets a call originate from the burn address, so an accepted call here does not show whether anyone holds its key. This is a simulation property, not a contract vulnerability. (The original F2-6 expected a refusal and FAILED; see poc2 output.)', acc.ok && getAddress(adm.dec[0]) === getAddress(DEAD), `acceptAdmin from burn address ok=${acc.ok}; admin=${adm.dec[0]}`, 'limitation-demo');
  }

  const counts = { PASS: results.filter((r) => r.result === 'PASS').length, FAIL: results.filter((r) => r.result === 'FAIL').length };
  console.log(JSON.stringify(results, null, 1));
  console.error('summary', counts, 'total', results.length);
  fs.writeFileSync(path.join(OUT, 'poc3-results.json'), JSON.stringify(results, null, 1));
})().catch((e) => { console.error('ERR', e.stack.split('\n').slice(0, 6).join('\n')); process.exit(1); });
