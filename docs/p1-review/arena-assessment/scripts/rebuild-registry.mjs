// Offline reproducible rebuild of the pinned registry source.
// Reads sources from a git tree (the pinned commit), compiles with solc-js 0.8.28
// using the required settings, and writes the raw Standard JSON output.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const REPO = "/tmp/p1-remediation";
const PINNED = "3ee4da962517f7c6b5f6d8da68bf23fd25317bff";
const OUT = "/home/user/ponte/p1-evidence-packet/raw";
const require = createRequire(`${REPO}/contracts/package.json`);
const solc = require("solc");
const { keccak256, getBytes } = createRequire(`${REPO}/package.json`)("ethers");

const sourcePath = "src/PonteRouteDecisionEvidenceRegistry.sol";
const content = execFileSync("git", ["-C", REPO, "show", `${PINNED}:contracts/${sourcePath}`], { encoding: "utf8" });

const input = {
  language: "Solidity",
  sources: { [sourcePath]: { content } },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "prague",
    viaIR: false,
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "metadata"] } },
  },
};
const raw = solc.compile(JSON.stringify(input));
writeFileSync(`${OUT}/solc-standard-json-output.json`, raw);
const out = JSON.parse(raw);
const errors = (out.errors ?? []).filter((e) => e.severity === "error");
if (errors.length) { console.error(JSON.stringify(errors, null, 1)); process.exit(1); }
const c = out.contracts[sourcePath].PonteRouteDecisionEvidenceRegistry;
const creation = "0x" + c.evm.bytecode.object;
const runtime = "0x" + c.evm.deployedBytecode.object;
const sha = (s) => createHash("sha256").update(s).digest("hex");
const result = {
  compilerVersion: solc.version(),
  soljsSha256: sha(readFileSync(require.resolve("solc/soljson.js", { paths: [`${REPO}/contracts`] }))),
  pinnedCommit: PINNED,
  settings: input.settings,
  creationBytecodeBytes: (creation.length - 2) / 2,
  runtimeBytecodeBytes: (runtime.length - 2) / 2,
  runtimeKeccak256: keccak256(runtime),
  creationKeccak256: keccak256(creation),
  metadataHashIpfsEmbedded: c.metadata ? "present" : "absent",
  abiSha256: sha(JSON.stringify(c.abi)),
  warningsCount: (out.errors ?? []).length,
};
writeFileSync(`${OUT}/rebuild-summary.json`, JSON.stringify(result, null, 2));
writeFileSync(`${OUT}/rebuilt-creation.hex`, creation + "\n");
writeFileSync(`${OUT}/rebuilt-runtime.hex`, runtime + "\n");
console.log(JSON.stringify(result, null, 2));
