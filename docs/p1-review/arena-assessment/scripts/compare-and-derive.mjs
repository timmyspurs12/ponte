import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
const REPO = "/tmp/p1-remediation";
const RAW = "/home/user/ponte/p1-evidence-packet/raw";
const require = createRequire(`${REPO}/package.json`);
const { keccak256, AbiCoder, getAddress } = require("ethers");
const artifact = JSON.parse(readFileSync(`${REPO}/contracts/out/PonteRouteDecisionEvidenceRegistry.sol/PonteRouteDecisionEvidenceRegistry.json`, "utf8"));
const rebuiltCreation = readFileSync(`${RAW}/rebuilt-creation.hex`, "utf8").trim();
const rebuiltRuntime = readFileSync(`${RAW}/rebuilt-runtime.hex`, "utf8").trim();
const manifest = JSON.parse(readFileSync(`${REPO}/contracts/ponte-registry-deployment-manifest.json`, "utf8"));
const canonical = (v) => JSON.stringify(v, (k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x);
const outCreation = artifact.bytecode.object.startsWith("0x") ? artifact.bytecode.object : "0x" + artifact.bytecode.object;
const outRuntime = artifact.deployedBytecode.object.startsWith("0x") ? artifact.deployedBytecode.object : "0x" + artifact.deployedBytecode.object;
// ABI rule: each entry is canonicalised (object keys sorted recursively); the two
// multisets of entries are compared order-insensitively. solc and Foundry emit the
// same 26 entries in different orders, so an order-sensitive comparison is not meaningful.
const solcAbi = JSON.parse(readFileSync(`${RAW}/solc-standard-json-output.json`, "utf8")).contracts["src/PonteRouteDecisionEvidenceRegistry.sol"].PonteRouteDecisionEvidenceRegistry.abi;
const abiSame = JSON.stringify(artifact.abi.map(canonical).sort()) === JSON.stringify(solcAbi.map(canonical).sort());
const admin = getAddress(manifest.roles.administrator);
const attestor = getAddress(manifest.roles.initialAttestor);
const args = AbiCoder.defaultAbiCoder().encode(["address", "address"], [admin, attestor]);
const deploymentInput = rebuiltCreation + args.slice(2);
const result = {
  rebuiltCreationEqualsFoundryArtifact: rebuiltCreation.toLowerCase() === outCreation.toLowerCase(),
  rebuiltRuntimeEqualsFoundryArtifact: rebuiltRuntime.toLowerCase() === outRuntime.toLowerCase(),
  creationBytes: (rebuiltCreation.length - 2) / 2,
  runtimeBytes: (rebuiltRuntime.length - 2) / 2,
  foundryCreationKeccak: keccak256(outCreation),
  foundryRuntimeKeccak: keccak256(outRuntime),
  runtimeKeccakMatchesManifest: keccak256(rebuiltRuntime) === manifest.deployment.runtimeBytecodeHash,
  manifestRuntimeBytecodeHash: manifest.deployment.runtimeBytecodeHash,
  abiCanonicalEqualsFoundry: abiSame,
  constructorArgs: { initialAdmin: admin, initialAttestor: attestor, abiEncoded: "0x" + args.slice(2) },
  constructorArgsBytes: 64,
  deploymentInputBytes: (deploymentInput.length - 2) / 2,
  deploymentInputKeccak256: keccak256(deploymentInput),
  note: "Deployment input is derived offline from rebuilt creation bytecode plus manifest constructor args. It is NOT compared with the on-chain transaction input, which requires RPC (NOT VERIFIED).",
};
writeFileSync(`${RAW}/compare-and-derive.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
