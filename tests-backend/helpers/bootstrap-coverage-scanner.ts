/**
 * Structural coverage scanner for bootstrap test safety.
 *
 * Parses a test file with the TypeScript compiler API (already a project
 * dependency) and reports every statically-visible connection to a
 * bootstrap-derived target that is not protected by the existing guard
 * layers, in SOURCE ORDER — a guard that appears later in the file (or in
 * a different function) cannot satisfy a construction that happens
 * earlier, and a destructive statement that runs before its identity
 * verification is reported even when a verification exists somewhere
 * afterwards.
 *
 * What is checked:
 *
 *  1. **Target-gate ordering** — every `new Pool` / `new Client` /
 *     `safePool` / `principalPool` construction whose configuration
 *     derives from a bootstrap origin (`bootstrapUrl`, `bootstrap`,
 *     `bootstrapParams`, `isolatedUrl`, `adminUrl`, plus intermediates
 *     declared from them, function returns that carry them, and parsed
 *     parameter objects) must either be one of the guarded factories
 *     (which assert before invoking the underlying factory) or sit AFTER
 *     an appropriate gate call in the SAME function:
 *       - bootstrap-origin → `assertDisposableBootstrapTarget` /
 *         `guardedBootstrap*`;
 *       - test-admin origin → `assertDisposableTestAdminTarget` /
 *         `guardedTestAdminClient`;
 *       - derived URLs (`.replace(…)`, `base/…` templates, or a `database`
 *         property naming another database) → the derived policy
 *         (`guardedDerivedBootstrapPool`, `deriveDisposableDatabaseUrl`,
 *         `verifyDerivedDisposableDatabase`) — a plain bootstrap assert is
 *         NOT sufficient for a derived connection.
 *
 *  2. **Server-identity ordering** — every statically-visible privileged
 *     statement (`CREATE` / `ALTER` / `DROP` / `GRANT` / `REVOKE`, which
 *     covers template clones, ownership and privilege changes) issued on a
 *     bootstrap-origin connection must be preceded — in source order — by
 *     an identity verification BOUND TO THE SAME CONNECTION (the verify
 *     call's query callback must execute on the mutating receiver, or be
 *     the file's verification helper whose internal receiver is it).
 *     Verification on some other pool does not count. Startup cleanup and
 *     teardown bodies are scanned like any other code.
 *
 *  3. **Helper-mediated mutations** — calls that hand a privileged
 *     template literal to a local helper which executes it through a
 *     parameterised `query(sql)` pass only when that helper itself
 *     performs an identity verification before running the statement.
 *
 * Connections configured for a NON-bootstrap role (an explicit `user`
 * that does not derive from a bootstrap origin, e.g. `ADMIN_ROLE`,
 * `roleName`, `ownerRole`, or a principal-presentation role argument)
 * are outside the bootstrap-role policy; each one must be listed in the
 * narrow exception table with its reason and exact source snippet —
 * there is no wildcard exemption.
 *
 * Known limits (documented, not hidden): mutations whose receiver is a
 * function parameter (e.g. `withAdmin(db => …)`) are not statically
 * attributable — those helpers verify on the connection they create
 * before invoking the callback. Interprocedural data flow beyond one
 * function-return level is not modelled.
 */

import ts from "typescript";

export type ExceptionEntry = {
  /** Test file basename, e.g. `provisioning.test.ts`. */
  file: string;
  /** Normalized construction snippet that must appear in the flagged code. */
  snippet: string;
  /** Why this specific connection is outside the bootstrap-role policy. */
  reason: string;
};

export type FindingKind =
  | "construction-without-target-gate"
  | "derived-construction-without-derived-policy"
  | "mutation-before-identity-verification"
  | "unverified-helper-mutation"
  | "identity-verified-on-different-connection";

export type CoverageFinding = {
  kind: FindingKind;
  line: number;
  detail: string;
  /** Normalized source of the flagged node, for exception matching. */
  snippet: string;
};

const ORIGIN_KINDS: Record<string, "bootstrap" | "test-admin"> = {
  bootstrapUrl: "bootstrap",
  bootstrap: "bootstrap",
  bootstrapParams: "bootstrap",
  isolatedUrl: "bootstrap",
  adminUrl: "test-admin",
};

const GATED_CALLEES = new Set([
  "guardedBootstrapPool",
  "guardedBootstrapClient",
  "guardedTestAdminClient",
  "guardedDerivedBootstrapPool",
]);

const GATE_CALLS = new Set([
  "assertDisposableBootstrapTarget",
  "assertDisposableTestAdminTarget",
  "guardedBootstrapPool",
  "guardedBootstrapClient",
  "guardedTestAdminClient",
  "guardedDerivedBootstrapPool",
  "deriveDisposableDatabaseUrl",
]);

const DERIVED_GATE_CALLS = new Set([
  "guardedDerivedBootstrapPool",
  "deriveDisposableDatabaseUrl",
  "verifyDerivedDisposableDatabase",
]);

const VERIFY_CALLS = new Set([
  "verifyDisposableBootstrapServer",
  "verifyDerivedDisposableDatabase",
]);

const CONSTRUCTION_CALLEES = new Set(["safePool", "principalPool"]);

const PRIVILEGED =
  /^(CREATE|ALTER|DROP|GRANT|REVOKE)\b/i;

type Tracked = {
  kind: "bootstrap" | "test-admin";
  derived: boolean;
  /** True when the value is known to hold a NON-bootstrap-role connection. */
  roleExempt?: boolean;
  /** Name of the origin-returning helper this value came from, if any. */
  from?: string;
  /** Database NAME (string identifier), not a URL — never URL lineage. */
  scalar?: boolean;
};

type VerifySite = {
  pos: number;
  /** Normalized receivers the verification executes on. */
  receivers: string[];
};

type Construction = {
  pos: number;
  line: number;
  snippet: string;
  tracked: Tracked;
  /** True when the connection is known NOT to authenticate as the bootstrap role. */
  roleExempt: boolean;
  derived: boolean;
  fn: ts.Node;
};

/** Collapse whitespace so exception snippets stay stable under reformatting. */
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Strip non-null assertions, optional chains and call parens for compare. */
function normalizeReceiver(text: string): string {
  return text.replace(/[!?]/g, "").replace(/\s+/g, "");
}

function calleeName(node: ts.Expression): string {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isNonNullExpression(node)) return calleeName(node.expression);
  return "";
}

function referencesOriginish(
  node: ts.Node,
  trackedNames: Set<string>,
): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && trackedNames.has(n.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function callsFunction(
  node: ts.Node,
  names: Set<string>,
): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      names.has(calleeName(n.expression))
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** Privileged SQL head of a template/string literal argument, if any. */
function privilegedHead(arg: ts.Expression): string | null {
  let text: string | null = null;
  if (ts.isTemplateExpression(arg)) {
    text = arg.head.text;
  } else if (ts.isNoSubstitutionTemplateLiteral(arg)) {
    text = arg.text;
  } else if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
    text = arg.text;
  }
  if (text === null) return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  return PRIVILEGED.test(collapsed) ? collapsed : null;
}

/** Receiver expression text of a `X.query(...)` call, if it is one. */
function queryReceiver(call: ts.CallExpression): string | null {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "query") {
    return normalizeReceiver(callee.expression.getText());
  }
  return null;
}

function findFunctionByName(
  sf: ts.SourceFile,
  name: string,
):
  | ts.FunctionDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression
  | undefined {
  let found:
    | ts.FunctionDeclaration
    | ts.ArrowFunction
    | ts.FunctionExpression
    | undefined;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) {
      found = n;
      return;
    }
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    ) {
      found = n.initializer;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

export function scanBootstrapCoverage(
  source: string,
  options: { file?: string; exceptions?: ExceptionEntry[] } = {},
): CoverageFinding[] {
  const file = options.file ?? "<anonymous>";
  const exceptions = (options.exceptions ?? []).filter((e) => e.file === file);
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const findings: CoverageFinding[] = [];

  // -------------------------------------------------------------------------
  // Pass A — origin tracking: declarations, assignments, function returns.
  // -------------------------------------------------------------------------
  const tracked = new Map<string, Tracked>();
  /** Keys that carry URL lineage (database-name bindings excluded). */
  const urlKeys = (): Set<string> =>
    new Set(
      [...tracked.entries()]
        .filter(([, v]) => !v.scalar)
        .map(([k]) => k),
    );
  const originReturning = new Map<string, Tracked>();
  // Populated after constructions are collected (see the fixpoint below);
  // declared early because trackExpr reads it when resolving `from`.
  const fnRoleExempt = new Set<string>();
  // The origin identifiers themselves are always known.
  for (const [name, kind] of Object.entries(ORIGIN_KINDS)) {
    tracked.set(name, { kind, derived: false });
  }

  const trackExpr = (
    expr: ts.Expression,
  ): Tracked | undefined => {
    // A direct origin identifier.
    if (ts.isIdentifier(expr) && ORIGIN_KINDS[expr.text]) {
      return { kind: ORIGIN_KINDS[expr.text], derived: false };
    }
    // A previously tracked intermediate (keeps its derived flag).
    if (ts.isIdentifier(expr) && tracked.has(expr.text)) {
      const entry = tracked.get(expr.text)!;
      return entry.scalar ? undefined : entry;
    }
    if (ts.isAwaitExpression(expr)) {
      return trackExpr(expr.expression);
    }
    if (ts.isNonNullExpression(expr) || ts.isAsExpression(expr)) {
      return trackExpr(expr.expression as ts.Expression);
    }
    // A call to a function known to return origin-derived values.
    if (ts.isCallExpression(expr)) {
      const name = calleeName(expr.expression);
      if (originReturning.has(name)) {
        const base = originReturning.get(name)!;
        return {
          kind: base.kind,
          // A getter that returns the origin unchanged is not a derivation;
          // helpers that rewrite URLs or hand out pools are.
          derived:
            base.derived || /\.replace\s*\(/.test(expr.getText()),
          roleExempt: fnRoleExempt.has(name),
          from: name,
        };
      }
      if (ts.isPropertyAccessExpression(expr.expression)) {
        const recv = trackExpr(expr.expression.expression as ts.Expression);
        if (recv) {
          return {
            kind: recv.kind,
            derived: true,
            roleExempt: recv.roleExempt,
            from: recv.from,
          };
        }
      }
    }
    // A property access on a tracked value (fresh.url, fresh.pool).
    if (ts.isPropertyAccessExpression(expr)) {
      const recv = trackExpr(expr.expression as ts.Expression);
      if (recv) {
        return {
          kind: recv.kind,
          derived: true,
          roleExempt: recv.roleExempt,
          from: recv.from,
        };
      }
    }
    // Anything else that embeds a tracked identifier: derived when it
    // rewrites the URL (replace / path template / concatenation).
    if (referencesOriginish(expr, urlKeys())) {
      const text = expr.getText();
      const derived =
        /\.replace\s*\(/.test(text) ||
        (ts.isTemplateExpression(expr) && /\/\$\{/.test(text)) ||
        /\+\s*["'`]/.test(text) ||
        /["'`]\s*\+/.test(text) ||
        (ts.isTemplateExpression(expr) && text.includes("/"));
      // parsePgUrl(bootstrapUrl) and friends are sources, not derivations.
      const isParse =
        ts.isCallExpression(expr) &&
        /parse/i.test(calleeName(expr.expression)) &&
        !derived;
      const exprText = expr.getText();
      const kindEntry = [...tracked.entries()].find(
        ([name, v]) =>
          !v.scalar && new RegExp(`\\b${name}\\b`).test(exprText),
      );
      const kind = kindEntry ? kindEntry[1].kind : "bootstrap";
      return {
        kind,
        derived: isParse ? false : derived,
        roleExempt: kindEntry?.[1].roleExempt,
        from: kindEntry?.[1].from,
      };
    }
    return undefined;
  };

  // Two sweeps so later declarations see earlier functions.
  for (let sweep = 0; sweep < 2; sweep += 1) {
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const value = trackExpr(node.initializer);
        if (value && ts.isIdentifier(node.name)) {
          tracked.set(node.name.text, value);
        } else if (value && ts.isObjectBindingPattern(node.name)) {
          // const { name, pool, url } = await freshDatabase(…) — every
          // bound identifier carries the helper's origin-derived values.
          for (const element of node.name.elements) {
            if (element.name && ts.isIdentifier(element.name)) {
              const elName = element.name.text;
              tracked.set(elName, {
                kind: value.kind,
                derived: true,
                roleExempt: value.roleExempt,
                from: value.from,
                scalar: /^(name|db|dbname|database|report)$/i.test(elName),
              });
            }
          }
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        const value = trackExpr(node.right);
        if (value) tracked.set(node.left.text, value);
      } else if (
        (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
        node
      ) {
        // Origin-returning functions: a `return <origin-derived expr>`.
        let fnBody: ts.Node | undefined;
        let fnName: string | undefined;
        if (ts.isFunctionDeclaration(node)) {
          fnBody = node.body;
          fnName = node.name?.text;
        } else if (
          node.initializer &&
          (ts.isArrowFunction(node.initializer) ||
            ts.isFunctionExpression(node.initializer)) &&
          ts.isIdentifier(node.name)
        ) {
          fnBody = node.initializer.body;
          fnName = node.name.text;
        }
        if (fnBody && fnName && !originReturning.has(fnName)) {
          const check = (n: ts.Node): boolean => {
            if (ts.isReturnStatement(n) && n.expression) {
              const expr = n.expression;
              if (
                referencesOriginish(expr, urlKeys()) ||
                callsFunction(expr, new Set(originReturning.keys()))
              ) {
                const t = trackExpr(expr);
                if (t) {
                  originReturning.set(fnName, {
                    kind: t.kind,
                    derived: t.derived,
                  });
                  return true;
                }
                // return { url: <origin expr> } style object literals.
                if (ts.isObjectLiteralExpression(expr)) {
                  for (const prop of expr.properties) {
                    if (
                      ts.isPropertyAssignment(prop) &&
                      (referencesOriginish(prop.initializer, urlKeys()) ||
                        callsFunction(
                          prop.initializer,
                          new Set(originReturning.keys()),
                        ))
                    ) {
                      originReturning.set(fnName, {
                        kind: "bootstrap",
                        derived: true,
                      });
                      return true;
                    }
                  }
                }
              }
            }
            return ts.forEachChild(n, check) ?? false;
          };
          check(fnBody);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  // -------------------------------------------------------------------------
  // Pass B — collect constructions, gates, verifies, helpers.
  // -------------------------------------------------------------------------
  const constructions: Construction[] = [];
  const gateSites: { pos: number; fn: ts.Node; name: string }[] = [];
  const verifySites: VerifySite[] = [];
  const aliasReceivers = new Map<string, string[]>();
  const deferredHelpers = new Map<
    string,
    { hasVerify: boolean; sqlParamIndex: number }
  >();

  const enclosingFunction = (node: ts.Node): ts.Node => {
    let current: ts.Node = node;
    while (current.parent) {
      if (
        ts.isFunctionDeclaration(current) ||
        ts.isArrowFunction(current) ||
        ts.isFunctionExpression(current) ||
        ts.isMethodDeclaration(current)
      ) {
        return current;
      }
      current = current.parent;
    }
    return sf;
  };

  const extractVerifyReceivers = (call: ts.CallExpression): string[] => {
    const name = calleeName(call.expression);
    const receivers: string[] = [];
    // (url, query) or (url, name, query) — the query argument is an arrow
    // whose body executes on the verified connection.
    for (const arg of call.arguments) {
      if (
        (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) &&
        arg.body
      ) {
        const scan = (n: ts.Node): void => {
          if (ts.isCallExpression(n)) {
            const recv = queryReceiver(n);
            if (recv) receivers.push(recv);
          }
          ts.forEachChild(n, scan);
        };
        scan(arg.body);
      }
    }
    return receivers;
  };

  const visitB = (node: ts.Node): void => {
    // Gate calls and constructions (both `f(…)` and `new X(…)`).
    const callLike: ts.CallExpression | ts.NewExpression | undefined =
      ts.isCallExpression(node)
        ? node
        : ts.isNewExpression(node)
          ? node
          : undefined;
    if (callLike) {
      const name = callLike.expression ? calleeName(callLike.expression) : "";
      const args = callLike.arguments ?? [];
      if (ts.isCallExpression(callLike)) {
      if (GATE_CALLS.has(name)) {
        gateSites.push({
          pos: callLike.getStart(sf),
          fn: enclosingFunction(callLike),
          name,
        });
      }
      if (VERIFY_CALLS.has(name)) {
        verifySites.push({
          pos: callLike.getStart(sf),
          receivers: extractVerifyReceivers(callLike),
        });
      }
      // Zero-argument verification helpers (verifyBootstrap) act as
      // verifies bound to their internal receiver.
      if (
        VERIFY_CALLS.size > 0 &&
        !callLike.arguments.length &&
        aliasReceivers.has(name)
      ) {
        verifySites.push({
          pos: callLike.getStart(sf),
          receivers: aliasReceivers.get(name)!,
        });
      }

      } // end `isCallExpression(callLike)` — gates/verifies/aliases.

      // Constructions (calls and `new`).
      const isNew =
        ts.isNewExpression(callLike) &&
        ["Pool", "Client"].includes(name);
      const isKnownCall = ts.isCallExpression(callLike) && CONSTRUCTION_CALLEES.has(name);
      const isObjectFactory =
        ts.isCallExpression(callLike) &&
        args.length > 0 &&
        ts.isObjectLiteralExpression(args[0]) &&
        args[0].properties.some(
          (p) =>
            ts.isPropertyAssignment(p) &&
            ts.isIdentifier(p.name) &&
            (p.name.text === "connectionString" || p.name.text === "host"),
        );
      const looksLikeConstruction =
        (isNew || isKnownCall || isObjectFactory) && !GATED_CALLEES.has(name);

      if (looksLikeConstruction) {
        const config = args[0];
        let origin: Tracked | undefined;
        let roleExempt = false;
        let derived = false;
        if (config && ts.isObjectLiteralExpression(config)) {
          let userTracked: Tracked | undefined;
          let hasUser = false;
          let dbProp: ts.Expression | undefined;
          let csProp: ts.Expression | undefined;
          let hostProp: ts.Expression | undefined;
          for (const prop of config.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const key = ts.isIdentifier(prop.name)
              ? prop.name.text
              : prop.name.getText();
            if (key === "user") {
              hasUser = true;
              userTracked = trackExpr(prop.initializer);
            } else if (key === "database") dbProp = prop.initializer;
            else if (key === "connectionString") csProp = prop.initializer;
            else if (key === "host") hostProp = prop.initializer;
          }
          const base = csProp
            ? trackExpr(csProp)
            : hostProp
              ? trackExpr(hostProp)
              : undefined;
          if (base) {
            origin = { kind: base.kind, derived: base.derived };
            if (csProp) {
              const text = csProp.getText();
              if (
                /\.replace\s*\(/.test(text) ||
                (ts.isTemplateExpression(csProp) && text.includes("/")) ||
                base.derived
              ) {
                derived = true;
              }
            } else if (hostProp) {
              // Params-style: derived when the database is not the
              // bootstrap database itself (no `pathname` derivation).
              derived = Boolean(
                dbProp && !dbProp.getText().includes("pathname"),
              );
            }
            if (name === "principalPool") {
              // Authenticates from the URL argument, then SET ROLE — the
              // auth role is the URL's, so this is bootstrap-role.
              roleExempt = false;
            } else if (hasUser) {
              roleExempt = userTracked === undefined;
            }
          } else if (hasUser) {
            // host/port with no origin reference at all — not ours.
            roleExempt = true;
          }
        } else if (config) {
          // principalPool(url, role) — first argument carries the origin.
          const first = args[0];
          if (first) origin = trackExpr(first);
        }
        if (origin) {
          constructions.push({
            pos: callLike.getStart(sf),
            line: sf.getLineAndCharacterOfPosition(callLike.getStart(sf)).line + 1,
            snippet: normalize(callLike.getText()),
            tracked: origin,
            roleExempt,
            derived,
            fn: enclosingFunction(callLike),
          });
        }
      }
    }

    // Deferred-mutator helpers: local functions that run `param.query(sql)`
    // or `param.query(sql, …)` for a parameter `sql`.
    if (
      (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node)) &&
      node.parameters.length > 0
    ) {
      const paramNames = new Set(node.parameters.map((p) => p.getText()));
      let deferred = false;
      let hasVerify = false;
      const scan = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const name = calleeName(n.expression);
          if (VERIFY_CALLS.has(name)) hasVerify = true;
          const recv = queryReceiver(n);
          if (recv && n.arguments.length > 0) {
            const firstArg = n.arguments[0];
            if (
              ts.isIdentifier(firstArg) &&
              paramNames.has(firstArg.text)
            ) {
              deferred = true;
            }
          }
        }
        ts.forEachChild(n, scan);
      };
      scan(node);
      if (deferred && ts.isFunctionDeclaration(node) && node.name) {
        const sqlIndex = node.parameters.findIndex((p) =>
          /sql|statement|text/i.test(p.getText()),
        );
        deferredHelpers.set(node.name.text, {
          hasVerify,
          sqlParamIndex: sqlIndex >= 0 ? sqlIndex : node.parameters.length - 1,
        });
      }
    }

    ts.forEachChild(node, visitB);
  };
  visitB(sf);

  // Verification helpers: zero-arg aliases (verifyBootstrap) bind their
  // internal receiver; parameterised helpers (verifyIsolatedServer(pool))
  // bind the connection argument the caller passes.
  const paramVerifyHelpers = new Map<
    string,
    { paramName: string; index: number }
  >();
  const scanVerifyHelpers = (node: ts.Node): void => {
    let fn:
      | ts.FunctionDeclaration
      | ts.ArrowFunction
      | ts.FunctionExpression
      | undefined;
    let fnName: string | undefined;
    if (ts.isFunctionDeclaration(node) && node.name) {
      fn = node;
      fnName = node.name.text;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      fn = node.initializer;
      fnName = node.name.text;
    }
    if (fn && fnName && /^verify/.test(fnName)) {
      let zeroArgReceivers: string[] | undefined;
      let paramVerify:
        | { paramName: string; index: number }
        | undefined;
      const scan = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const called = calleeName(n.expression);
          if (VERIFY_CALLS.has(called)) {
            const receivers = extractVerifyReceivers(n);
            if (fn!.parameters.length === 0 && receivers.length) {
              zeroArgReceivers = receivers;
            }
            // A receiver that IS one of this function's parameters makes
            // the helper a parameterised verifier for that connection.
            for (const recv of receivers) {
              const idx = fn!.parameters.findIndex(
                (p) =>
                  ts.isIdentifier(p.name) && p.name.text === recv,
              );
              if (idx >= 0 && !paramVerify) {
                paramVerify = {
                  paramName: recv,
                  index: idx,
                };
              }
            }
          }
        }
        ts.forEachChild(n, scan);
      };
      scan(fn);
      if (zeroArgReceivers && fn.parameters.length === 0) {
        aliasReceivers.set(fnName, zeroArgReceivers);
      }
      if (paramVerify) {
        paramVerifyHelpers.set(fnName, paramVerify);
      }
    }
    ts.forEachChild(node, scanVerifyHelpers);
  };
  scanVerifyHelpers(sf);

  // Call sites of parameterised verification helpers verify the argument
  // they were given, at the call position.
  const registerParamVerifyCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const helper = paramVerifyHelpers.get(name);
      if (helper) {
        const arg = node.arguments[helper.index];
        if (arg) {
          verifySites.push({
            pos: node.getStart(sf),
            receivers: [normalizeReceiver(arg.getText())],
          });
        }
      }
    }
    ts.forEachChild(node, registerParamVerifyCalls);
  };
  registerParamVerifyCalls(sf);
  // Re-scan for alias CALLS now that aliases are known.
  const aliasCallSites: { pos: number; receivers: string[] }[] = [];
  const visitAliases = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      !node.arguments.length &&
      aliasReceivers.has(calleeName(node.expression))
    ) {
      aliasCallSites.push({
        pos: node.getStart(sf),
        receivers: aliasReceivers.get(node.expression.getText()) ?? [],
      });
    }
    ts.forEachChild(node, visitAliases);
  };
  visitAliases(sf);
  for (const site of aliasCallSites) {
    verifySites.push({ pos: site.pos, receivers: site.receivers });
  }

  // A helper returns a NON-bootstrap-role connection when its body builds
  // one (or it delegates to a helper that does): `const { pool } =
  // await provisionFresh()` must inherit the exemption of the pool that
  // createFreshDb() constructs for the admin role.
  const enclosingFunctionName = (node: ts.Node): string | undefined => {
    let current: ts.Node = node;
    while (current.parent) {
      if (ts.isFunctionDeclaration(current)) return current.name?.text;
      if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
        let up: ts.Node | undefined = current.parent;
        while (up) {
          if (ts.isVariableDeclaration(up) && ts.isIdentifier(up.name)) {
            return up.name.text;
          }
          if (ts.isFunctionDeclaration(up)) return up.name?.text;
          up = up.parent;
        }
        return undefined;
      }
      current = current.parent;
    }
    return undefined;
  };
  for (const c of constructions) {
    if (c.roleExempt) {
      const fnName = enclosingFunctionName(c.fn);
      if (fnName) fnRoleExempt.add(fnName);
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const name of [...originReturning.keys()]) {
      if (fnRoleExempt.has(name)) continue;
      const fnNode = findFunctionByName(sf, name);
      if (!fnNode || !("body" in fnNode) || !fnNode.body) continue;
      let callsExempt = false;
      const visit = (n: ts.Node): boolean => {
        if (
          ts.isCallExpression(n) &&
          fnRoleExempt.has(calleeName(n.expression))
        ) {
          callsExempt = true;
          return true;
        }
        return ts.forEachChild(n, visit) ?? false;
      };
      visit(fnNode.body);
      if (callsExempt) {
        fnRoleExempt.add(name);
        changed = true;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Pass C — rule1: gate ordering per construction.
  // -------------------------------------------------------------------------
  const exceptionMatched = (snippet: string): ExceptionEntry | undefined =>
    exceptions.find((e) => snippet.includes(e.snippet));

  for (const c of constructions) {
    if (c.roleExempt) {
      if (!exceptionMatched(c.snippet)) {
        findings.push({
          kind: "construction-without-target-gate",
          line: c.line,
          detail:
            "connection configured outside the bootstrap role is not listed " +
            "in the narrow exception table",
          snippet: c.snippet,
        });
      }
      continue;
    }
    const gatesInScope = gateSites.filter(
      (g) => g.fn === c.fn && g.pos < c.pos,
    );
    const hasGate =
      c.derived
        ? gatesInScope.some((g) => DERIVED_GATE_CALLS.has(g.name))
        : gatesInScope.some((g) => GATE_CALLS.has(g.name));
    if (hasGate) continue;
    if (exceptionMatched(c.snippet)) continue;
    findings.push({
      kind: c.derived
        ? "derived-construction-without-derived-policy"
        : "construction-without-target-gate",
      line: c.line,
      detail: c.derived
        ? "derived connection is not created through (or gated by) the " +
          "derived-disposable-database policy before the factory runs"
        : "no target-gate call precedes this construction in the same function",
      snippet: c.snippet,
    });
  }

  // -------------------------------------------------------------------------
  // Pass D — rule2/3: privileged mutations need same-connection verifies.
  // -------------------------------------------------------------------------
  // Position-aware variable state: the same name can be bound in
  // different functions, so every lookup resolves the most recent
  // binding at or before the use site.
  type VarEntry = {
    pos: number;
    /** Pool identity: the variable itself, or its connect() parent. */
    pool: string;
    /** connect() chains resolve exemption from their parent binding. */
    connectOf?: string;
    /** Origin-returning helper this value came from, if any. */
    from?: string;
    /** Direct exemption recorded at a construction site. */
    roleExempt?: boolean;
  };
  const varHistory = new Map<string, VarEntry[]>();
  const recordVar = (
    name: string,
    pos: number,
    entry: Omit<VarEntry, "pos">,
  ): void => {
    const list = varHistory.get(name) ?? [];
    list.push({ pos, ...entry });
    varHistory.set(name, list);
  };
  const bindingBefore = (
    name: string,
    pos: number,
  ): VarEntry | undefined => {
    const list = varHistory.get(name);
    if (!list) return undefined;
    let best: VarEntry | undefined;
    for (const e of list) if (e.pos <= pos) best = e;
    return best;
  };
  const entryExempt = (e: VarEntry | undefined, pos: number, depth = 0): boolean => {
    if (!e) return false;
    if (e.connectOf && depth < 3) {
      return entryExempt(bindingBefore(e.connectOf, pos), pos, depth + 1);
    }
    if (e.from) return fnRoleExempt.has(e.from);
    return e.roleExempt ?? false;
  };
  const trackedFallback = (name: string): VarEntry | undefined => {
    const t = tracked.get(name);
    if (!t) return undefined;
    return {
      pos: 0,
      pool: name,
      from: t.from,
      roleExempt: t.roleExempt,
    };
  };

  // Bindings: `x = safePool(…)`, `const x = await p.connect()`, etc.
  const considerBinding = (
    name: string,
    pos: number,
    expr: ts.Expression,
  ): void => {
    const unwrapped = ts.isAwaitExpression(expr) ? expr.expression : expr;
    if (ts.isCallExpression(unwrapped)) {
      const callee = calleeName(unwrapped.expression);
      if (GATED_CALLEES.has(callee) || CONSTRUCTION_CALLEES.has(callee)) {
        const c = constructions.find(
          (x) => x.pos === unwrapped.getStart(sf),
        );
        recordVar(name, pos, {
          pool: name,
          roleExempt: c?.roleExempt ?? false,
        });
        return;
      }
      if (
        callee === "connect" &&
        unwrapped.arguments.length === 0 &&
        ts.isPropertyAccessExpression(unwrapped.expression)
      ) {
        const parent = normalizeReceiver(
          unwrapped.expression.expression.getText(),
        );
        recordVar(name, pos, { pool: name, connectOf: parent });
        return;
      }
      if (originReturning.has(callee)) {
        recordVar(name, pos, { pool: name, from: callee });
        return;
      }
    }
    const t = tracked.get(name);
    if (t) {
      recordVar(name, pos, {
        pool: name,
        from: t.from,
        roleExempt: t.roleExempt,
      });
    }
  };

  const stateScan = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      considerBinding(node.left.text, node.getStart(sf), node.right);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      considerBinding(node.name.text, node.getStart(sf), node.initializer);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer
    ) {
      const init = ts.isAwaitExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      if (ts.isCallExpression(init)) {
        const callee = calleeName(init.expression);
        const from = originReturning.has(callee) ? callee : undefined;
        const exempt = originReturning.has(callee)
          ? fnRoleExempt.has(callee)
          : undefined;
        for (const el of node.name.elements) {
          if (el.name && ts.isIdentifier(el.name)) {
            recordVar(el.name.text, node.getStart(sf), {
              pool: el.name.text,
              from,
              roleExempt: exempt,
            });
          }
        }
      }
    }
    ts.forEachChild(node, stateScan);
  };
  stateScan(sf);

  // Receiver resolution at a use position.
  const resolveEntry = (
    receiver: string,
    pos: number,
  ): VarEntry | undefined => {
    const exact = bindingBefore(receiver, pos) ?? trackedFallback(receiver);
    if (exact) return exact;
    const dot = receiver.lastIndexOf(".");
    if (dot > 0) {
      const root = receiver.slice(0, dot);
      const rootEntry = bindingBefore(root, pos) ?? trackedFallback(root);
      if (rootEntry) return { ...rootEntry, pool: receiver };
    }
    return undefined;
  };

  const resolveReceiverPool = (receiver: string, pos: number): string | null =>
    resolveEntry(receiver, pos)?.pool ?? null;

  const verifyBinds = (receivers: string[], target: string): boolean =>
    receivers.some((r) => r === target);

  const isRoleExemptReceiver = (receiver: string, pos: number): boolean =>
    entryExempt(resolveEntry(receiver, pos), pos);

  const visitD = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const pos = node.getStart(sf);
      const line = sf.getLineAndCharacterOfPosition(pos).line + 1;

      // Direct privileged mutation on a tracked receiver.
      const recv = queryReceiver(node);
      if (recv && node.arguments.length > 0) {
        const head = privilegedHead(node.arguments[0]);
        const pool = resolveReceiverPool(recv, pos);
        if (head && pool && !isRoleExemptReceiver(recv, pos)) {
          const before = verifySites.filter(
            (v) => v.pos < pos && verifyBinds(v.receivers, recv),
          );
          if (!before.length) {
            // A verify bound to the pool counts for a connect()-derived
            // receiver only when it executes on that same client — it does
            // not; require the receiver itself.
            findings.push({
              kind: "mutation-before-identity-verification",
              line,
              detail:
                `${head.slice(0, 60)}… runs on \`${recv}\` with no identity ` +
                "verification bound to that connection before it",
              snippet: normalize(node.getText()).slice(0, 200),
            });
          }
        }
      }

      // Helper-mediated privileged mutation.
      if (deferredHelpers.has(name)) {
        const helper = deferredHelpers.get(name)!;
        const privilegedArg = node.arguments.find(
          (a) => privilegedHead(a) !== null,
        );
        if (privilegedArg) {
          const firstArg = node.arguments[0];
          const receiverPool =
            firstArg && ts.isIdentifier(firstArg)
              ? resolveReceiverPool(firstArg.text, pos)
              : null;
          const exempt =
            firstArg &&
            ts.isIdentifier(firstArg) &&
            isRoleExemptReceiver(firstArg.text, pos);
          if (!helper.hasVerify && receiverPool && !exempt) {
            findings.push({
              kind: "unverified-helper-mutation",
              line,
              detail:
                `privileged statement passed to \`${name}()\`, which runs it ` +
                "through a parameterised query without an identity " +
                "verification on that connection",
              snippet: normalize(node.getText()).slice(0, 200),
            });
          }
        }
      }
    }
    ts.forEachChild(node, visitD);
  };
  visitD(sf);

  // -------------------------------------------------------------------------
  // Sort and return.
  // -------------------------------------------------------------------------
  findings.sort((a, b) => a.line - b.line);
  return findings;
}
