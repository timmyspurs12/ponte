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
 *     `bootstrapParams`, `isolatedUrl`, `adminUrl`, environment-variable
 *     aliases of `PONTE_BOOTSTRAP_DATABASE_URL` /
 *     `PONTE_TEST_ADMIN_DATABASE_URL` /
 *     `PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL`, plus intermediates
 *     declared from them, function returns that carry them, parsed
 *     parameter objects, and intermediate/spread configuration objects)
 *     must either be one of the guarded factories (which assert before
 *     invoking the underlying factory) or sit AFTER an appropriate gate
 *     call in the SAME function:
 *       - bootstrap-origin → `assertDisposableBootstrapTarget` /
 *         `guardedBootstrap*`;
 *       - test-admin origin → `assertDisposableTestAdminTarget` /
 *         `guardedTestAdminClient`;
 *       - derived URLs (`.replace(…)`, `base/…` templates, or a `database`
 *         property naming another database) → the derived policy WITH
 *         RESULT FLOW: a `deriveDisposableDatabaseUrl()` call only gates
 *         constructions that actually consume its returned value (directly
 *         or through tracked intermediate variables); a call whose result
 *         is discarded gates nothing, and a check whose database name or
 *         source URL differs from the construction's does not count. A
 *         plain bootstrap assert is NOT sufficient for a derived
 *         connection.
 *
 *  2. **Server-identity ordering** — every statically-visible privileged
 *     statement (`CREATE` / `ALTER` / `DROP` / `GRANT` / `REVOKE`, which
 *     covers template clones, ownership and privilege changes) issued on a
 *     bootstrap-origin connection must be preceded — on EVERY path that
 *     reaches the mutation — by an identity verification BOUND TO THE
 *     SAME CONNECTION and EXECUTED (awaited) before it:
 *       - a verification inside a function declaration only counts at an
 *         invocation site that the scanner can see, is awaited, and whose
 *         receivers bind to the mutating connection;
 *       - an unawaited, fire-and-forget, or swallowed verification never
 *         counts;
 *       - the verification must DOMINATE the mutation: same function,
 *         same or enclosing block (a verification inside an `if` branch,
 *         conditional expression, or callback does not cover a mutation
 *         outside it; a verification inside a `try` block covers a
 *         mutation in that same `try` block);
 *       - pools created by the guarded factories carry the runtime
 *         per-physical-connection `onConnect` identity hook, so mutations
 *         through such a pool (or its `connect()` clients) are covered by
 *         that verified-pool mechanism even without a separate probe; a
 *         one-off `pool.query()` probe on an UNGUARDED pool does not
 *         prove the identity of every other physical connection.
 *     Verification on some other pool does not count. Startup cleanup and
 *     teardown bodies are scanned like any other code.
 *
 *  3. **Helper-mediated mutations** — calls that hand a privileged
 *     statement (literal, template, or tracked SQL variable) to a local
 *     helper which executes it through a parameterised `query(sql)` pass
 *     only when that helper itself performs an identity verification
 *     before running the statement.
 *
 *  4. **SQL classification** — privileged SQL is recognised from string /
 *     template literals, statically resolvable SQL variables (simple
 *     assignments, constants, safe literal composition), and template
 *     heads before the first substitution. A query on a tracked
 *     bootstrap-derived connection whose mutating nature cannot be
 *     established statically is reported as
 *     `unclassified-query-on-derived-connection` unless it is routed
 *     through a verified helper; queries inside identity-verification
 *     callbacks are the verification SQL itself and are exempt. Known
 *     limitation: SQL assembled dynamically beyond simple composition is
 *     never assumed safe — it must be re-routed through a verified
 *     helper or made statically resolvable.
 *
 * Connections configured for a NON-bootstrap role: an explicit `user`
 * exempts a construction only when the scanner can INDEPENDENTLY
 * establish the role is not `ponte` (an in-file string constant, a
 * passed-in `roleConstants` map such as `AIVEN_ADMIN_ROLE`, or a
 * template whose static head can never equal `ponte`). An unresolved
 * `user` value never qualifies. Proven-role constructions still need
 * endpoint authority (a gate in the same function or a narrow exception
 * entry) and, where they issue privileged mutations, a same-connection
 * identity verification carrying that exact `expectedRole`. There is no
 * wildcard exemption.
 *
 * Known limits (documented, not hidden): mutations whose receiver is a
 * function parameter (e.g. `withAdmin(db => …)`) are not statically
 * attributable — those helpers verify on the connection they create
 * before invoking the callback. Interprocedural data flow beyond one
 * function-return level is not modelled. Physical-connection guarantees
 * come from the guarded pools' runtime `onConnect` hook, not from this
 * static analysis.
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
  | "identity-verified-on-different-connection"
  | "unclassified-query-on-derived-connection";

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

/**
 * Environment-variable aliases: any declaration initialised from these
 * `process.env` reads becomes an origin under whatever name the file
 * chose, so a new bootstrap suite cannot dodge the scanner by renaming
 * its variable.
 */
const ENV_ORIGIN_ALIASES: Record<string, "bootstrap" | "test-admin"> = {
  PONTE_BOOTSTRAP_DATABASE_URL: "bootstrap",
  PONTE_ISOLATED_REWRAP_AUTH_DATABASE_URL: "bootstrap",
  PONTE_TEST_ADMIN_DATABASE_URL: "test-admin",
};

const GATED_CALLEES = new Set([
  "guardedBootstrapPool",
  "guardedBootstrapClient",
  "guardedTestAdminClient",
  "guardedDerivedBootstrapPool",
  "guardedDerivedBootstrapClient",
]);

const GATE_CALLS = new Set([
  "assertDisposableBootstrapTarget",
  "assertDisposableTestAdminTarget",
  "guardedBootstrapPool",
  "guardedBootstrapClient",
  "guardedTestAdminClient",
  "guardedDerivedBootstrapPool",
  "guardedDerivedBootstrapClient",
  "deriveDisposableDatabaseUrl",
]);

/** Guarded factories that construct a pool carrying the onConnect hook. */
const HOOKED_POOL_FACTORIES = new Set([
  "guardedBootstrapPool",
  "guardedDerivedBootstrapPool",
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
  /** True when the value is INDEPENDENTLY known to hold a NON-bootstrap-role connection. */
  roleExempt?: boolean;
  /** Name of the origin-returning helper this value came from, if any. */
  from?: string;
  /** Database NAME (string identifier), not a URL — never URL lineage. */
  scalar?: boolean;
};

/**
 * One step on the statement ancestry from an enclosing function body down
 * to a statement: the child statement, its parent node, and the control
 * branch key connecting them (`block`, `if:then`, `if:else`, `try:try`,
 * `try:catch`, `try:finally`, `loop:body`, `switch:caseN`, …). Used for
 * conservative dominance: a verification counts only when its path is a
 * prefix of the mutation's path (ancestor block) or both sit in the SAME
 * block in source order.
 */
type PathEntry = {
  child: ts.Node;
  parent: ts.Node;
  key: string;
};

type VerifySite = {
  pos: number;
  /** Normalized receivers the verification executes on. */
  receivers: string[];
  /** Function (or source file) the verification was registered in. */
  fn: ts.Node;
  /** Statement ancestry from `fn` down to the verification site. */
  path: PathEntry[];
  /** `expectedRole` option text when the call pins a non-default role. */
  expectedRole?: string;
};

type Construction = {
  pos: number;
  line: number;
  snippet: string;
  tracked: Tracked;
  /** True when the connection is INDEPENDENTLY known NOT to authenticate as the bootstrap role. */
  roleExempt: boolean;
  derived: boolean;
  fn: ts.Node;
  /** Source text of the configuration argument (derived-gate matching). */
  configText: string;
  /** Resolved configuration AST node (result-flow analysis, Issue 1). */
  configNode?: ts.Node;
  /** Normalized `user` property expression text when a user is configured. */
  userText?: string;
  /**
   * When `roleExempt`: the established role — a literal, an in-file
   * constant's value, or the identifier whose value is independently
   * known to differ from `ponte`.
   */
  provenRole?: string;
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
  options: {
    file?: string;
    exceptions?: ExceptionEntry[];
    /**
     * Role constants imported from elsewhere in the repo (name → literal),
     * so an imported `AIVEN_ADMIN_ROLE` can be proven different from
     * `ponte` without trusting a scanner exception.
     */
    roleConstants?: Record<string, string>;
  } = {},
): CoverageFinding[] {
  const file = options.file ?? "<anonymous>";
  const exceptions = (options.exceptions ?? []).filter((e) => e.file === file);
  const roleConstants = options.roleConstants ?? {};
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

  /** In-file string constants (role literals, SQL literals, …). */
  const constLiterals = new Map<string, string>();
  /**
   * Statically resolvable SQL values (Issue 4C): name → resolved text plus
   * its privileged classification (`true` privileged, `false` a known
   * non-privileged head, `null` unclassifiable).
   */
  const sqlVars = new Map<string, { text: string; privileged: boolean | null }>();
  /** Object-literal configurations by variable name (Issue 4A). */
  const configLiterals = new Map<string, ts.ObjectLiteralExpression>();
  /** Post-declaration property assignments: `config.host = …`. */
  const configProps = new Map<
    string,
    { prop: string; expr: ts.Expression; pos: number }[]
  >();
  /**
   * Result-flow for derived-policy checks (Issue 1, Round-12): every
   * BINDING EVENT of a name — a derive result, an alias of one, or an
   * INVALIDATION (any redeclaration/reassignment not proven to originate
   * from the same derived-policy call, plus parameters that shadow the
   * name). Each event carries the span of its declaring scope, so a
   * derivation in one function can never authorize a same-named variable
   * used elsewhere.
   */
  type DeriveBinding = {
    name: string;
    pos: number;
    /** Absent = invalidation: the name no longer holds a derive result. */
    call?: ts.CallExpression;
    scopeStart: number;
    scopeEnd: number;
  };
  const deriveBindings: DeriveBinding[] = [];

  /** Span of the nearest enclosing function, or the whole source file. */
  const scopeSpan = (node: ts.Node): { start: number; end: number } => {
    let current: ts.Node = node;
    while (current.parent) {
      const p = current.parent;
      if (
        ts.isFunctionDeclaration(p) ||
        ts.isArrowFunction(p) ||
        ts.isFunctionExpression(p) ||
        ts.isMethodDeclaration(p)
      ) {
        return { start: p.getStart(sf), end: p.getEnd() };
      }
      current = p;
    }
    return { start: 0, end: sf.getEnd() };
  };

  /**
   * The derive call `name` still holds at `pos`: the most recent binding
   * event that precedes `pos` AND whose declaring scope contains `pos`.
   * Reassignment, redeclaration, shadowing parameters, and derivations
   * outside their scope all yield `undefined`.
   */
  const deriveResultAt = (
    name: string,
    pos: number,
  ): ts.CallExpression | undefined => {
    let best: DeriveBinding | undefined;
    for (const b of deriveBindings) {
      if (b.name !== name || b.pos > pos) continue;
      if (pos < b.scopeStart || pos > b.scopeEnd) continue;
      best = b;
    }
    return best?.call;
  };

  /** Literal value of an expression when it is statically a string. */
  const literalValue = (expr: ts.Expression): string | undefined => {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return expr.text;
    }
    if (ts.isIdentifier(expr)) return constLiterals.get(expr.text);
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isNonNullExpression(expr)
    ) {
      return literalValue(expr.expression);
    }
    return undefined;
  };

  /** True when a proven non-`ponte` role can be established for `expr`. */
  const provenNonBootstrapRole = (expr: ts.Expression): string | undefined => {
    const lit = literalValue(expr);
    if (lit !== undefined) return lit !== "ponte" ? lit : undefined;
    if (ts.isIdentifier(expr) && roleConstants[expr.text] !== undefined) {
      const v = roleConstants[expr.text];
      return v !== "ponte" ? v : undefined;
    }
    if (ts.isTemplateExpression(expr)) {
      // A non-empty static head that is not a prefix of "ponte" can never
      // expand to exactly "ponte".
      const head = expr.head.text;
      if (head.length > 0 && !"ponte".startsWith(head)) return head;
      if (head === "ponte") return undefined;
    }
    return undefined;
  };

  /**
   * Resolve an expression to statically known SQL text: literals, tracked
   * SQL variables, and safe literal-only composition. Returns `undefined`
   * when the text cannot be established; `null` is never returned here.
   */
  const resolveSqlText = (expr: ts.Expression): string | undefined => {
    const lit = literalValue(expr);
    if (lit !== undefined) return lit;
    if (ts.isIdentifier(expr)) return sqlVars.get(expr.text)?.text;
    if (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const l = resolveSqlText(expr.left);
      const r = resolveSqlText(expr.right);
      if (l !== undefined && r !== undefined) return l + r;
    }
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isNonNullExpression(expr)
    ) {
      return resolveSqlText(expr.expression);
    }
    return undefined;
  };

  /** Strip leading SQL line/block comments to expose the statement. */
  const stripLeadingSqlComments = (text: string): string => {
    let rest = text;
    for (;;) {
      const trimmed = rest.replace(/^\s+/, "");
      if (trimmed.startsWith("--")) {
        const nl = trimmed.indexOf("\n");
        return nl < 0 ? "" : trimmed.slice(nl + 1);
      }
      if (trimmed.startsWith("/*")) {
        const end = trimmed.indexOf("*/");
        if (end < 0) return "";
        rest = trimmed.slice(end + 2);
        continue;
      }
      return trimmed;
    }
  };

  /**
   * Heads that establish a KNOWN-SAFE statement (DML/utility only).
   * Round-12: nothing outside this list is ever assumed safe — `DO`
   * blocks and `CALL` statements can execute privileged code, and an
   * unrecognised statement is unknown, not benign.
   */
  const KNOWN_SAFE_HEAD =
    /^(SELECT|INSERT|UPDATE|DELETE|WITH|VALUES|EXPLAIN|SHOW|SET|RESET|DISCARD|LISTEN|UNLISTEN|NOTIFY|BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|CHECKPOINT|LOCK|PREPARE|EXECUTE|DEALLOCATE|FETCH|MOVE|COPY|TRUNCATE|ANALYZE|VACUUM|REINDEX|CLUSTER|COMMENT|REFRESH|CLOSE|DECLARE)\b/i;

  /** `DO` blocks and `CALL` may run privileged code — never known-safe. */
  const POTENTIALLY_PRIVILEGED_HEAD = /^(DO|CALL)\b/i;

  /**
   * Classify resolved SQL fail-closed (Round-12, Issue 3): `true` when
   * the EFFECTIVE statement (leading comments stripped) is privileged or
   * potentially privileged (`DO`/`CALL`), `false` ONLY when it starts
   * with an explicitly known-safe head, `null` when the statement cannot
   * be established — unknown is never silently accepted as safe.
   */
  const classifySql = (text: string): boolean | null => {
    const classifyOne = (segment: string): boolean | null => {
      const effective = stripLeadingSqlComments(segment)
        .replace(/\s+/g, " ")
        .trim();
      if (!effective) return null; // comment-only / empty — statement unknown
      if (PRIVILEGED.test(effective)) return true;
      if (POTENTIALLY_PRIVILEGED_HEAD.test(effective)) return true;
      if (KNOWN_SAFE_HEAD.test(effective)) return false;
      return null; // unrecognised statement — fail closed
    };
    if (!text.includes(";")) return classifyOne(text);
    // Multiple statements: EVERY segment must classify, and any
    // privileged/potentially-privileged segment makes the whole text so.
    let sawUnknown = false;
    for (const segment of text.split(";")) {
      const cls = classifyOne(segment);
      if (cls === true) return true;
      if (cls === null) sawUnknown = true;
    }
    return sawUnknown ? null : false;
  };

  /**
   * Classify the static head of a template literal WITH interpolation
   * (Round-12, Issue 3): a privileged/`DO`/`CALL` head still requires
   * verification, but a safe-looking head can be extended or terminated
   * by the interpolated fragment, so the effective statement cannot be
   * established → unknown (`null`), never known-safe.
   */
  const classifyTemplateHead = (head: string): boolean | null => {
    const effective = stripLeadingSqlComments(head)
      .replace(/\s+/g, " ")
      .trim();
    if (!effective) return null; // dynamic or comment-only head
    if (PRIVILEGED.test(effective)) return true;
    if (POTENTIALLY_PRIVILEGED_HEAD.test(effective)) return true;
    // The static head establishes a known-safe statement CLASS and no
    // statement is completed before the interpolation (a ';' would let
    // the fragment open a new, unknown statement).
    if (KNOWN_SAFE_HEAD.test(effective) && !effective.includes(";")) {
      return false;
    }
    return null;
  };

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
      // Round-12: a parameter shadows any same-named binding for the
      // whole function body — it invalidates derive provenance there.
      if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
        const span = scopeSpan(node);
        deriveBindings.push({
          name: node.name.text,
          pos: node.getStart(sf),
          scopeStart: span.start,
          scopeEnd: span.end,
        });
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = node.initializer;
        const initText = init.getText();
        // Environment-variable aliases (Issue 4D): any name bound from a
        // known bootstrap/test-admin env var becomes an origin.
        if (ts.isIdentifier(node.name)) {
          for (const [envName, kind] of Object.entries(ENV_ORIGIN_ALIASES)) {
            if (initText.includes(`process.env.${envName}`)) {
              tracked.set(node.name.text, { kind, derived: false });
              break;
            }
          }
        }
        // In-file string constants (role literals, names, …).
        if (ts.isIdentifier(node.name)) {
          const lit =
            literalValue(init) ??
            (ts.isIdentifier(init) && roleConstants[init.text] !== undefined
              ? roleConstants[init.text]
              : undefined);
          if (lit !== undefined) constLiterals.set(node.name.text, lit);
        }
        // Statically resolvable SQL variables (Issue 4C).
        if (ts.isIdentifier(node.name)) {
          const resolved = resolveSqlText(init);
          if (resolved !== undefined) {
            sqlVars.set(node.name.text, {
              text: resolved,
              privileged: classifySql(resolved),
            });
          } else if (ts.isTemplateExpression(init)) {
            const head = init.head.text;
            const effective = stripLeadingSqlComments(head)
              .replace(/\s+/g, " ")
              .trim();
            if (effective.length > 0) {
              sqlVars.set(node.name.text, {
                text: effective,
                privileged: classifyTemplateHead(head),
              });
            }
          }
        }
        // Intermediate configuration objects (Issue 4A).
        if (ts.isIdentifier(node.name) && ts.isObjectLiteralExpression(init)) {
          configLiterals.set(node.name.text, init);
        }
        // Derived-policy result flow (Issue 1, Round-12): a declaration
        // binds the name to the derive result (directly, through await,
        // or through an alias) — or INVALIDATES any earlier provenance.
        if (ts.isIdentifier(node.name)) {
          const declPos = node.getStart(sf);
          const span = scopeSpan(node);
          const deriveInit = ts.isAwaitExpression(init)
            ? init.expression
            : init;
          let call: ts.CallExpression | undefined;
          if (
            ts.isCallExpression(deriveInit) &&
            calleeName(deriveInit.expression) === "deriveDisposableDatabaseUrl"
          ) {
            call = deriveInit;
          } else if (ts.isIdentifier(init)) {
            call = deriveResultAt(init.text, declPos);
          }
          deriveBindings.push({
            name: node.name.text,
            pos: declPos,
            call,
            scopeStart: span.start,
            scopeEnd: span.end,
          });
        } else if (ts.isObjectBindingPattern(node.name)) {
          // A destructured declaration is a fresh binding, never a proven
          // derive result — it invalidates same-named provenance.
          const declPos = node.getStart(sf);
          const span = scopeSpan(node);
          for (const element of node.name.elements) {
            if (element.name && ts.isIdentifier(element.name)) {
              deriveBindings.push({
                name: element.name.text,
                pos: declPos,
                scopeStart: span.start,
                scopeEnd: span.end,
              });
            }
          }
        }
        const value = trackExpr(init);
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
        // Round-12: a reassignment to anything not proven to originate
        // from the same derived-policy call INVALIDATES the name.
        const assignPos = node.getStart(sf);
        const span = scopeSpan(node);
        const deriveRight = ts.isAwaitExpression(node.right)
          ? node.right.expression
          : node.right;
        let assignCall: ts.CallExpression | undefined;
        if (
          ts.isCallExpression(deriveRight) &&
          calleeName(deriveRight.expression) === "deriveDisposableDatabaseUrl"
        ) {
          assignCall = deriveRight;
        } else if (ts.isIdentifier(node.right)) {
          assignCall = deriveResultAt(node.right.text, assignPos);
        }
        deriveBindings.push({
          name: node.left.text,
          pos: assignPos,
          call: assignCall,
          scopeStart: span.start,
          scopeEnd: span.end,
        });
        const lit = literalValue(node.right);
        if (lit !== undefined) constLiterals.set(node.left.text, lit);
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression)
      ) {
        // `config.host = bootstrapParams.host` style updates (Issue 4A).
        const target = node.left.expression.text;
        const list = configProps.get(target) ?? [];
        list.push({
          prop: node.left.name.text,
          expr: node.right,
          pos: node.getStart(sf),
        });
        configProps.set(target, list);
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
  const deferredHelpers = new Map<
    string,
    { hasVerify: boolean; sqlParamIndex: number; verifyRoles: string[] }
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

  /**
   * True when the call's result is awaited (directly or through
   * parentheses/as-expressions). Chained `.catch(…)`/`.then(…)` handlers
   * are NOT accepted: a swallowed verification never counts.
   */
  const isAwaitedCall = (call: ts.CallExpression): boolean => {
    let cur: ts.Node = call;
    while (cur.parent) {
      const p = cur.parent;
      if (ts.isAwaitExpression(p)) return true;
      if (
        ts.isParenthesizedExpression(p) ||
        ts.isAsExpression(p) ||
        ts.isNonNullExpression(p)
      ) {
        cur = p;
        continue;
      }
      return false;
    }
    return false;
  };

  const controlKey = (parent: ts.Node, child: ts.Node): string => {
    if (ts.isIfStatement(parent)) {
      return parent.thenStatement === child ? "if:then" : "if:else";
    }
    if (ts.isTryStatement(parent)) {
      if (parent.tryBlock === child) return "try:try";
      if (parent.catchClause && parent.catchClause.block === child)
        return "try:catch";
      return "try:finally";
    }
    if (ts.isCatchClause(parent)) return "try:catch";
    if (
      ts.isWhileStatement(parent) ||
      ts.isDoStatement(parent) ||
      ts.isForStatement(parent) ||
      ts.isForOfStatement(parent) ||
      ts.isForInStatement(parent)
    ) {
      return "loop:body";
    }
    if (ts.isCaseClause(parent)) {
      return `switch:case:${parent.expression.getText()}`;
    }
    if (ts.isDefaultClause(parent)) return "switch:default";
    if (ts.isConditionalExpression(parent)) {
      return parent.whenTrue === child ? "cond:then" : "cond:else";
    }
    if (ts.isBlock(parent)) return "block";
    if (ts.isSourceFile(parent)) return "top";
    if (
      ts.isFunctionDeclaration(parent) ||
      ts.isArrowFunction(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isMethodDeclaration(parent)
    ) {
      return "fn";
    }
    return `other:${parent.kind}`;
  };

  /**
   * Statement ancestry from `fn` down to `node` for dominance checks
   * (Issue 2). Entries are recorded for statements/blocks and for
   * expressions that are direct children of control-flow statements, so
   * branch membership (`if` then/else, `try`/`catch`/`finally`, loops) is
   * visible through parent identity. The path is marked unreliable when a
   * conditional expression or `&&`/`||` short-circuit sits between the
   * site and its statement — such a site never dominates anything.
   */
  const statementPath = (fn: ts.Node, node: ts.Node): PathEntry[] => {
    const path: PathEntry[] = [];
    let child: ts.Node = node;
    while (child.parent && child !== fn) {
      const p = child.parent;
      if (
        ts.isConditionalExpression(p) ||
        (ts.isBinaryExpression(p) &&
          (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            p.operatorToken.kind === ts.SyntaxKind.BarBarToken))
      ) {
        path.unshift({ child: p, parent: p, key: "unreliable" });
        child = p;
        continue;
      }
      if (
        ts.isStatement(child) ||
        ts.isBlock(child) ||
        (ts.isExpression(child) &&
          (ts.isIfStatement(p) ||
            ts.isTryStatement(p) ||
            ts.isCatchClause(p) ||
            ts.isWhileStatement(p) ||
            ts.isDoStatement(p) ||
            ts.isForStatement(p) ||
            ts.isForOfStatement(p) ||
            ts.isForInStatement(p) ||
            ts.isSwitchStatement(p) ||
            ts.isCaseClause(p) ||
            ts.isDefaultClause(p)))
      ) {
        // Record the CONTROL LEVEL (the parent node), never the statement
        // itself: two statements in the same block share an identical
        // path, so a prefix comparison expresses "the site sits in an
        // enclosing block" and equality expresses "same block" — the
        // caller then orders the two by source position.
        path.unshift({ child: p, parent: p, key: controlKey(p, child) });
      }
      child = p;
    }
    return path;
  };

  /**
   * Conservative dominance: the verification's path must be a prefix of
   * the mutation's path (verification in an enclosing block) or both must
   * sit in the SAME block in source order. Branch divergence, deeper
   * placement, and unreliable (conditional/short-circuit) sites fail.
   */
  const dominates = (
    v: VerifySite,
    mutationFn: ts.Node,
    mutationPath: PathEntry[],
    mutationPos: number,
  ): boolean => {
    if (v.fn !== mutationFn) return false;
    if (v.path.some((e) => e.key === "unreliable")) return false;
    if (v.path.length > mutationPath.length) return false;
    for (let i = 0; i < v.path.length; i++) {
      const a = v.path[i];
      const b = mutationPath[i];
      if (a.child !== b.child || a.parent !== b.parent || a.key !== b.key) {
        return false;
      }
    }
    // Identical control chain — same block, or the site sits in an
    // enclosing block that the mutation only enters later. Either way the
    // verification must be the earlier statement in source order.
    return v.pos < mutationPos;
  };

  const extractExpectedRole = (call: ts.CallExpression): string | undefined => {
    for (const arg of call.arguments) {
      if (!ts.isObjectLiteralExpression(arg)) continue;
      for (const prop of arg.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = ts.isIdentifier(prop.name)
          ? prop.name.text
          : prop.name.getText();
        if (key !== "expectedRole") continue;
        const v = prop.initializer;
        if (ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)) {
          return v.text;
        }
        // Issue 4B/5: resolve identifiers (in-file constants, role
        // constants) to their VALUE so role comparisons are exact.
        const resolved =
          literalValue(v) ??
          (ts.isIdentifier(v) ? roleConstants[v.text] : undefined);
        return resolved ?? normalizeReceiver(v.getText());
      }
    }
    return undefined;
  };

  /** True when `node` sits inside an identity-verification query callback. */
  const inVerifyCallback = (node: ts.Node): boolean => {
    let cur: ts.Node = node;
    while (cur.parent) {
      const p = cur.parent;
      if (
        (ts.isArrowFunction(p) || ts.isFunctionExpression(p)) &&
        ts.isCallExpression(p.parent) &&
        VERIFY_CALLS.has(calleeName(p.parent.expression))
      ) {
        return true;
      }
      cur = p;
    }
    return false;
  };

  /**
   * Classify a query's first argument (Issue 4C): privileged / known
   * non-privileged / unknown (`null`).
   */
  const classifyQueryArg = (
    arg: ts.Expression,
  ): { privileged: boolean | null; head: string } => {
    if (ts.isIdentifier(arg)) {
      const sv = sqlVars.get(arg.text);
      if (sv) return { privileged: sv.privileged, head: sv.text ?? "" };
      return { privileged: null, head: "" };
    }
    const resolved = resolveSqlText(arg);
    if (resolved !== undefined) {
      return { privileged: classifySql(resolved), head: resolved };
    }
    if (ts.isTemplateExpression(arg)) {
      const head = arg.head.text;
      const effective = stripLeadingSqlComments(head)
        .replace(/\s+/g, " ")
        .trim();
      return { privileged: classifyTemplateHead(head), head: effective };
    }
    return { privileged: null, head: "" };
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
          // Issue 2: only an AWAITED verification registers an execution
          // event, and it is bound to its own function and statement
          // path — a definition inside a helper never serves mutations
          // outside that helper (invocations are registered separately
          // once the helper table is known).
          if (isAwaitedCall(callLike)) {
            const fn = enclosingFunction(callLike);
            verifySites.push({
              pos: callLike.getStart(sf),
              receivers: extractVerifyReceivers(callLike),
              fn,
              path: statementPath(fn, callLike),
              expectedRole: extractExpectedRole(callLike),
            });
          }
        }
      } // end `isCallExpression(callLike)` — gates/verifies.

      // Issue 4A: resolve identifier/spread/property-assignment
      // configuration objects back to their effective properties.
      const resolveConfigLiteral = (
        expr: ts.Expression,
        depth = 0,
      ): ts.ObjectLiteralExpression | undefined => {
        if (ts.isObjectLiteralExpression(expr)) return expr;
        if (depth >= 5) return undefined;
        if (ts.isIdentifier(expr)) return configLiterals.get(expr.text);
        if (
          ts.isAwaitExpression(expr) ||
          ts.isAsExpression(expr) ||
          ts.isParenthesizedExpression(expr) ||
          ts.isNonNullExpression(expr)
        ) {
          return resolveConfigLiteral(expr.expression, depth + 1);
        }
        return undefined;
      };
      const effectiveProps = (
        lit: ts.ObjectLiteralExpression,
        depth = 0,
      ): { key: string; init: ts.Expression }[] => {
        const out: { key: string; init: ts.Expression }[] = [];
        if (depth >= 5) return out;
        for (const prop of lit.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const key = ts.isIdentifier(prop.name)
              ? prop.name.text
              : prop.name.getText();
            out.push({ key, init: prop.initializer });
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            out.push({ key: prop.name.text, init: prop.name });
          } else if (ts.isSpreadAssignment(prop)) {
            const spreadLit = resolveConfigLiteral(prop.expression, depth + 1);
            if (spreadLit) {
              out.push(...effectiveProps(spreadLit, depth + 1));
            }
          }
        }
        return out;
      };

      // Constructions (calls and `new`).
      const isNew =
        ts.isNewExpression(callLike) &&
        ["Pool", "Client"].includes(name);
      const isKnownCall = ts.isCallExpression(callLike) && CONSTRUCTION_CALLEES.has(name);
      const objectConfig = args.length > 0 ? resolveConfigLiteral(args[0]) : undefined;
      const isObjectFactory =
        ts.isCallExpression(callLike) &&
        objectConfig !== undefined &&
        effectiveProps(objectConfig).some(
          (p) =>
            p.key === "connectionString" || p.key === "host",
        );
      const looksLikeConstruction =
        (isNew || isKnownCall || isObjectFactory) && !GATED_CALLEES.has(name);

      if (looksLikeConstruction) {
        const config = args[0];
        let origin: Tracked | undefined;
        let roleExempt = false;
        let provenRole: string | undefined;
        let userExpr: ts.Expression | undefined;
        let derived = false;
        const configLit = config ? resolveConfigLiteral(config) : undefined;
        const props = configLit ? effectiveProps(configLit) : [];
        // Property-assignment updates tracked against an identifier config.
        if (config && ts.isIdentifier(config)) {
          for (const upd of configProps.get(config.text) ?? []) {
            if (upd.pos < callLike.getStart(sf)) {
              const idx = props.findIndex((p) => p.key === upd.prop);
              if (idx >= 0) props[idx] = { key: upd.prop, init: upd.expr };
              else props.push({ key: upd.prop, init: upd.expr });
            }
          }
        }
        const cfgNode = configLit ?? config;
        if (configLit && props.length) {
          let hasUser = false;
          let dbProp: ts.Expression | undefined;
          let csProp: ts.Expression | undefined;
          let hostProp: ts.Expression | undefined;
          for (const { key, init } of props) {
            if (key === "user") {
              hasUser = true;
              userExpr = init;
            } else if (key === "database") dbProp = init;
            else if (key === "connectionString") csProp = init;
            else if (key === "host") hostProp = init;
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
            }
            if (dbProp && !dbProp.getText().includes("pathname")) {
              // A database property naming another database makes the
              // connection derived even alongside a connectionString.
              derived = true;
            }
            if (name === "principalPool") {
              // Authenticates from the URL argument, then SET ROLE — the
              // auth role is the URL's, so this is bootstrap-role.
              roleExempt = false;
            } else if (hasUser && userExpr) {
              // Issue 4B: an explicit user exempts only when the role is
              // INDEPENDENTLY established as different from `ponte`.
              const proven = provenNonBootstrapRole(userExpr);
              if (proven !== undefined) {
                roleExempt = true;
                provenRole = proven;
              } else {
                roleExempt = false;
              }
            }
          } else if (hasUser && userExpr) {
            // host/port with no origin reference at all — not ours, but
            // the role still has to be independently established.
            const proven = provenNonBootstrapRole(userExpr);
            if (proven !== undefined) {
              roleExempt = true;
              provenRole = proven;
            }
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
            configText: cfgNode ? normalize(cfgNode.getText()) : "",
            configNode: cfgNode,
            userText: userExpr ? normalize(userExpr.getText()) : undefined,
            provenRole,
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
      // Round-12 (Issue 4): an awaited verification inside the helper is
      // only a CANDIDATE — it must later be shown to execute
      // unconditionally, on the same connection, dominating every
      // parameterised query.
      const verifyCandidates: {
        pos: number;
        receivers: string[];
        path: PathEntry[];
        role?: string;
      }[] = [];
      const querySites: { pos: number; recv: string; path: PathEntry[] }[] =
        [];
      const scan = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const name = calleeName(n.expression);
          if (VERIFY_CALLS.has(name) && isAwaitedCall(n)) {
            verifyCandidates.push({
              pos: n.getStart(sf),
              receivers: extractVerifyReceivers(n),
              path: statementPath(node, n),
              role: extractExpectedRole(n),
            });
          }
          const recv = queryReceiver(n);
          if (recv && n.arguments.length > 0) {
            const firstArg = n.arguments[0];
            if (
              ts.isIdentifier(firstArg) &&
              paramNames.has(firstArg.text)
            ) {
              deferred = true;
              querySites.push({
                pos: n.getStart(sf),
                recv,
                path: statementPath(node, n),
              });
            }
          }
        }
        ts.forEachChild(n, scan);
      };
      scan(node);
      if (deferred && ts.isFunctionDeclaration(node) && node.name) {
        // Execution dominance (Round-12, Issue 4): the helper "hasVerify"
        // only when a single awaited verification runs unconditionally
        // (identical control chain, earlier in source order) and executes
        // on the SAME connection as every parameterised query. A verify in
        // another branch, after the mutation, or never awaited never
        // authorises the helper's privileged statements.
        const qualifying = verifyCandidates.filter((v) =>
          querySites.every(
            (q) =>
              v.receivers.some((r) => r === q.recv) &&
              dominates(
                {
                  pos: v.pos,
                  receivers: v.receivers,
                  fn: node,
                  path: v.path,
                },
                node,
                q.path,
                q.pos,
              ),
          ),
        );
        const hasVerify = querySites.length > 0 && qualifying.length > 0;
        const verifyRoles: string[] = [];
        for (const v of qualifying) {
          if (v.role !== undefined && !verifyRoles.includes(v.role)) {
            verifyRoles.push(v.role);
          }
        }
        const sqlIndex = node.parameters.findIndex((p) =>
          /sql|statement|text/i.test(p.getText()),
        );
        deferredHelpers.set(node.name.text, {
          hasVerify,
          sqlParamIndex: sqlIndex >= 0 ? sqlIndex : node.parameters.length - 1,
          verifyRoles,
        });
      }
    }

    ts.forEachChild(node, visitB);
  };
  visitB(sf);

  // Verification helpers (Issue 2): a `/^verify/` helper containing a
  // verification call is a reusable DEFINITION — it only counts at an
  // AWAITED invocation site, bound to the actual argument (parameterised
  // helpers) or the helper's internal receivers, and only when the
  // helper's own verification is unconditional (a verification behind a
  // branch inside the helper never promises it ran).
  type VerifyHelper = {
    paramIndex?: number;
    receivers: string[];
    expectedRole?: string;
    unconditional: boolean;
  };
  const verifyHelpers = new Map<string, VerifyHelper>();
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
      let paramIndex: number | undefined;
      const receivers: string[] = [];
      let expectedRole: string | undefined;
      let unconditional = true;
      let sawVerify = false;
      const scan = (n: ts.Node): void => {
        if (ts.isCallExpression(n)) {
          const called = calleeName(n.expression);
          if (VERIFY_CALLS.has(called)) {
            sawVerify = true;
            expectedRole ??= extractExpectedRole(n);
            const path = statementPath(fn!, n);
            if (
              path.some(
                (e) =>
                  e.key !== "block" && e.key !== "top" && e.key !== "fn",
              )
            ) {
              unconditional = false;
            }
            for (const recv of extractVerifyReceivers(n)) {
              const idx = fn!.parameters.findIndex(
                (p) => ts.isIdentifier(p.name) && p.name.text === recv,
              );
              if (idx >= 0) {
                paramIndex = idx;
              } else if (!receivers.includes(recv)) {
                receivers.push(recv);
              }
            }
          }
        }
        ts.forEachChild(n, scan);
      };
      scan(fn);
      if (sawVerify && (paramIndex !== undefined || receivers.length)) {
        verifyHelpers.set(fnName, {
          paramIndex,
          receivers,
          expectedRole,
          unconditional,
        });
      }
    }
    ts.forEachChild(node, scanVerifyHelpers);
  };
  scanVerifyHelpers(sf);

  // Awaited invocations of verification helpers register execution events
  // in the CALLER's function/statement path (Issue 2). Unawaited, branch-
  // conditional, and never-called helpers register nothing.
  const registerVerifyInvocations = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const helper = verifyHelpers.get(name);
      if (helper && helper.unconditional && isAwaitedCall(node)) {
        const receivers: string[] = [];
        if (helper.paramIndex !== undefined) {
          const arg = node.arguments[helper.paramIndex];
          if (arg) receivers.push(normalizeReceiver(arg.getText()));
        }
        for (const r of helper.receivers) {
          if (!receivers.includes(r)) receivers.push(r);
        }
        if (receivers.length) {
          const fn = enclosingFunction(node);
          verifySites.push({
            pos: node.getStart(sf),
            receivers,
            fn,
            path: statementPath(fn, node),
            expectedRole: helper.expectedRole,
          });
        }
      }
    }
    ts.forEachChild(node, registerVerifyInvocations);
  };
  registerVerifyInvocations(sf);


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

  // Pass C — rule1: gate ordering per construction, with result-flow
  // tracking for the derived-disposable policy (Issue 1) and proven-role
  // exemption enforcement (Issue 4B).
  // -------------------------------------------------------------------------
  const exceptionMatched = (snippet: string): ExceptionEntry | undefined =>
    exceptions.find((e) => snippet.includes(e.snippet));

  /**
   * The identifier `name` is used inside `root` as a bare value feeding
   * the EFFECTIVE `connectionString` property (possibly through
   * await/paren/as wrappers) — never as `name.something`, `name(...)`,
   * or any other transform, and never as an unrelated configuration
   * property (Round-12). A derived URL that is modified, substituted,
   * consumed opaquely, or placed elsewhere is NOT a clean flow.
   */
  const cleanDeriveUse = (root: ts.Node, name: string): boolean => {
    let found = false;
    let clean = true;
    const visit = (n: ts.Node): void => {
      if (!clean) return;
      if (ts.isIdentifier(n) && n.text === name) {
        found = true;
        let p = n.parent;
        while (
          p &&
          (ts.isNonNullExpression(p) ||
            ts.isParenthesizedExpression(p) ||
            ts.isAsExpression(p) ||
            ts.isAwaitExpression(p))
        ) {
          p = p.parent;
        }
        if (ts.isPropertyAssignment(p)) {
          const key = ts.isIdentifier(p.name)
            ? p.name.text
            : p.name.getText();
          if (key !== "connectionString") clean = false;
        } else if (ts.isShorthandPropertyAssignment(p)) {
          if (p.name.text !== "connectionString") clean = false;
        } else {
          clean = false;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
    return found && clean;
  };

  /** Unwrap await/paren/as/non-null to the underlying expression. */
  const unwrapFlow = (expr: ts.Expression): ts.Expression => {
    let current = expr;
    for (;;) {
      if (
        ts.isAwaitExpression(current) ||
        ts.isParenthesizedExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isNonNullExpression(current)
      ) {
        current = current.expression;
        continue;
      }
      return current;
    }
  };

  /** Initializer of the effective `connectionString` property, if any. */
  const connectionStringInit = (root: ts.Node): ts.Expression | undefined => {
    if (!ts.isObjectLiteralExpression(root)) return undefined;
    for (const prop of root.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = ts.isIdentifier(prop.name)
        ? prop.name.text
        : prop.name.getText();
      if (key === "connectionString") return prop.initializer;
    }
    return undefined;
  };

  /**
   * Issue 1 / Round-12 — result flow ONLY. A derived construction is
   * gated when its EFFECTIVE connection-string property consumes a
   * `deriveDisposableDatabaseUrl(...)` result: directly (the property
   * initializer IS the derive call), or through an unmodified identifier
   * chain (aliases allowed) whose provenance has not been invalidated by
   * reassignment, redeclaration, or shadowing elsewhere. Textual config
   * matching and derive-argument matching are gone: discarded results,
   * derivations in unrelated properties, and unrelated derives never
   * satisfy the gate.
   */
  const derivedGateCovers = (c: Construction): boolean => {
    if (c.configNode) {
      const csInit = connectionStringInit(c.configNode);
      if (csInit) {
        const unwrapped = unwrapFlow(csInit);
        if (
          ts.isCallExpression(unwrapped) &&
          calleeName(unwrapped.expression) === "deriveDisposableDatabaseUrl"
        ) {
          return true;
        }
      }
      const names = new Set(deriveBindings.map((b) => b.name));
      for (const name of names) {
        if (deriveResultAt(name, c.pos) === undefined) continue;
        if (cleanDeriveUse(c.configNode, name)) return true;
      }
    }
    return false;
  };

  for (const c of constructions) {
    const exc = exceptionMatched(c.snippet);
    if (c.roleExempt) {
      // Issue 4B: a connection outside the bootstrap role must be listed
      // in the exception table (independent evidence: exact connection,
      // proven non-ponte role) — a bootstrap gate never substitutes for
      // that evidence.
      if (exc) continue;
      findings.push({
        kind: "construction-without-target-gate",
        line: c.line,
        detail:
          "connection configured outside the bootstrap role is not listed " +
          "in the narrow exception table",
        snippet: c.snippet,
      });
      continue;
    }
    const gatesInScope = gateSites.filter(
      (g) => g.fn === c.fn && g.pos < c.pos,
    );
    // Issue 1: a derived construction is gated ONLY by result flow —
    // an unrelated or discarded `deriveDisposableDatabaseUrl` call that
    // merely precedes it never counts.
    const hasGate = c.derived
      ? derivedGateCovers(c)
      : gatesInScope.some((g) => GATE_CALLS.has(g.name));
    if (hasGate || exc) continue;
    findings.push({
      kind: c.derived
        ? "derived-construction-without-derived-policy"
        : "construction-without-target-gate",
      line: c.line,
      detail: c.derived
        ? "derived connection does not consume a derived-database result " +
          "(discarded, different database/URL, or unrelated derive)"
        : "no target-gate call precedes this construction in the same function",
      snippet: c.snippet,
    });
  }

  // Pass D — rule2/3: privileged mutations need same-connection verifies
  // with execution/awaiting/control-flow tracking (Issue 2), proven-role
  // binding (Issue 4B), hooked-pool bypass (Issue 3), and dynamic-SQL
  // classification (Issue 4D).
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
    /** Bound through a pool factory that installs identity hooks (Issue 3). */
    hooked?: boolean;
    /** Position of the construction that created this binding (Issue 4B). */
    constructionPos?: number;
    /** Origin kind of the underlying target (Issue 4D). */
    originKind?: "bootstrap" | "test-admin";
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
  const entryExempt = (
    e: VarEntry | undefined,
    pos: number,
    depth = 0,
  ): boolean => {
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
      originKind: t.kind,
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
          // Issue 3/4B/4D: hook provenance, the proving construction, and
          // the origin kind travel with the binding.
          constructionPos: c?.pos,
          hooked: HOOKED_POOL_FACTORIES.has(callee),
          originKind: c?.tracked.kind,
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
        recordVar(name, pos, {
          pool: name,
          from: callee,
          originKind: originReturning.get(callee)?.kind,
        });
        return;
      }
    }
    const t = tracked.get(name);
    if (t) {
      recordVar(name, pos, {
        pool: name,
        from: t.from,
        roleExempt: t.roleExempt,
        originKind: t.kind,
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
        // Issue 3/4B: inherit the callee's INTERNAL binding of the same
        // name when it is visible in this file — `const { adminPool } =
        // await setupDatabase()` must keep the hooked-pool provenance or
        // the proving construction of the pool that helper actually
        // returned, not whatever else that helper happens to construct.
        const calleeNode = findFunctionByName(sf, callee);
        const fnStart = calleeNode ? calleeNode.getStart(sf) : -1;
        const fnEnd = calleeNode ? calleeNode.getEnd() : -1;
        for (const el of node.name.elements) {
          if (el.name && ts.isIdentifier(el.name)) {
            const inner =
              fnStart >= 0
                ? (varHistory.get(el.name.text) ?? [])
                    .filter((b) => b.pos >= fnStart && b.pos <= fnEnd)
                    .at(-1)
                : undefined;
            recordVar(el.name.text, node.getStart(sf), {
              pool: el.name.text,
              from: inner?.from ?? from,
              roleExempt: inner?.roleExempt ?? exempt,
              hooked: inner?.hooked,
              constructionPos: inner?.constructionPos,
              originKind: inner?.originKind ??
                originReturning.get(callee)?.kind,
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

  /**
   * Issue 2: a verification site is live at `node` only when it was
   * registered in the same function, its statement path is a prefix of
   * the mutation's path (identical branches), and it dominates the
   * mutation. Verification in an unrelated function, an unawaited call,
   * a fire-and-forget chain, or a branch the mutation does not take is
   * never live.
   */
  const verifyLiveAt = (site: VerifySite, node: ts.Node): boolean => {
    const fn = enclosingFunction(node);
    if (site.fn !== fn) return false;
    const mutPath = statementPath(fn, node);
    return dominates(site, fn, mutPath, node.getStart(sf));
  };

  /** Hooked-factory provenance, resolved through connect() chains (Issue 3). */
  const entryHooked = (
    e: VarEntry | undefined,
    pos: number,
    depth = 0,
  ): boolean => {
    if (!e) return false;
    if (e.hooked) return true;
    if (e.connectOf && depth < 3) {
      return entryHooked(bindingBefore(e.connectOf, pos), pos, depth + 1);
    }
    return false;
  };

  /** The proving construction for this binding (Issue 4B). */
  const entryConstruction = (
    e: VarEntry | undefined,
    pos: number,
    depth = 0,
  ): Construction | undefined => {
    if (!e) return undefined;
    if (e.constructionPos !== undefined) {
      return constructions.find((c) => c.pos === e.constructionPos);
    }
    if (e.connectOf && depth < 3) {
      return entryConstruction(bindingBefore(e.connectOf, pos), pos, depth + 1);
    }
    if (e.from) {
      return constructions.find(
        (c) =>
          enclosingFunctionName(c.fn) === e.from &&
          c.provenRole !== undefined,
      );
    }
    return undefined;
  };

  /** Origin kind of the underlying target (Issue 4D). */
  const entryOriginKind = (
    e: VarEntry | undefined,
    pos: number,
    depth = 0,
  ): "bootstrap" | "test-admin" | undefined => {
    if (!e) return undefined;
    if (e.originKind) return e.originKind;
    if (e.connectOf && depth < 3) {
      return entryOriginKind(bindingBefore(e.connectOf, pos), pos, depth + 1);
    }
    if (e.from) return originReturning.get(e.from)?.kind;
    return entryConstruction(e, pos)?.tracked.kind;
  };

  /** Independently established role of the receiver's construction (4B). */
  const provenRoleFor = (receiver: string, pos: number): string | undefined =>
    entryConstruction(resolveEntry(receiver, pos), pos)?.provenRole;

  /** Parameters of a function-shaped node, if it is one. */
  const paramsOf = (
    fnNode: ts.Node,
  ): readonly ts.ParameterDeclaration[] | undefined => {
    if (
      ts.isFunctionDeclaration(fnNode) ||
      ts.isArrowFunction(fnNode) ||
      ts.isFunctionExpression(fnNode) ||
      ts.isMethodDeclaration(fnNode)
    ) {
      return fnNode.parameters;
    }
    return undefined;
  };

  /** True when the function declares or reassigns `name` itself. */
  const bindsName = (fnNode: ts.Node, name: string): boolean => {
    let found = false;
    const scan = (n: ts.Node): void => {
      if (found) return;
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.name.text === name
      ) {
        found = true;
        return;
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        n.left.text === name
      ) {
        found = true;
        return;
      }
      ts.forEachChild(n, scan);
    };
    scan(fnNode);
    return found;
  };

  /**
   * Issue 2 supported pattern — verification exported with the
   * connection: when a call PASSES a verified connection into another
   * function (a named helper's parameter, or a callback bound through a
   * parameter of the caller), the verification travels with it and
   * covers that function's matching parameter — but only while the
   * target never rebinds the name (a rebinding would create a different
   * connection). This is the documented pass-through limit: coverage is
   * by parameter position, and a target that rebinds the name is not
   * covered.
   */
  const exportedKeys = new Set<string>();
  const runExportRounds = (): void => {
    for (let round = 0; round < 6; round++) {
      let changed = false;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callerFn = enclosingFunction(node);
          const callee = calleeName(node.expression);
          node.arguments.forEach((arg, i) => {
            if (!ts.isIdentifier(arg)) return;
            const argName = arg.text;
            const source = verifySites.find(
              (v) => v.receivers.includes(argName) && verifyLiveAt(v, node),
            );
            if (!source) return;
            const targets: { fn: ts.Node; param: string }[] = [];
            const named = findFunctionByName(sf, callee);
            const namedParams = named ? paramsOf(named) : undefined;
            if (named && namedParams && i < namedParams.length) {
              const p = namedParams[i].name;
              if (ts.isIdentifier(p)) {
                targets.push({ fn: named, param: p.text });
              }
            } else {
              // The callee may itself be a parameter of the caller (a
              // callback value like `fn(client)`); resolve it through the
              // caller's own call sites — EVERY function argument bound
              // to that parameter receives the export.
              const callerParams = paramsOf(callerFn);
              const callerName = enclosingFunctionName(callerFn);
              const pidx =
                callerParams?.findIndex(
                  (p) => ts.isIdentifier(p.name) && p.name.text === callee,
                ) ?? -1;
              if (callerName && pidx >= 0) {
                const findCalls = (n: ts.Node): void => {
                  if (
                    ts.isCallExpression(n) &&
                    calleeName(n.expression) === callerName
                  ) {
                    const a = n.arguments[pidx];
                    if (
                      a &&
                      (ts.isArrowFunction(a) || ts.isFunctionExpression(a))
                    ) {
                      const ps = paramsOf(a);
                      if (ps && i < ps.length && ts.isIdentifier(ps[i].name)) {
                        targets.push({ fn: a, param: ps[i].name.text });
                      }
                    }
                  }
                  ts.forEachChild(n, findCalls);
                };
                findCalls(sf);
              }
            }
            for (const target of targets) {
              const key = `${target.fn.pos}-${target.param}`;
              if (exportedKeys.has(key)) continue;
              if (bindsName(target.fn, target.param)) continue; // rebinding
              exportedKeys.add(key);
              verifySites.push({
                pos: 0,
                receivers: [target.param],
                fn: target.fn,
                path: [],
                expectedRole: source.expectedRole,
              });
              changed = true;
            }
          });
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      if (!changed) break;
    }
  };
  runExportRounds();

  const visitD = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const pos = node.getStart(sf);
      const line = sf.getLineAndCharacterOfPosition(pos).line + 1;

      // Direct query on a tracked receiver.
      const recv = queryReceiver(node);
      if (recv && node.arguments.length > 0) {
        const arg = node.arguments[0];
        const cls = classifyQueryArg(arg);
        const pool = resolveReceiverPool(recv, pos);
        const entry = resolveEntry(recv, pos);
        const originKind = entryOriginKind(entry, pos);

        if (cls.privileged === null && pool && originKind === "bootstrap") {
          // Issue 4D: SQL that cannot be classified on a bootstrap
          // connection is itself a finding — unless this sits inside an
          // identity-verification callback (checked by the verify call).
          if (!inVerifyCallback(node)) {
            findings.push({
              kind: "unclassified-query-on-derived-connection",
              line,
              detail:
                "SQL text is dynamic (unclassifiable) on a bootstrap " +
                "connection",
              snippet: normalize(node.getText()).slice(0, 200),
            });
          }
        } else if (cls.privileged === true && pool) {
          // Issue 3: hooked pool factories verify every physical client
          // before it becomes available — no per-call verify is needed.
          if (!entryHooked(entry, pos)) {
            const before = verifySites.filter(
              (v) =>
                v.pos < pos &&
                verifyBinds(v.receivers, recv) &&
                verifyLiveAt(v, node),
            );
            // Issue 4B/5: an independently established non-bootstrap role
            // must be the role the live verification asserted.
            const role = provenRoleFor(recv, pos);
            const ok = before.some(
              (v) => role === undefined || v.expectedRole === role,
            );
            if (!ok) {
              findings.push({
                kind: "mutation-before-identity-verification",
                line,
                detail:
                  `${cls.head.slice(0, 60)}… runs on \`${recv}\` with no ` +
                  "identity verification bound to that connection before it" +
                  (role !== undefined ? ` (expected role ${role})` : ""),
                snippet: normalize(node.getText()).slice(0, 200),
              });
            }
          }
        }
      }

      // Helper-mediated privileged mutation (deferred mutators).
      if (deferredHelpers.has(name)) {
        const helper = deferredHelpers.get(name)!;
        const privilegedArg = node.arguments.find(
          (a) => classifyQueryArg(a).privileged === true,
        );
        if (privilegedArg) {
          const firstArg = node.arguments[0];
          const entry =
            firstArg && ts.isIdentifier(firstArg)
              ? resolveEntry(firstArg.text, pos)
              : undefined;
          const receiverPool =
            firstArg && ts.isIdentifier(firstArg)
              ? resolveReceiverPool(firstArg.text, pos)
              : null;
          const hooked = entryHooked(entry, pos);
          const role =
            firstArg && ts.isIdentifier(firstArg)
              ? provenRoleFor(firstArg.text, pos)
              : undefined;
          // Issue 2/4B: the helper's verification must be awaited (raw
          // sites are await-gated at registration) and must assert the
          // proven role when one is established.
          const helperVerified =
            helper.hasVerify &&
            (role === undefined || helper.verifyRoles.includes(role));
          if (receiverPool && !hooked && !helperVerified) {
            findings.push({
              kind: "unverified-helper-mutation",
              line,
              detail:
                `privileged statement passed to \`${name}()\`, which runs it ` +
                "through a parameterised query without an identity " +
                "verification on that connection" +
                (role !== undefined
                  ? ` (expected role ${role})`
                  : firstArg &&
                      ts.isIdentifier(firstArg) &&
                      isRoleExemptReceiver(firstArg.text, pos)
                    ? " (receiver carries an exempt role)"
                    : ""),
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
