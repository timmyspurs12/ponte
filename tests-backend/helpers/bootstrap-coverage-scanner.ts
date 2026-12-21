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

type SqlOperationKind =
  | "supported-read"
  | "insert"
  | "update"
  | "delete"
  | "transaction-control"
  | "role-session-control"
  | "bounded-custom-guc"
  | "effectful-named-function";

type SqlOperation = {
  kind: SqlOperationKind;
  /** Recognition is separate from this operation's required identity proof. */
  requiresIdentity: boolean;
  /** Effectful forms also use the mutation-before-identity path. */
  mutating: boolean;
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
  "assertDisposableApplicationTarget",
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
  /** All independently recognized origin kinds, even when classification is mixed. */
  possibleKinds?: readonly ("bootstrap" | "test-admin")[];
  /** Different possible origins or exemptions cannot be safely collapsed. */
  mixedOrigin?: boolean;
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
  node: ts.CallExpression | ts.NewExpression;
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
  /** True only when the imported wrapper and call-site proof were verified. */
  hooked?: boolean;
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
    /** Source text for explicitly resolved relative imports used by proof-bearing wrappers. */
    moduleSources?: Record<string, string>;
  } = {},
): CoverageFinding[] {
  const file = options.file ?? "<anonymous>";
  const exceptions = (options.exceptions ?? []).filter((e) => e.file === file);
  const roleConstants = options.roleConstants ?? {};
  // A one-file program gives the scanner TypeScript's lexical binder without
  // importing project files or relying on types, network access, or a DB.
  const sourceName = "bootstrap-scanner-input.ts";
  const sf = ts.createSourceFile(
    sourceName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS,
  );
  const host = ts.createCompilerHost({ noLib: true, noResolve: true });
  host.getSourceFile = (name) => name === sourceName ? sf : undefined;
  host.fileExists = (name) => name === sourceName;
  host.readFile = (name) => name === sourceName ? source : undefined;
  const checker = ts.createProgram([sourceName], { noLib: true, noResolve: true }, host).getTypeChecker();
  const moduleSourceFiles = new Map<string, ts.SourceFile>();
  for (const [specifier, text] of Object.entries(options.moduleSources ?? {})) {
    moduleSourceFiles.set(
      specifier,
      ts.createSourceFile(
        specifier,
        text,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      ),
    );
  }
  // Accept merged symbols only when every declaration is a compatible
  // function-scoped var in the same function or module, optionally with
  // its single simple parameter. Other merges stay ambiguous.
  const varScope = (node: ts.Node): ts.Node => {
    let current: ts.Node | undefined = node.parent;
    while (current && !ts.isSourceFile(current) && !ts.isFunctionLike(current)) {
      current = current.parent;
    }
    return current ?? sf;
  };
  const bindingOf = (id: ts.Identifier): ts.Symbol | undefined => {
    const symbol = ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
      ? checker.getShorthandAssignmentValueSymbol(id.parent)
      : checker.getSymbolAtLocation(id);
    const declarations = symbol?.declarations;
    if (!symbol || !declarations?.length) return undefined;
    if (declarations.length === 1) return symbol;
    if (!(symbol.flags & ts.SymbolFlags.FunctionScopedVariable)) return undefined;
    let scope: ts.Node | undefined;
    let parameterCount = 0;
    for (const declaration of declarations) {
      if ((!ts.isParameter(declaration) && !ts.isVariableDeclaration(declaration) &&
           !ts.isBindingElement(declaration)) ||
          !ts.isIdentifier(declaration.name) || declaration.name.text !== id.text) {
        return undefined;
      }
      if (ts.isParameter(declaration)) {
        if (++parameterCount > 1 || !ts.isFunctionLike(declaration.parent)) return undefined;
      } else {
        let owner: ts.Node = declaration;
        while (ts.isBindingElement(owner) || ts.isObjectBindingPattern(owner) ||
               ts.isArrayBindingPattern(owner)) owner = owner.parent;
        if (!ts.isVariableDeclaration(owner) ||
            !ts.isVariableDeclarationList(owner.parent) ||
            (owner.parent.flags & ts.NodeFlags.BlockScoped)) return undefined;
      }
      const current = varScope(declaration);
      if (scope && scope !== current) return undefined;
      scope = current;
    }
    return symbol;
  };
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
  /** Object-literal configurations by variable name (Issue 4A). */
  const configLiterals = new Map<string, ts.ObjectLiteralExpression>();
  /** Post-declaration property assignments: `config.host = …`. */
  const configProps = new Map<
    string,
    { prop: string; expr: ts.Expression; pos: number }[]
  >();
  /** A write event is distinct from the symbol it writes. */
  type DeriveBinding = {
    binding: ts.Symbol;
    node: ts.Node;
    call?: ts.CallExpression;
  };
  // Keyed by AST node so the two tracking sweeps do not duplicate events.
  const deriveBindings = new Map<ts.Node, DeriveBinding>();
  const declTracked = new Map<ts.Symbol, Tracked>();
  const originEvents = new Map<ts.Node, { binding: ts.Symbol; node: ts.Node; value?: Tracked }>();

  const executionScope = (node: ts.Node): ts.Node => {
    let current: ts.Node | undefined = node;
    while (current && !ts.isSourceFile(current) && !ts.isFunctionLike(current)) {
      current = current.parent;
    }
    return current ?? sf;
  };
  const within = (node: ts.Node, ancestor: ts.Node): boolean => {
    let current: ts.Node | undefined = node;
    while (current) {
      if (current === ancestor) return true;
      current = current.parent;
    }
    return false;
  };
  /** Control regions that must be entered for this event to execute. */
  const eventRegions = (event: ts.Node): { regions: ts.Node[]; uncertain: boolean } => {
    const regions: ts.Node[] = [];
    let uncertain = false;
    let child = event;
    while (child.parent && child.parent !== executionScope(event)) {
      const p = child.parent;
      if (ts.isIfStatement(p) && (p.thenStatement === child || p.elseStatement === child)) {
        regions.push(child);
      } else if (ts.isWhileStatement(p) || ts.isDoStatement(p) ||
                 ts.isForStatement(p) || ts.isForInStatement(p) || ts.isForOfStatement(p)) {
        if (p.statement === child) regions.push(child);
        else if (!ts.isForStatement(p) || p.initializer !== child) uncertain = true;
      } else if (ts.isCaseClause(p) || ts.isDefaultClause(p) ||
                 ts.isCatchClause(p)) {
        regions.push(p);
      } else if (ts.isTryStatement(p)) {
        regions.push(child);
      } else if (ts.isConditionalExpression(p) ||
                 (ts.isBinaryExpression(p) &&
                  [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
                   ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind))) {
        uncertain = true;
      }
      child = p;
    }
    return { regions, uncertain };
  };
  const eventDominates = (event: ts.Node, use: ts.Node): boolean => {
    if (executionScope(event) !== executionScope(use)) return false;
    const { regions, uncertain } = eventRegions(event);
    return !uncertain && regions.every((region) => within(use, region));
  };
  const conditionalEvent = (event: ts.Node): boolean => {
    const { regions, uncertain } = eventRegions(event);
    return uncertain || regions.length > 0;
  };
  // Entering a for-in/of body implies its iteration target was written;
  // after the loop, zero iterations remain possible.
  const iterationWriteDominates = (event: ts.Node, use: ts.Node): boolean => {
    if (executionScope(event) !== executionScope(use)) return false;
    let current: ts.Node | undefined = event.parent;
    while (current && current !== executionScope(event)) {
      if ((ts.isForOfStatement(current) || ts.isForInStatement(current)) &&
          within(event, current.initializer) && within(use, current.statement)) return true;
      current = current.parent;
    }
    return false;
  };
  /** Merge possible values without granting an origin or role exemption
   * that is true for only one control-flow path. Mixed values fail closed. */
  const mergeOrigins = (a: Tracked, b: Tracked): Tracked => ({
    kind: a.kind === b.kind ? a.kind : "bootstrap",
    possibleKinds: [...new Set([...(a.possibleKinds ?? [a.kind]), ...(b.possibleKinds ?? [b.kind])])],
    mixedOrigin: a.mixedOrigin || b.mixedOrigin || a.kind !== b.kind ||
      Boolean(a.roleExempt) !== Boolean(b.roleExempt) || a.from !== b.from,
    derived: a.derived || b.derived,
    roleExempt: Boolean(a.roleExempt) && Boolean(b.roleExempt),
    from: a.from === b.from ? a.from : undefined,
    scalar: Boolean(a.scalar) && Boolean(b.scalar),
  });
  /** An unknown alternative may have a different origin and role. */
  const mergeUnknownOrigin = (known: Tracked): Tracked => ({
    ...known,
    kind: "bootstrap",
    possibleKinds: known.possibleKinds ?? [known.kind],
    mixedOrigin: true,
    derived: true,
    roleExempt: false,
    from: undefined,
    scalar: false,
  });
  const recordOrigin = (binding: ts.Symbol, value: Tracked, node: ts.Node): void => {
    originEvents.set(node, { binding, node, value });
    const previous = declTracked.get(binding);
    declTracked.set(binding, previous && conditionalEvent(node)
      ? mergeOrigins(previous, value)
      : value);
  };
  const clearOrigin = (binding: ts.Symbol, node: ts.Node): void => {
    originEvents.set(node, { binding, node });
    const previous = declTracked.get(binding);
    if (!conditionalEvent(node)) declTracked.delete(binding);
    else if (previous) declTracked.set(binding, mergeUnknownOrigin(previous));
  };
  const sharesLoopBody = (event: ts.Node, use: ts.Node): boolean => {
    let current: ts.Node | undefined = event.parent;
    while (current && current !== executionScope(use)) {
      if ((ts.isWhileStatement(current) || ts.isDoStatement(current) ||
           ts.isForStatement(current) || ts.isForInStatement(current) ||
           ts.isForOfStatement(current)) && within(use, current.statement)) return true;
      current = current.parent;
    }
    return false;
  };
  // Resolve local callable aliases by symbol, not spelling. This deliberately
  // declines ambiguous or reassigned callable bindings.
  const localFunction = (expr: ts.Expression, seen = new Set<ts.Symbol>()): ts.FunctionLikeDeclaration | undefined => {
    while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) expr = expr.expression;
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return expr;
    if (!ts.isIdentifier(expr)) return undefined;
    const symbol = bindingOf(expr);
    if (!symbol || seen.has(symbol) || symbol.declarations?.length !== 1) return undefined;
    seen.add(symbol);
    const declaration = symbol.declarations[0];
    if (ts.isFunctionDeclaration(declaration)) return declaration;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer &&
        ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) {
      return localFunction(declaration.initializer, seen);
    }
    return undefined;
  };
  // A captured write is possible only after its closure is invoked or passed
  // out. Nested callable bodies are traversed only through visible calls.
  const capturedWritesAt = (binding: ts.Symbol, use: ts.Node): { value?: Tracked }[] => {
    const scope = executionScope(use);
    const writes: { value?: Tracked }[] = [];
    const scanned = new Set<ts.Node>();
    const scanFunction = (fn: ts.FunctionLikeDeclaration): void => {
      if (scanned.has(fn) || !fn.body) return;
      scanned.add(fn);
      for (const event of originEvents.values()) {
        if (event.binding === binding && executionScope(event.node) === fn) writes.push(event);
      }
      const walk = (part: ts.Node): void => {
        if (part !== fn.body && ts.isFunctionLike(part)) return;
        if (ts.isCallExpression(part) || ts.isNewExpression(part)) {
          const called = localFunction(part.expression);
          if (called) scanFunction(called);
          for (const argument of part.arguments ?? []) {
            const callback = localFunction(argument);
            if (callback) scanFunction(callback);
          }
        }
        if (ts.isReturnStatement(part) && part.expression) {
          const escaped = localFunction(part.expression);
          if (escaped) scanFunction(escaped);
        }
        ts.forEachChild(part, walk);
      };
      walk(fn.body);
    };
    const scan = (part: ts.Node): void => {
      if (part.getStart(sf) >= use.getStart(sf)) return;
      if (part !== scope && ts.isFunctionLike(part)) return;
      if (ts.isCallExpression(part) || ts.isNewExpression(part)) {
        const called = localFunction(part.expression);
        if (called) scanFunction(called);
        for (const argument of part.arguments ?? []) {
          const callback = localFunction(argument);
          if (callback) scanFunction(callback);
        }
      } else if (ts.isBinaryExpression(part) && part.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                 (ts.isPropertyAccessExpression(part.left) || ts.isElementAccessExpression(part.left))) {
        const escaped = localFunction(part.right);
        if (escaped) scanFunction(escaped);
      }
      ts.forEachChild(part, scan);
    };
    scan(scope);
    return writes;
  };
  const originAt = (binding: ts.Symbol, use: ts.Identifier): Tracked | undefined => {
    const events = [...originEvents.values()].filter((event) =>
      event.binding === binding && within(use, executionScope(event.node)),
    ).sort((a, b) => a.node.getEnd() - b.node.getEnd());
    let result: Tracked | undefined;
    let seen = false;
    for (const event of events) {
      if (event.node.getEnd() > use.getStart(sf)) break;
      seen = true;
      if (conditionalEvent(event.node)) {
        if (event.value) {
          result = result
            ? mergeOrigins(result, event.value)
            : eventDominates(event.node, use) || iterationWriteDominates(event.node, use)
              ? event.value : mergeUnknownOrigin(event.value);
        } else if (result) {
          result = mergeUnknownOrigin(result);
        }
      } else {
        result = event.value;
      }
    }
    // A hoisted var can be referenced before its initializer. Retain a
    // conservative origin in that case, never after an actual clearing write.
    if (!seen) {
      for (const event of events) {
        if (event.value) {
          result = result
            ? mergeOrigins(result, event.value)
            : event.value;
        }
      }
    }
    // Writes later in a loop may have occurred in an earlier iteration.
    for (const event of events) {
      if (event.node.getEnd() <= use.getStart(sf) || !sharesLoopBody(event.node, use)) continue;
      if (event.value) {
        result = result
          ? mergeOrigins(result, event.value)
          : event.value;
      } else if (result) {
        result = mergeUnknownOrigin(result);
      }
    }
    for (const write of capturedWritesAt(binding, use)) {
      if (write.value) result = result ? mergeOrigins(result, write.value) : mergeUnknownOrigin(write.value);
      else if (result) result = mergeUnknownOrigin(result);
    }
    return result;
  };
  const deriveResultAt = (id: ts.Identifier, use: ts.Node): ts.CallExpression | undefined => {
    const binding = bindingOf(id);
    if (!binding) return undefined;
    let result: ts.CallExpression | undefined;
    const events = [...deriveBindings.values()]
      .filter((event) => event.binding === binding &&
        executionScope(event.node) === executionScope(use) &&
        event.node.getEnd() <= use.getStart(sf))
      .sort((a, b) => a.node.getStart(sf) - b.node.getStart(sf));
    for (const event of events) {
      // Even a conditional unsafe write may execute. A conditional safe
      // write cannot establish provenance unless it dominates this use.
      result = event.call && eventDominates(event.node, use) ? event.call : undefined;
    }
    // A later unsafe write in a surrounding loop may have executed in a
    // previous iteration before this use; source order alone cannot rule it out.
    for (const event of deriveBindings.values()) {
      if (event.binding !== binding || event.call ||
          executionScope(event.node) !== executionScope(use) ||
          event.node.getStart(sf) <= use.getStart(sf)) continue;
      if (sharesLoopBody(event.node, use)) return undefined;
    }
    if (capturedWritesAt(binding, use).length) return undefined;
    return result;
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

  const importedAs = (
    expr: ts.Expression,
    moduleSpecifier: string,
    exportedName: string,
  ): boolean => {
    if (!ts.isIdentifier(expr)) return false;
    const symbol = checker.getSymbolAtLocation(expr);
    const declarations = symbol?.declarations;
    if (!declarations || declarations.length !== 1 ||
        !ts.isImportSpecifier(declarations[0])) return false;
    const specifier = declarations[0];
    const importClause = specifier.parent.parent;
    if (!ts.isImportClause(importClause)) return false;
    const importDecl = importClause.parent;
    if (!ts.isImportDeclaration(importDecl) ||
        !ts.isStringLiteral(importDecl.moduleSpecifier)) return false;
    const actualName = specifier.propertyName?.text ?? specifier.name.text;
    return importDecl.moduleSpecifier.text === moduleSpecifier &&
      actualName === exportedName;
  };

  /** Verifier calls count only through the imported helper binding. */
  const isIdentityVerifierCall = (expr: ts.Expression): boolean =>
    [...VERIFY_CALLS].some((name) =>
      importedAs(expr, "./helpers/bootstrap-target", name),
    );

  const exportedFunction = (
    moduleSpecifier: string,
    name: string,
  ): ts.FunctionDeclaration | undefined => {
    const importedSource = moduleSourceFiles.get(moduleSpecifier);
    if (!importedSource) return undefined;
    return importedSource.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name &&
      (ts.canHaveModifiers(statement) &&
       (ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)),
    );
  };

  const stripWrapperExpr = (expr: ts.Expression): ts.Expression => {
    while (
      ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) ||
      ts.isNonNullExpression(expr) || ts.isAwaitExpression(expr)
    ) expr = expr.expression;
    return expr;
  };

  const moduleExportedString = (
    moduleSpecifier: string,
    name: string,
  ): string | undefined => {
    const importedSource = moduleSourceFiles.get(moduleSpecifier);
    if (!importedSource) return undefined;
    for (const statement of importedSource.statements) {
      if (!ts.isVariableStatement(statement) ||
          !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name ||
            !declaration.initializer) continue;
        const init = stripWrapperExpr(declaration.initializer);
        if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) return init.text;
      }
    }
    return undefined;
  };

  const staticString = (expr: ts.Expression, depth = 0): string | undefined => {
    if (depth > 4) return undefined;
    const unwrapped = stripWrapperExpr(expr);
    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) return unwrapped.text;
    if (!ts.isIdentifier(unwrapped)) return undefined;
    const symbol = checker.getSymbolAtLocation(unwrapped);
    const decl = symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
    if (decl && ts.isImportSpecifier(decl)) {
      const clause = decl.parent.parent;
      if (!ts.isImportClause(clause) || !ts.isImportDeclaration(clause.parent) ||
          !ts.isStringLiteral(clause.parent.moduleSpecifier)) return undefined;
      const importDecl = clause.parent;
      if (!ts.isStringLiteral(importDecl.moduleSpecifier)) return undefined;
      const exported = decl.propertyName?.text ?? decl.name.text;
      return moduleExportedString(importDecl.moduleSpecifier.text, exported);
    }
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer &&
        ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const)) {
      return staticString(decl.initializer, depth + 1);
    }
    return constLiterals.get(unwrapped.text) ?? roleConstants[unwrapped.text];
  };

  const hasExportedPoolIdentityWrapper = (): boolean => {
    const fn = exportedFunction("./helpers/bootstrap-target", "withPoolIdentityVerification");
    if (!fn?.body || fn.parameters.length !== 2 ||
        !ts.isIdentifier(fn.parameters[0].name) || fn.parameters[0].name.text !== "config" ||
        !ts.isIdentifier(fn.parameters[1].name) || fn.parameters[1].name.text !== "verify" ||
        fn.body.statements.length !== 1 || !ts.isReturnStatement(fn.body.statements[0]) ||
        !fn.body.statements[0].expression ||
        !ts.isObjectLiteralExpression(fn.body.statements[0].expression)) return false;
    const properties = fn.body.statements[0].expression.properties;
    if (properties.length !== 2 || !ts.isSpreadAssignment(properties[0]) ||
        !ts.isIdentifier(properties[0].expression) || properties[0].expression.text !== "config" ||
        !ts.isPropertyAssignment(properties[1]) || properties[1].name.getText() !== "onConnect" ||
        !ts.isArrowFunction(properties[1].initializer)) return false;
    const hook = properties[1].initializer;
    if (!hook.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
        hook.parameters.length !== 1 || !ts.isIdentifier(hook.parameters[0].name) ||
        hook.parameters[0].name.text !== "client" || !ts.isBlock(hook.body) ||
        hook.body.statements.length !== 1 ||
        !ts.isExpressionStatement(hook.body.statements[0]) ||
        !ts.isAwaitExpression(hook.body.statements[0].expression)) return false;
    const awaited = hook.body.statements[0].expression.expression;
    if (!ts.isCallExpression(awaited) || !ts.isIdentifier(awaited.expression) ||
        awaited.expression.text !== "verify" || awaited.arguments.length !== 1 ||
        !ts.isArrowFunction(awaited.arguments[0])) return false;
    const queryFn = awaited.arguments[0];
    if (queryFn.parameters.length !== 1 || !ts.isIdentifier(queryFn.parameters[0].name) ||
        queryFn.parameters[0].name.text !== "sql") return false;
    const queryBody = stripWrapperExpr(queryFn.body as ts.Expression);
    return ts.isCallExpression(queryBody) &&
      ts.isPropertyAccessExpression(queryBody.expression) &&
      queryBody.expression.name.text === "query" &&
      ts.isIdentifier(queryBody.expression.expression) &&
      queryBody.expression.expression.text === "client" &&
      queryBody.arguments.length === 1 && ts.isIdentifier(queryBody.arguments[0]) &&
      queryBody.arguments[0].text === "sql";
  };

  const hasSafePoolConstructorImplementation = (): boolean => {
    const fn = exportedFunction("./helpers/safe-pool", "safePool");
    const safePoolModule = moduleSourceFiles.get("./helpers/safe-pool");
    if (!fn?.body || !safePoolModule || fn.parameters.length !== 1 ||
        !ts.isIdentifier(fn.parameters[0].name) || fn.body.statements.length !== 3) return false;
    const poolImport = safePoolModule.statements.some((statement) =>
      ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "pg" && statement.importClause?.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some((item) =>
        (item.propertyName?.text ?? item.name.text) === "Pool",
      ),
    );
    if (!poolImport) return false;
    const first = fn.body.statements[0];
    const second = fn.body.statements[1];
    const third = fn.body.statements[2];
    if (!ts.isVariableStatement(first) || first.declarationList.declarations.length !== 1 ||
        !ts.isIdentifier(first.declarationList.declarations[0].name) ||
        first.declarationList.declarations[0].name.text !== "pool" ||
        !first.declarationList.declarations[0].initializer ||
        !ts.isNewExpression(first.declarationList.declarations[0].initializer) ||
        calleeName(first.declarationList.declarations[0].initializer.expression) !== "Pool" ||
        first.declarationList.declarations[0].initializer.arguments?.length !== 1 ||
        !ts.isIdentifier(first.declarationList.declarations[0].initializer.arguments[0]) ||
        first.declarationList.declarations[0].initializer.arguments[0].text !== fn.parameters[0].name.text ||
        !ts.isExpressionStatement(second) || !ts.isCallExpression(second.expression) ||
        !ts.isPropertyAccessExpression(second.expression.expression) ||
        second.expression.expression.name.text !== "on" ||
        !ts.isIdentifier(second.expression.expression.expression) ||
        second.expression.expression.expression.text !== "pool" ||
        !ts.isReturnStatement(third) || !third.expression || !ts.isIdentifier(third.expression) ||
        third.expression.text !== "pool") return false;
    return true;
  };

  const hasServerIdentityVerifierImplementation = (): boolean => {
    const verifier = exportedFunction("./helpers/bootstrap-target", "verifyDisposableBootstrapServer");
    const assertion = exportedFunction("./helpers/bootstrap-target", "assertDisposableServerIdentity");
    const reader = exportedFunction("./helpers/bootstrap-target", "readServerIdentity");
    const helperSource = moduleSourceFiles.get("./helpers/bootstrap-target");
    if (!verifier?.body || !assertion?.body || !reader?.body || !helperSource ||
        verifier.parameters.length < 3 || !ts.isIdentifier(verifier.parameters[0].name) ||
        !ts.isIdentifier(verifier.parameters[1].name) || !ts.isIdentifier(verifier.parameters[2].name)) return false;
    const urlName = verifier.parameters[0].name.text;
    const queryName = verifier.parameters[1].name.text;
    const optionsName = verifier.parameters[2].name.text;
    let parsesExpectedDatabaseFromUrl = false;
    let readsQuery = false;
    let passesIdentityAndPolicy = false;
    let addressComesFromPolicy = false;
    let constructsUrlFromArgument = false;
    const localNames = new Set<string>();
    const scanVerifier = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) localNames.add(node.name.text);
      if (ts.isNewExpression(node) && calleeName(node.expression) === "URL" &&
          node.arguments?.length === 1 && ts.isIdentifier(node.arguments[0]) &&
          node.arguments[0].text === urlName) constructsUrlFromArgument = true;
      if (ts.isCallExpression(node) && calleeName(node.expression) === "readServerIdentity" &&
          node.arguments.length === 1 && ts.isIdentifier(node.arguments[0]) &&
          node.arguments[0].text === queryName) readsQuery = true;
      if (ts.isPropertyAccessExpression(node) && node.name.text === "pathname" &&
          ts.isIdentifier(node.expression) && node.expression.text === "url") parsesExpectedDatabaseFromUrl = true;
      if (ts.isCallExpression(node) && calleeName(node.expression) === "assertDisposableServerIdentity" &&
          node.arguments.length === 3 && ts.isIdentifier(node.arguments[0]) &&
          node.arguments[0].text === "identity" && ts.isIdentifier(node.arguments[1]) &&
          node.arguments[1].text === "expectedDatabase" && ts.isObjectLiteralExpression(node.arguments[2])) {
        let expectedRole = false;
        let ciAddress: ts.Expression | undefined;
        for (const prop of node.arguments[2].properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const key = ts.isIdentifier(prop.name) ? prop.name.text : prop.name.getText();
          if (key === "expectedRole" && ts.isPropertyAccessExpression(prop.initializer) &&
              ts.isIdentifier(prop.initializer.expression) && prop.initializer.expression.text === optionsName &&
              prop.initializer.name.text === "expectedRole") expectedRole = true;
          if (key === "ciAddress") ciAddress = prop.initializer;
        }
        passesIdentityAndPolicy = expectedRole && Boolean(ciAddress);
        if (ciAddress) {
          let usesConfiguredAddress = false;
          let usesEnvironment = false;
          let usesDefaultAddress = false;
          let usesCiGate = false;
          const inspectPolicy = (part: ts.Node): void => {
            if (ts.isPropertyAccessExpression(part) && part.name.text === "addressVariable" &&
                ts.isIdentifier(part.expression) && part.expression.text === optionsName) usesConfiguredAddress = true;
            if (ts.isPropertyAccessExpression(part) && part.name.text === "env" &&
                ts.isIdentifier(part.expression) && part.expression.text === "process") usesEnvironment = true;
            if (ts.isIdentifier(part) && part.text === "CI_POSTGRES_SERVER_ADDR_VARIABLE") usesDefaultAddress = true;
            if (ts.isCallExpression(part) && calleeName(part.expression) === "ciTestEnvironmentActive") usesCiGate = true;
            ts.forEachChild(part, inspectPolicy);
          };
          inspectPolicy(ciAddress);
          addressComesFromPolicy = usesConfiguredAddress && usesEnvironment && usesDefaultAddress && usesCiGate;
        }
      }
      ts.forEachChild(node, scanVerifier);
    };
    scanVerifier(verifier.body);

    const readerQueryName = reader.parameters[0] && ts.isIdentifier(reader.parameters[0].name)
      ? reader.parameters[0].name.text
      : undefined;
    let readerExecutesIdentitySql = false;
    let readerReturnsAllFields = false;
    const scanReader = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
          node.expression.text === readerQueryName && node.arguments.length === 1 &&
          ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === "IDENTITY_SQL") readerExecutesIdentitySql = true;
      if (ts.isObjectLiteralExpression(node)) {
        const keys = node.properties.flatMap((property) => {
          if (ts.isPropertyAssignment(property)) return [ts.isIdentifier(property.name) ? property.name.text : property.name.getText()];
          return [];
        });
        if (["role", "database", "addr"].every((key) => keys.includes(key))) readerReturnsAllFields = true;
      }
      ts.forEachChild(node, scanReader);
    };
    scanReader(reader.body);

    let checksRole = false;
    let checksDatabase = false;
    let checksAddress = false;
    let checksLoopback = false;
    let checksAddressPolicy = false;
    let validatesDiscoveredAddress = false;
    const scanAssertion = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node)) {
        const left = normalize(node.left.getText());
        const right = normalize(node.right.getText());
        if (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
            left === "identity.role" && right === "expectedRole") checksRole = true;
        if (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
            left === "identity.database" && right === "expectedDatabase") checksDatabase = true;
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
            left === "addr" && right === "expected") checksAddress = true;
        if (left === "policy.ciAddress" && right === "undefined") checksAddressPolicy = true;
      }
      if (ts.isCallExpression(node) && calleeName(node.expression) === "isLoopbackHostname") checksLoopback = true;
      if (ts.isCallExpression(node) && calleeName(node.expression) === "isValidDiscoveredAddress") validatesDiscoveredAddress = true;
      ts.forEachChild(node, scanAssertion);
    };
    scanAssertion(assertion.body);
    const readerSql = helperSource.text;
    return constructsUrlFromArgument && parsesExpectedDatabaseFromUrl && readsQuery &&
      passesIdentityAndPolicy && addressComesFromPolicy && readerExecutesIdentitySql &&
      readerReturnsAllFields && checksRole && checksDatabase && checksAddress &&
      checksLoopback && checksAddressPolicy && validatesDiscoveredAddress &&
      /current_user\s+AS\s+role/i.test(readerSql) &&
      /current_database\(\)\s+AS\s+database/i.test(readerSql) &&
      /inet_server_addr\(\)\s+AS\s+addr/i.test(readerSql) &&
      localNames.has("expectedDatabase") && localNames.has("identity");
  };

  const hasImportedBinding = (
    expr: ts.Expression,
    moduleSpecifier: string,
    exportedName: string,
  ): boolean => importedAs(expr, moduleSpecifier, exportedName);

  const sameBinding = (left: ts.Expression, right: ts.Expression): boolean => {
    const a = stripWrapperExpr(left);
    const b = stripWrapperExpr(right);
    if (ts.isIdentifier(a) && ts.isIdentifier(b)) {
      const sa = checker.getSymbolAtLocation(a);
      const sb = checker.getSymbolAtLocation(b);
      return Boolean(sa && sb && sa === sb);
    }
    return normalize(a.getText()) === normalize(b.getText());
  };

  const configProp = (object: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined => {
    for (const property of object.properties) {
      if (ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) ? property.name.text : property.name.getText()) === key) {
        return property.initializer;
      }
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === key) return property.name;
    }
    return undefined;
  };

  const verifyUrlMatchesConfig = (
    url: ts.Expression,
    config: ts.ObjectLiteralExpression,
  ): boolean => {
    const connectionString = configProp(config, "connectionString");
    if (connectionString) {
      if (!sameBinding(url, connectionString)) return false;
      const trackedUrl = trackExpr(connectionString);
      if (!trackedUrl) return false;
      const base = stripWrapperExpr(connectionString);
      if (trackedUrl.derived) {
        if (!ts.isIdentifier(base)) return false;
        const symbol = checker.getSymbolAtLocation(base);
        const decl = symbol?.declarations?.length === 1 &&
          ts.isVariableDeclaration(symbol.declarations[0])
          ? symbol.declarations[0]
          : undefined;
        if (!decl?.initializer || !ts.isCallExpression(stripWrapperExpr(decl.initializer))) return false;
        const rewrite = stripWrapperExpr(decl.initializer) as ts.CallExpression;
        if (!ts.isPropertyAccessExpression(rewrite.expression) ||
            rewrite.expression.name.text !== "replace" || rewrite.arguments.length !== 2 ||
            !ts.isRegularExpressionLiteral(rewrite.arguments[0]) ||
            rewrite.arguments[0].text !== "/^postgres:\\\/\\\/[^@]+@/" ||
            !ts.isTemplateExpression(rewrite.arguments[1]) ||
            !rewrite.arguments[1].head.text.startsWith("postgres://") ||
            rewrite.arguments[1].templateSpans.at(-1)?.literal.text !== "@" ||
            !ts.isIdentifier(stripWrapperExpr(rewrite.expression.expression)) ||
            !trackExpr(stripWrapperExpr(rewrite.expression.expression) as ts.Expression)) return false;
      }
      return true;
    }

    const database = configProp(config, "database");
    const host = configProp(config, "host");
    const port = configProp(config, "port");
    const urlExpr = stripWrapperExpr(url);
    if (!database || !host || !port || !ts.isIdentifier(urlExpr)) return false;
    const urlSymbol = checker.getSymbolAtLocation(urlExpr);
    const urlDecl = urlSymbol?.declarations?.find(ts.isVariableDeclaration);
    if (!urlDecl?.initializer || !ts.isCallExpression(stripWrapperExpr(urlDecl.initializer))) return false;
    const derive = stripWrapperExpr(urlDecl.initializer) as ts.CallExpression;
    if (!hasImportedBinding(derive.expression, "./helpers/bootstrap-target", "deriveDisposableDatabaseUrl") ||
        derive.arguments.length < 3 || !sameBinding(derive.arguments[1], database)) return false;
    const hostExpr = stripWrapperExpr(host);
    const portExpr = stripWrapperExpr(port);
    if (!ts.isPropertyAccessExpression(hostExpr) || hostExpr.name.text !== "host" ||
        !ts.isPropertyAccessExpression(portExpr) || portExpr.name.text !== "port" ||
        !sameBinding(hostExpr.expression, portExpr.expression)) return false;
    const params = stripWrapperExpr(hostExpr.expression);
    if (!ts.isIdentifier(params)) return false;
    const paramsSymbol = checker.getSymbolAtLocation(params);
    const paramsDecl = paramsSymbol?.declarations?.find(ts.isVariableDeclaration);
    if (!paramsDecl?.initializer) return false;
    let parsesBase = false;
    const findParse = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && calleeName(node.expression) === "parsePgUrl" &&
          node.arguments.length === 1 && sameBinding(node.arguments[0], derive.arguments[0])) parsesBase = true;
      ts.forEachChild(node, findParse);
    };
    findParse(paramsDecl.initializer);
    return parsesBase;
  };

  const wrapperCallbackProof = (
    wrapper: ts.CallExpression,
    config: ts.ObjectLiteralExpression,
  ): { role: string; url: ts.Expression; address: string | undefined } | undefined => {
    if (!hasImportedBinding(wrapper.expression, "./helpers/bootstrap-target", "withPoolIdentityVerification") ||
        !hasExportedPoolIdentityWrapper() || !hasSafePoolConstructorImplementation() ||
        !hasServerIdentityVerifierImplementation() || wrapper.arguments.length !== 2 ||
        !ts.isObjectLiteralExpression(wrapper.arguments[0]) ||
        wrapper.arguments[0] !== config || !ts.isArrowFunction(wrapper.arguments[1])) return undefined;
    const callback = wrapper.arguments[1];
    if (callback.parameters.length !== 1 || !ts.isIdentifier(callback.parameters[0].name)) return undefined;
    const body = stripWrapperExpr(callback.body as ts.Expression);
    if (!ts.isCallExpression(body) ||
        !hasImportedBinding(body.expression, "./helpers/bootstrap-target", "verifyDisposableBootstrapServer") ||
        body.arguments.length < 2 || !ts.isIdentifier(body.arguments[1]) ||
        body.arguments[1].text !== callback.parameters[0].name.text ||
        !sameBinding(body.arguments[1], callback.parameters[0].name as ts.Identifier)) return undefined;
    const url = body.arguments[0];
    if (!verifyUrlMatchesConfig(url, config)) return undefined;
    const optionsArg = body.arguments[2];
    if (!optionsArg || !ts.isObjectLiteralExpression(optionsArg)) return undefined;
    const expectedRoleExpr = configProp(optionsArg, "expectedRole");
    if (!expectedRoleExpr) return undefined;
    const role = staticString(expectedRoleExpr);
    if (!role || role === "ponte") return undefined;
    const configRole = configProp(config, "user");
    if (configRole) {
      const configuredRole = staticString(configRole);
      if (!configuredRole || configuredRole !== role) return undefined;
    }
    const addressExpr = configProp(optionsArg, "addressVariable");
    const address = addressExpr ? staticString(addressExpr) : undefined;
    if (addressExpr && !address) return undefined;
    if (address && !/^PONTE_CI_[A-Z0-9_]+$/.test(address)) return undefined;
    let isolatedTarget = false;
    const urlRoot = stripWrapperExpr(url);
    const urlSymbol = ts.isIdentifier(urlRoot) ? checker.getSymbolAtLocation(urlRoot) : undefined;
    const urlDeclaration = urlSymbol?.declarations?.length === 1 &&
      ts.isVariableDeclaration(urlSymbol.declarations[0])
      ? urlSymbol.declarations[0]
      : undefined;
    const inspectIsolatedOrigin = (root: ts.Node): void => {
      const inspect = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === "isolatedUrl" &&
            trackExpr(node)?.kind === "bootstrap") isolatedTarget = true;
        ts.forEachChild(node, inspect);
      };
      inspect(root);
    };
    inspectIsolatedOrigin(urlDeclaration?.initializer ?? url);
    if (isolatedTarget && address !== "PONTE_CI_ISOLATED_POSTGRES_SERVER_ADDR") return undefined;
    if (!isolatedTarget && address && address !== "PONTE_CI_POSTGRES_SERVER_ADDR") return undefined;
    return { role, url, address };
  };

  const directPoolBinding = (call: ts.CallExpression): { id: ts.Identifier; symbol: ts.Symbol } | undefined => {
    const parent = call.parent;
    let id: ts.Identifier | undefined;
    if (ts.isVariableDeclaration(parent) && parent.initializer === call && ts.isIdentifier(parent.name)) {
      id = parent.name;
    } else if (ts.isBinaryExpression(parent) && parent.right === call &&
               parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(parent.left)) {
      id = parent.left;
    }
    if (!id) return undefined;
    const symbol = checker.getSymbolAtLocation(id);
    return symbol ? { id, symbol } : undefined;
  };

  const isSafePoolIdentityConsumer = (call: ts.CallExpression): boolean => {
    if (!importedAs(call.expression, "../src/server/rewrap/worker", "assertRewrapWorkerIdentity") ||
        call.arguments.length !== 1) return false;
    const fn = exportedFunction("../src/server/rewrap/worker", "assertRewrapWorkerIdentity");
    if (!fn?.body || fn.parameters.length !== 1 || !ts.isIdentifier(fn.parameters[0].name) ||
        fn.parameters[0].name.text !== "client" || fn.body.statements.length !== 2 ||
        !ts.isVariableStatement(fn.body.statements[0]) ||
        fn.body.statements[0].declarationList.declarations.length !== 1 ||
        !ts.isIdentifier(fn.body.statements[0].declarationList.declarations[0].name) ||
        fn.body.statements[0].declarationList.declarations[0].name.text !== "result" ||
        !fn.body.statements[0].declarationList.declarations[0].initializer ||
        !ts.isIfStatement(fn.body.statements[1])) return false;
    const query = stripWrapperExpr(fn.body.statements[0].declarationList.declarations[0].initializer!);
    if (!ts.isCallExpression(query) || !ts.isPropertyAccessExpression(query.expression) ||
        query.expression.name.text !== "query" || !ts.isIdentifier(query.expression.expression) ||
        query.expression.expression.text !== "client" || query.arguments.length !== 1 ||
        !ts.isStringLiteral(query.arguments[0]) ||
        !/SELECT\s+current_user\s+AS\s+principal/i.test(query.arguments[0].text)) return false;
    let queryOnly = true;
    const inspect = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node !== query &&
          !(ts.isNewExpression(node.expression) && calleeName(node.expression) === "RewrapWorkerError")) queryOnly = false;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) queryOnly = false;
      ts.forEachChild(node, inspect);
    };
    inspect(fn.body);
    return queryOnly;
  };

  const hasNoPoolHookOverride = (call: ts.CallExpression): boolean => {
    const binding = directPoolBinding(call);
    if (!binding) return false;
    let safe = true;
    const poolAliases = new Set<ts.Symbol>([binding.symbol]);
    const optionsAliases = new Set<ts.Symbol>();
    const rootAndPath = (expr: ts.Expression): { root: ts.Symbol; path: string[] } | undefined => {
      const path: string[] = [];
      let current = stripWrapperExpr(expr);
      while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
        path.unshift(ts.isPropertyAccessExpression(current)
          ? current.name.text
          : current.argumentExpression && (ts.isStringLiteral(current.argumentExpression) || ts.isNumericLiteral(current.argumentExpression))
            ? current.argumentExpression.text
            : "*");
        current = current.expression;
      }
      if (!ts.isIdentifier(current)) return undefined;
      const root = checker.getSymbolAtLocation(current);
      return root ? { root, path } : undefined;
    };
    // Track direct aliases and aliases of the options object before checking
    // writes, so a same-file local cannot mutate the hook through a new name.
    let changed = true;
    while (changed) {
      changed = false;
      const collectAliases = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const target = checker.getSymbolAtLocation(node.name);
          const source = rootAndPath(node.initializer);
          if (target && source && poolAliases.has(source.root) && source.path.length === 0 &&
              !poolAliases.has(target)) {
            poolAliases.add(target);
            changed = true;
          }
          if (target && source && poolAliases.has(source.root) && source.path[0] === "options" &&
              !optionsAliases.has(target)) {
            optionsAliases.add(target);
            changed = true;
          }
          if (target && source && optionsAliases.has(source.root) && !optionsAliases.has(target)) {
            optionsAliases.add(target);
            changed = true;
          }
        }
        ts.forEachChild(node, collectAliases);
      };
      collectAliases(sf);
    }
    const visit = (node: ts.Node): void => {
      if (!safe) return;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          node.getStart(sf) > call.getStart(sf) && ts.isIdentifier(node.left)) {
        const target = checker.getSymbolAtLocation(node.left);
        if (target === binding.symbol || (target && poolAliases.has(target)) ||
            (target && optionsAliases.has(target))) safe = false;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = rootAndPath(node.left);
        if (target && (poolAliases.has(target.root) || optionsAliases.has(target.root)) &&
            (target.path[0] === "options" || target.path[0] === "onConnect")) safe = false;
      }
      if (ts.isCallExpression(node)) {
        const isObjectMutation = ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.getText() === "Object" &&
          ["assign", "defineProperty", "defineProperties"].includes(node.expression.name.text);
        if (isObjectMutation && node.arguments.some((arg) => {
          const source = rootAndPath(arg);
          return source && (poolAliases.has(source.root) || optionsAliases.has(source.root));
        })) safe = false;
        if (node.arguments.some((arg) => {
          const source = rootAndPath(arg);
          return source && source.path.length === 0 && poolAliases.has(source.root);
        }) && !isSafePoolIdentityConsumer(node)) safe = false;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return safe;
  };

  const verifiedWrapperForPool = (
    call: ts.CallExpression,
  ): { config: ts.ObjectLiteralExpression; role: string } | undefined => {
    if (calleeName(call.expression) !== "safePool" ||
        !hasImportedBinding(call.expression, "./helpers/safe-pool", "safePool") ||
        !hasSafePoolConstructorImplementation() || call.arguments.length !== 1 ||
        !ts.isCallExpression(call.arguments[0]) || !hasNoPoolHookOverride(call)) return undefined;
    const wrapper = call.arguments[0];
    if (!ts.isObjectLiteralExpression(wrapper.arguments[0])) return undefined;
    const proof = wrapperCallbackProof(wrapper, wrapper.arguments[0]);
    return proof ? { config: wrapper.arguments[0], role: proof.role } : undefined;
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

  // SQL values are resolved at the use site, from symbol-identified write
  // events. This is separate from role literals, which serve other checks.
  type SqlWrite = { binding: ts.Symbol; node: ts.Node; value?: ts.Expression; declaration?: boolean };
  const sqlWrites: SqlWrite[] = [];
  const sqlCalls: ts.CallExpression[] = [];
  // These conditions are SQL-specific: the general provenance model has its
  // own dominance rules. Optional-chain children can be skipped; later case
  // expressions can be skipped when an earlier clause matches.
  const sqlWriteMayBeSkipped = (event: ts.Node): boolean => {
    let child = event;
    while (child.parent && child.parent !== executionScope(event)) {
      const parent = child.parent;
      if ((ts.isElementAccessExpression(parent) || ts.isCallExpression(parent)) &&
          ts.isOptionalChain(parent) && parent.expression !== child) return true;
      if (ts.isCaseClause(parent) && parent.expression === child) {
        const clauses = parent.parent.clauses;
        if (clauses.some((clause) => clause !== parent && ts.isCaseClause(clause) &&
            clause.getStart(sf) < parent.getStart(sf))) return true;
      }
      child = parent;
    }
    return false;
  };
  // Unlike sharesLoopBody, this also recognizes repeatedly evaluated headers.
  // A for initializer and a for-in/of iterable are evaluated only once.
  const sharesSqlRepeatedLoop = (event: ts.Node, use: ts.Node): boolean => {
    let loop: ts.Node | undefined = use.parent;
    while (loop && loop !== executionScope(use)) {
      if ((ts.isWhileStatement(loop) || ts.isDoStatement(loop) || ts.isForStatement(loop) ||
           ts.isForInStatement(loop) || ts.isForOfStatement(loop)) && within(event, loop)) {
        const useRepeats = within(use, loop.statement) ||
          ((ts.isWhileStatement(loop) || ts.isDoStatement(loop)) && within(use, loop.expression)) ||
          (ts.isForStatement(loop) && Boolean((loop.condition && within(use, loop.condition)) ||
            (loop.incrementor && within(use, loop.incrementor))));
        const eventRepeats = within(event, loop.statement) ||
          ((ts.isWhileStatement(loop) || ts.isDoStatement(loop)) && within(event, loop.expression)) ||
          (ts.isForStatement(loop) && Boolean((loop.condition && within(event, loop.condition)) ||
            (loop.incrementor && within(event, loop.incrementor))));
        if (useRepeats && eventRepeats) return true;
      }
      loop = loop.parent;
    }
    return false;
  };
  const recordSqlTargets = (target: ts.Node, node: ts.Node, value?: ts.Expression, declaration = false): void => {
    if (ts.isIdentifier(target)) {
      const binding = bindingOf(target);
      if (binding) sqlWrites.push({ binding, node, value, declaration });
    } else if (ts.isVariableDeclarationList(target)) {
      target.declarations.forEach((decl) => recordSqlTargets(decl.name, node));
    } else if (ts.isObjectBindingPattern(target) || ts.isArrayBindingPattern(target)) {
      target.elements.forEach((element) => {
        if (ts.isBindingElement(element)) recordSqlTargets(element.name, node);
      });
    } else if (ts.isObjectLiteralExpression(target)) {
      target.properties.forEach((prop) => {
        if (ts.isShorthandPropertyAssignment(prop)) recordSqlTargets(prop.name, node);
        else if (ts.isPropertyAssignment(prop)) recordSqlTargets(prop.initializer, node);
        else if (ts.isSpreadAssignment(prop)) recordSqlTargets(prop.expression, node);
      });
    } else if (ts.isArrayLiteralExpression(target)) {
      target.elements.forEach((element) => { if (!ts.isOmittedExpression(element)) recordSqlTargets(element, node); });
    } else if (ts.isSpreadElement(target) || ts.isParenthesizedExpression(target)) {
      recordSqlTargets(target.expression, node);
    } else if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      recordSqlTargets(target.left, node);
    }
  };
  const collectSqlWrites = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) sqlCalls.push(node);
    if (ts.isVariableDeclaration(node)) {
      recordSqlTargets(node.name, node, ts.isIdentifier(node.name) ? node.initializer : undefined, true);
    } else if (ts.isBinaryExpression(node) &&
               node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
               node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const value = node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)
        ? node.right : undefined;
      recordSqlTargets(node.left, node, value);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
               (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      recordSqlTargets(node.operand, node);
    } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      recordSqlTargets(node.initializer, node.initializer);
    }
    ts.forEachChild(node, collectSqlWrites);
  };
  collectSqlWrites(sf);

  // noLib intentionally supplies no standard-library declarations. An
  // unresolved eval identifier is the intrinsic candidate; a locally bound
  // identifier is not. The compiler creates a declaration-less globalThis
  // symbol even with noLib, so check declarations rather than symbol presence.
  const isUnbound = (id: ts.Identifier): boolean =>
    !checker.getSymbolAtLocation(id)?.declarations?.length;
  const unwrapEvalExpr = (expression: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
           ts.isNonNullExpression(expression) || ts.isTypeAssertionExpression(expression)) {
      expression = expression.expression;
    }
    return expression;
  };
  // Resolve immutable global-object aliases by binding, never by their names.
  // An unresolved receiver is handled separately as a possible eval source.
  const isIntrinsicGlobal = (expression: ts.Expression, seen = new Set<ts.Symbol>()): boolean => {
    const value = unwrapEvalExpr(expression);
    if (!ts.isIdentifier(value)) return false;
    if (value.text === "globalThis" && isUnbound(value)) return true;
    const symbol = bindingOf(value);
    if (!symbol || seen.has(symbol) || symbol.declarations?.length !== 1) return false;
    const declaration = symbol.declarations[0];
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer ||
        !ts.isVariableDeclarationList(declaration.parent) ||
        !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
    const next = new Set(seen);
    next.add(symbol);
    return isIntrinsicGlobal(declaration.initializer, next);
  };
  const mayAccessEvalProperty = (expression: ts.Expression): boolean => {
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text === "eval";
    if (!ts.isElementAccessExpression(expression)) return false;
    const key = unwrapEvalExpr(expression.argumentExpression);
    if (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) return key.text === "eval";
    if (ts.isNumericLiteral(key)) return false;
    // A dynamic property could be "eval", even on an unresolved receiver.
    return true;
  };
  const evalPropertyOrigin = (value: ts.Expression): "intrinsic" | "unresolved" | undefined => {
    if ((!ts.isPropertyAccessExpression(value) && !ts.isElementAccessExpression(value)) ||
        !mayAccessEvalProperty(value)) return undefined;
    // An unknown receiver might hold eval too, so retain uncertainty.
    return isIntrinsicGlobal(value.expression) ? "intrinsic" : "unresolved";
  };
  const evalAliases = new Set<ts.Symbol>();
  const mayBeEval = (expression: ts.Expression): boolean => {
    const value = unwrapEvalExpr(expression);
    if (ts.isIdentifier(value)) {
      if (value.text === "eval" && isUnbound(value)) return true;
      const binding = bindingOf(value);
      return Boolean(binding && evalAliases.has(binding));
    }
    if (evalPropertyOrigin(value) !== undefined) return true;
    // Branches and comma expressions may select an eval value. Do not infer
    // helper returns, object properties, or callbacks from their contents.
    if (ts.isConditionalExpression(value)) return mayBeEval(value.whenTrue) || mayBeEval(value.whenFalse);
    if (ts.isBinaryExpression(value)) {
      if (value.operatorToken.kind === ts.SyntaxKind.CommaToken ||
          value.operatorToken.kind === ts.SyntaxKind.EqualsToken) return mayBeEval(value.right);
      if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
           ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)) {
        return mayBeEval(value.left) || mayBeEval(value.right);
      }
    }
    return false;
  };
  // Destructuring the intrinsic property is also a symbol-resolved alias.
  const globalEvalBindings: ts.Symbol[] = [];
  const collectGlobalEvalBindings = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      // A property named eval on an unknown object can also be intrinsic.
      for (const element of node.name.elements) {
        const property = element.propertyName ?? element.name;
        if ((ts.isIdentifier(property) || ts.isStringLiteral(property)) && property.text === "eval" &&
            ts.isIdentifier(element.name)) {
          const binding = bindingOf(element.name);
          if (binding) globalEvalBindings.push(binding);
        }
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isObjectLiteralExpression(node.left)) {
      for (const property of node.left.properties) {
        if (ts.isPropertyAssignment(property) &&
            (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === "eval" &&
            ts.isIdentifier(property.initializer)) {
          const binding = bindingOf(property.initializer);
          if (binding) globalEvalBindings.push(binding);
        } else if (ts.isShorthandPropertyAssignment(property) && property.name.text === "eval") {
          const binding = bindingOf(property.name);
          if (binding) globalEvalBindings.push(binding);
        }
      }
    }
    ts.forEachChild(node, collectGlobalEvalBindings);
  };
  collectGlobalEvalBindings(sf);
  globalEvalBindings.forEach((binding) => evalAliases.add(binding));
  // A symbol remains a possible alias if any static write can assign eval,
  // including a conditional write or a later reassignment of unknown identity.
  let aliasesChanged = true;
  while (aliasesChanged) {
    aliasesChanged = false;
    for (const write of sqlWrites) {
      if (write.value && !evalAliases.has(write.binding) && mayBeEval(write.value)) {
        evalAliases.add(write.binding);
        aliasesChanged = true;
      }
    }
  }
  // At a call target or possible escape site, an unresolved identifier or a
  // bound callable with an unresolved value may denote eval. Merely reading an
  // unresolved identifier does not create an event. A resolved local function
  // is not inferred to be intrinsic by its spelling.
  const definitelyNotEval = (expression: ts.Expression | undefined): boolean => {
    if (!expression) return false;
    const initial = unwrapEvalExpr(expression);
    if (ts.isIdentifier(initial)) {
      const referenced = bindingOf(initial);
      if (referenced?.declarations?.length === 1 && ts.isFunctionDeclaration(referenced.declarations[0]) &&
          !sqlWrites.some((write) => write.binding === referenced && !write.declaration)) return true;
    }
    return ts.isArrowFunction(initial) || ts.isFunctionExpression(initial) ||
      ts.isStringLiteral(initial) || ts.isNumericLiteral(initial) ||
      ts.isObjectLiteralExpression(initial) || ts.isArrayLiteralExpression(initial);
  };
  const isUnknownCallable = (expression: ts.Expression): boolean => {
    const value = unwrapEvalExpr(expression);
    if (ts.isConditionalExpression(value)) {
      return isUnknownCallable(value.whenTrue) || isUnknownCallable(value.whenFalse);
    }
    if (ts.isBinaryExpression(value)) {
      if (value.operatorToken.kind === ts.SyntaxKind.CommaToken ||
          value.operatorToken.kind === ts.SyntaxKind.EqualsToken) return isUnknownCallable(value.right);
      if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
           ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)) {
        return isUnknownCallable(value.left) || isUnknownCallable(value.right);
      }
    }
    if (!ts.isIdentifier(value)) return false;
    const symbol = bindingOf(value);
    if (!symbol?.declarations?.length) return true;
    if (symbol.declarations.some((declaration) => ts.isParameter(declaration) ||
        (ts.isVariableDeclaration(declaration) && !definitelyNotEval(declaration.initializer)))) return true;
    return sqlWrites.some((write) => write.binding === symbol && !write.declaration && !definitelyNotEval(write.value));
  };
  const evalCalls: { node: ts.Node; direct: boolean }[] = [];
  for (const node of sqlCalls) {
    const callee = unwrapEvalExpr(node.expression);
    if (mayBeEval(callee) || isUnknownCallable(callee)) {
      // Only a non-optional call whose reference name is eval can be direct.
      evalCalls.push({ node, direct: ts.isIdentifier(callee) && callee.text === "eval" && !ts.isOptionalChain(node) });
    } else if (ts.isPropertyAccessExpression(callee) &&
               (callee.name.text === "call" || callee.name.text === "apply") &&
               (mayBeEval(callee.expression) || isUnknownCallable(unwrapEvalExpr(callee.expression)))) {
      evalCalls.push({ node, direct: false });
    } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "apply" &&
               ts.isIdentifier(callee.expression) && callee.expression.text === "Reflect" &&
               isUnbound(callee.expression) && node.arguments[0] &&
               (mayBeEval(node.arguments[0]) || isUnknownCallable(unwrapEvalExpr(node.arguments[0])))) {
      evalCalls.push({ node, direct: false });
    }
  }
  // Passing or storing an intrinsic or possibly callable value can hand it to
  // code we cannot analyze. Check only syntactic escape sites, not ordinary
  // identifier reads. Treat an escape as a possible indirect eval at that site;
  // do not assume anything about how the recipient uses it later.
  const containsEvalValue = (expression: ts.Expression): boolean => {
    const value = unwrapEvalExpr(expression);
    if (mayBeEval(value) || isUnknownCallable(value)) return true;
    if (ts.isObjectLiteralExpression(value)) return value.properties.some((property) => {
      if (ts.isPropertyAssignment(property)) return containsEvalValue(property.initializer);
      if (ts.isShorthandPropertyAssignment(property)) return containsEvalValue(property.name);
      if (ts.isSpreadAssignment(property)) return containsEvalValue(property.expression);
      return false;
    });
    if (ts.isArrayLiteralExpression(value)) return value.elements.some((element) =>
      !ts.isOmittedExpression(element) && containsEvalValue(ts.isSpreadElement(element) ? element.expression : element));
    return false;
  };
  const evalEscapes: ts.Node[] = [];
  const collectEvalEscapes = (node: ts.Node): void => {
    let escape = false;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      escape = (node.arguments ?? []).some((argument) =>
        containsEvalValue(ts.isSpreadElement(argument) ? argument.expression : argument));
      if (ts.isPropertyAccessExpression(node.expression) && mayBeEval(node.expression.expression)) {
        // E.g. eval.bind(...) can return or hand out a callable eval value.
        escape = true;
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
               (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))) {
      escape = containsEvalValue(node.right);
    } else if (ts.isPropertyAssignment(node)) {
      escape = containsEvalValue(node.initializer);
    } else if (ts.isShorthandPropertyAssignment(node)) {
      escape = containsEvalValue(node.name);
    } else if (ts.isArrayLiteralExpression(node)) {
      escape = containsEvalValue(node);
    } else if (ts.isReturnStatement(node) && node.expression) {
      escape = containsEvalValue(node.expression);
    }
    if (escape) {
      evalEscapes.push(node);
      evalCalls.push({ node, direct: false });
    }
    ts.forEachChild(node, collectEvalEscapes);
  };
  collectEvalEscapes(sf);

  // A function body is not an execution site merely because it contains a
  // possible eval call. Resolve the function's lexical binding and require
  // some reference to that same binding outside its own body before treating
  // the body as potentially executable. This deliberately remains
  // conservative for aliases, calls in any control-flow branch/loop, helper
  // arguments, property/object escapes, and reassigned bindings: those all
  // create binding-resolved references. An unreferenced declaration (or
  // function-valued local) is inert, and a same-spelled shadow is irrelevant.
  const callableBinding = (fn: ts.FunctionLikeDeclaration): ts.Symbol | undefined => {
    if (ts.isFunctionDeclaration(fn) && fn.name) {
      return checker.getSymbolAtLocation(fn.name);
    }
    if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) ||
        ts.isSetAccessorDeclaration(fn)) {
      return checker.getSymbolAtLocation(fn.name);
    }
    let expression: ts.Node = fn;
    while (expression.parent && (
      ts.isParenthesizedExpression(expression.parent) ||
      ts.isAsExpression(expression.parent) ||
      ts.isNonNullExpression(expression.parent) ||
      ts.isTypeAssertionExpression(expression.parent)
    )) expression = expression.parent;
    const parent = expression.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer === expression &&
        ts.isIdentifier(parent.name)) {
      return checker.getSymbolAtLocation(parent.name);
    }
    if (ts.isBinaryExpression(parent) && parent.right === expression &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(parent.left)) {
      return checker.getSymbolAtLocation(parent.left);
    }
    if (ts.isPropertyAssignment(parent) && parent.initializer === expression) {
      return checker.getSymbolAtLocation(parent.name);
    }
    if (ts.isPropertyDeclaration(parent) && parent.initializer === expression) {
      return checker.getSymbolAtLocation(parent.name);
    }
    return undefined;
  };
  const hasExportModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword ||
        modifier.kind === ts.SyntaxKind.DefaultKeyword,
    ));
  const isExportedBinding = (binding: ts.Symbol): boolean => {
    for (const declaration of binding.declarations ?? []) {
      let owner: ts.Node = declaration;
      while (ts.isBindingElement(owner) || ts.isObjectBindingPattern(owner) ||
             ts.isArrayBindingPattern(owner) || ts.isVariableDeclaration(owner) ||
             ts.isVariableDeclarationList(owner)) {
        owner = owner.parent;
      }
      if (hasExportModifier(owner)) return true;
    }
    let exported = false;
    const visitExports = (node: ts.Node): void => {
      if (exported) return;
      if (ts.isExportSpecifier(node)) {
        const symbol = checker.getSymbolAtLocation(node.propertyName ?? node.name);
        if (symbol === binding ||
            (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0 &&
             checker.getAliasedSymbol(symbol) === binding)) {
          exported = true;
          return;
        }
      } else if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression) &&
                 checker.getSymbolAtLocation(node.expression) === binding) {
        exported = true;
        return;
      }
      ts.forEachChild(node, visitExports);
    };
    visitExports(sf);
    return exported;
  };
  const unwrapExpression = (node: ts.Node): ts.Node => {
    let expression = node;
    while (expression.parent && (
      ts.isParenthesizedExpression(expression.parent) ||
      ts.isAsExpression(expression.parent) ||
      ts.isNonNullExpression(expression.parent) ||
      ts.isTypeAssertionExpression(expression.parent)
    )) expression = expression.parent;
    return expression;
  };
  const expressionIsExported = (node: ts.Expression): boolean => {
    const expression = unwrapExpression(node);
    const parent = expression.parent;
    if (ts.isExportAssignment(parent) && parent.expression === expression) return true;
    if (ts.isVariableDeclaration(parent) && parent.initializer === expression &&
        ts.isIdentifier(parent.name)) {
      const binding = checker.getSymbolAtLocation(parent.name);
      if (binding && isExportedBinding(binding)) return true;
    }
    if (ts.isPropertyAssignment(parent) && parent.initializer === expression &&
        ts.isObjectLiteralExpression(parent.parent)) {
      return expressionIsExported(parent.parent);
    }
    return false;
  };
  const classIsExported = (node: ts.ClassDeclaration | ts.ClassExpression): boolean => {
    if (hasExportModifier(node)) return true;
    if (ts.isClassDeclaration(node) && node.name) {
      const binding = checker.getSymbolAtLocation(node.name);
      if (binding && isExportedBinding(binding)) return true;
    }
    return ts.isClassExpression(node) && expressionIsExported(node);
  };
  const activationSitesForBinding = (
    binding: ts.Symbol,
    seenBindings = new Set<ts.Symbol>(),
  ): ts.Node[] => {
    if (seenBindings.has(binding)) return [];
    const nextBindings = new Set(seenBindings);
    nextBindings.add(binding);
    const sites: ts.Node[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === binding) {
        const parent = node.parent;
        if ((ts.isVariableDeclaration(parent) && parent.name === node) ||
            (ts.isFunctionDeclaration(parent) && parent.name === node) ||
            ((ts.isMethodDeclaration(parent) || ts.isGetAccessorDeclaration(parent) ||
              ts.isSetAccessorDeclaration(parent) || ts.isPropertyAssignment(parent) ||
              ts.isPropertyDeclaration(parent)) && parent.name === node) ||
            (ts.isParameter(parent) && parent.name === node)) return;
        // Rebinding alone does not execute the function. Calls using the
        // resulting ambiguous binding are still found below and remain
        // conservative.
        if (ts.isBinaryExpression(parent) && parent.left === node &&
            parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return;

        let reference: ts.Node = node;
        if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) {
          reference = node.parent;
        }
        while (reference.parent && (
          ts.isParenthesizedExpression(reference.parent) ||
          ts.isAsExpression(reference.parent) ||
          ts.isNonNullExpression(reference.parent) ||
          ts.isTypeAssertionExpression(reference.parent)
        )) reference = reference.parent;

        // Direct, optional, and .call/.apply invocations are execution sites.
        const directCall = reference.parent;
        if (ts.isCallExpression(directCall) && directCall.expression === reference) {
          sites.push(directCall);
          return;
        }
        if (ts.isPropertyAccessExpression(directCall) &&
            (directCall.name.text === "call" || directCall.name.text === "apply") &&
            ts.isCallExpression(directCall.parent) &&
            directCall.parent.expression === directCall) {
          sites.push(directCall.parent);
          return;
        }

        // Passing/storing/returning the value is an escape, and may invoke it
        // synchronously or later. Keep the escape site fail-closed.
        let ancestor: ts.Node = reference;
        while (ancestor.parent && !ts.isStatement(ancestor.parent) &&
               !ts.isFunctionLike(ancestor.parent)) {
          const owner = ancestor.parent;
          if ((ts.isCallExpression(owner) || ts.isNewExpression(owner)) &&
              (owner.arguments ?? []).some((arg) => within(reference, arg))) {
            sites.push(owner);
            return;
          }
          if ((ts.isPropertyAssignment(owner) && within(reference, owner.initializer)) ||
              (ts.isShorthandPropertyAssignment(owner) && owner.name === reference) ||
              (ts.isArrayLiteralExpression(owner) && within(reference, owner)) ||
              (ts.isReturnStatement(owner) && owner.expression && within(reference, owner.expression))) {
            sites.push(owner);
            return;
          }
          ancestor = owner;
        }

        // A simple local alias is not an execution by itself. Follow its
        // binding so only a later call or escape of that alias activates the
        // original function. Conditional initializer branches are included.
        let container: ts.Node = reference;
        while (container.parent && (
          ts.isParenthesizedExpression(container.parent) ||
          ts.isAsExpression(container.parent) ||
          ts.isNonNullExpression(container.parent) ||
          ts.isTypeAssertionExpression(container.parent) ||
          ts.isConditionalExpression(container.parent) ||
          (ts.isBinaryExpression(container.parent) &&
           [ts.SyntaxKind.CommaToken, ts.SyntaxKind.BarBarToken,
            ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken]
             .includes(container.parent.operatorToken.kind))
        )) container = container.parent;
        const aliasParent = container.parent;
        let alias: ts.Symbol | undefined;
        if (ts.isVariableDeclaration(aliasParent) && aliasParent.initializer === container &&
            ts.isIdentifier(aliasParent.name)) {
          alias = checker.getSymbolAtLocation(aliasParent.name);
        } else if (ts.isBinaryExpression(aliasParent) && aliasParent.right === container &&
                   aliasParent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                   ts.isIdentifier(aliasParent.left)) {
          alias = checker.getSymbolAtLocation(aliasParent.left);
        }
        if (alias) {
          sites.push(...activationSitesForBinding(alias, nextBindings));
          return;
        }

        // Any other unresolved read is ambiguous (for example a property or
        // computed use the local scanner cannot model); preserve invalidation.
        sites.push(node);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return sites;
  };

  const functionIsExported = (
    fn: ts.FunctionLikeDeclaration,
    binding: ts.Symbol,
  ): boolean => {
    if (hasExportModifier(fn) || isExportedBinding(binding)) return true;
    let container: ts.Node | undefined;
    if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) ||
        ts.isSetAccessorDeclaration(fn)) {
      container = fn.parent;
    } else {
      let expression: ts.Node = fn;
      while (expression.parent && (
        ts.isParenthesizedExpression(expression.parent) ||
        ts.isAsExpression(expression.parent) ||
        ts.isNonNullExpression(expression.parent) ||
        ts.isTypeAssertionExpression(expression.parent)
      )) expression = expression.parent;
      const parent = expression.parent;
      if (ts.isPropertyAssignment(parent) && parent.initializer === expression) {
        container = parent.parent;
      } else if (ts.isPropertyDeclaration(parent) && parent.initializer === expression) {
        container = parent.parent;
      }
    }
    if (container &&
        (ts.isClassDeclaration(container) || ts.isClassExpression(container)) &&
        classIsExported(container)) return true;
    if (container && ts.isObjectLiteralExpression(container) &&
        expressionIsExported(container)) return true;
    let expression: ts.Node = fn;
    while (expression.parent && (
      ts.isParenthesizedExpression(expression.parent) ||
      ts.isAsExpression(expression.parent) ||
      ts.isNonNullExpression(expression.parent) ||
      ts.isTypeAssertionExpression(expression.parent)
    )) expression = expression.parent;
    const parent = expression.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer === expression) {
      let owner: ts.Node = parent.parent;
      while (ts.isVariableDeclarationList(owner)) owner = owner.parent;
      if (hasExportModifier(owner)) return true;
    }
    return ts.isExportAssignment(parent) && within(expression, parent.expression);
  };

  function functionMayExecute(
    fn: ts.Node,
    use: ts.Node,
    seen = new Set<ts.Node>(),
  ): boolean {
    if (!(ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) ||
          ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn) ||
          ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn))) return true;
    if (seen.has(fn)) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(fn);
    const binding = callableBinding(fn);
    // Anonymous callbacks and function values without a single lexical
    // binding can escape through their syntactic parent; keep them fail-closed.
    if (!binding) return true;
    // An exported declaration may be invoked by another module without any
    // same-file reference. Treat that public entry point as reachable.
    if (functionIsExported(fn, binding)) return true;
    const useScope = executionScope(use);
    const canReachUse = (site: ts.Node): boolean => {
      const siteScope = executionScope(site);
      if (siteScope === sf && useScope !== sf) {
        // Module setup executes before a test/helper body is entered.
        return true;
      }
      if (siteScope === useScope) {
        return site.getStart(sf) < use.getStart(sf) ||
          sharesSqlRepeatedLoop(site, use);
      }
      if (siteScope !== sf && ts.isFunctionLike(siteScope)) {
        return functionMayExecute(siteScope, use, nextSeen);
      }
      return false;
    };
    return activationSitesForBinding(binding).some(canReachUse);
  }
  const isMutableScriptGlobal = (binding: ts.Symbol): boolean => {
    if (ts.isExternalModule(sf)) return false;
    return Boolean(binding.declarations?.some((declaration) => {
      let owner: ts.Node = declaration;
      while (ts.isBindingElement(owner) || ts.isObjectBindingPattern(owner) ||
             ts.isArrayBindingPattern(owner)) owner = owner.parent;
      if (!ts.isVariableDeclaration(owner) || !ts.isVariableDeclarationList(owner.parent)) return false;
      const list = owner.parent;
      if (list.flags & ts.NodeFlags.Const) return false;
      if (!(list.flags & ts.NodeFlags.BlockScoped)) return varScope(owner) === sf;
      return ts.isVariableStatement(list.parent) && list.parent.parent === sf;
    }));
  };

  /** Return exact text only if every modeled path agrees at this use. */
  const resolveSqlText = (expr: ts.Expression, seen = new Set<ts.Symbol>()): string | undefined => {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
    if (ts.isIdentifier(expr)) {
      const binding = bindingOf(expr);
      if (!binding || seen.has(binding)) return undefined;
      const next = new Set(seen);
      next.add(binding);
      // Direct eval sees the call's lexical environment. Indirect eval sees
      // script globals instead, irrespective of shadowing at the call site.
      const useScope = executionScope(expr);
      const evalWrites: SqlWrite[] = evalCalls.filter(({ node, direct }) => {
        const callScope = executionScope(node);
        // The containing function is already the scanner's active analysis
        // context when the query and eval share it. For another function body,
        // require a binding-resolved reference before treating its eval as
        // reachable; spelling alone can never connect a shadowing call.
        if (callScope !== useScope && !functionMayExecute(callScope, expr)) return false;
        return direct
          ? checker.resolveName(expr.text, node, ts.SymbolFlags.Value, false) === binding
          : isMutableScriptGlobal(binding);
      }).map(({ node }) => ({ binding, node }));
      const events = [...sqlWrites.filter((event) => event.binding === binding), ...evalWrites];
      // Escaped eval may be retained and invoked after any intervening write.
      if (isMutableScriptGlobal(binding) && evalEscapes.some((escape) => {
        const escapeScope = executionScope(escape);
        if (escapeScope !== useScope && !functionMayExecute(escapeScope, expr)) return false;
        return escapeScope !== useScope || escape.getEnd() <= expr.getStart(sf) ||
          (escape.getStart(sf) > expr.getStart(sf) && sharesSqlRepeatedLoop(escape, expr));
      })) return undefined;
      // Captured writes or mutable outer variables can execute in an unknown
      // order. Do not assume an unused closure or escaped callback is inert.
      const foreignWrite = events.some((event) => !event.declaration && executionScope(event.node) !== useScope);
      if (foreignWrite) return undefined;
      const relevant = events.filter((event) => event.node.getEnd() <= expr.getStart(sf) &&
        (executionScope(event.node) === useScope || (event.declaration && within(expr, executionScope(event.node)))))
        .sort((a, b) => a.node.getEnd() - b.node.getEnd());
      let result: string | undefined;
      for (const event of relevant) {
        const value = event.value ? resolveSqlText(event.value, next) : undefined;
        if (executionScope(event.node) !== useScope && !event.declaration) return undefined;
        if (sqlWriteMayBeSkipped(event.node) || (conditionalEvent(event.node) && !eventDominates(event.node, expr))) {
          if (value !== result) result = undefined;
        } else result = value;
      }
      // A later write in this loop may already have executed in a previous iteration.
      if (events.some((event) => executionScope(event.node) === useScope &&
          event.node.getStart(sf) > expr.getStart(sf) && sharesSqlRepeatedLoop(event.node, expr))) return undefined;
      return result;
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = resolveSqlText(expr.left, seen);
      const right = resolveSqlText(expr.right, seen);
      return left !== undefined && right !== undefined ? left + right : undefined;
    }
    if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
      return resolveSqlText(expr.expression, seen);
    }
    return undefined;
  };

  /** Resolve finite SQL text variants (not arbitrary runtime interpolation). */
  const resolveSqlVariants = (expr: ts.Expression): string[] | undefined => {
    const exact = resolveSqlText(expr);
    if (exact !== undefined) return [exact];
    if (!ts.isTemplateExpression(expr)) return undefined;
    let variants = [expr.head.text];
    for (const span of expr.templateSpans) {
      let values = resolveSqlText(span.expression);
      if (values === undefined) values = staticString(span.expression);
      if (values === undefined) {
        const type = checker.getTypeAtLocation(span.expression);
        const members = type.isUnion() ? type.types : [type];
        const literals = members.map((member) =>
          member.flags & ts.TypeFlags.StringLiteral
            ? (member as ts.StringLiteralType).value
            : undefined,
        );
        if (literals.length > 0 && literals.every((value) => value !== undefined)) {
          const distinct = [...new Set(literals as string[])];
          if (distinct.length <= 8) values = distinct.join("\\u0000");
        }
      }
      if (values === undefined) return undefined;
      const choices = values.includes("\\u0000") ? values.split("\\u0000") : [values];
      const next: string[] = [];
      for (const prefix of variants) {
        for (const value of choices) {
          next.push(prefix + value + span.literal.text);
          if (next.length > 32) return undefined;
        }
      }
      variants = next;
    }
    return variants;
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

  /** `DO` blocks and `CALL` may run privileged code. */
  const POTENTIALLY_PRIVILEGED_HEAD = /^(DO|CALL)\b/i;

  /**
   * Resolve the operation class first, then independently decide whether the
   * class needs identity evidence. A recognized head is never a safety
   * exemption: SELECTs beyond the literal constant subset, DML, role/session
   * changes, and callable functions all flow through identity verification.
   */
  const resolveSqlOperation = (segment: string): SqlOperation | undefined => {
    const effective = stripLeadingSqlComments(segment).replace(/\s+/g, " ").trim();
    if (!effective) return undefined;
    if (/^(?:BEGIN|ROLLBACK)$/i.test(effective) ||
        /^SET\s+TRANSACTION\s+READ\s+ONLY$/i.test(effective)) {
      return { kind: "transaction-control", requiresIdentity: false, mutating: false };
    }
    if (/^(?:COMMIT|END|ABORT)\b/i.test(effective)) {
      return { kind: "transaction-control", requiresIdentity: true, mutating: true };
    }
    if (/^RESET\s+ROLE\s*$/i.test(effective) ||
        /^SET\s+(?:LOCAL\s+)?ROLE\s+[^;]+$/i.test(effective)) {
      return { kind: "role-session-control", requiresIdentity: true, mutating: true };
    }
    if (/^SET\s+(?:LOCAL\s+)?ponte\.inventory_stage\s*=\s*'(?:pre|post|guarded|current)'\s*$/i.test(effective)) {
      return { kind: "bounded-custom-guc", requiresIdentity: true, mutating: true };
    }
    if (/^SET\b/i.test(effective) || /^RESET\b/i.test(effective)) return undefined;
    if (/^INSERT\b/i.test(effective)) {
      return { kind: "insert", requiresIdentity: true, mutating: true };
    }
    if (/^UPDATE\b/i.test(effective)) {
      return { kind: "update", requiresIdentity: true, mutating: true };
    }
    if (/^DELETE\b/i.test(effective)) {
      return { kind: "delete", requiresIdentity: true, mutating: true };
    }
    if (PRIVILEGED.test(effective) || POTENTIALLY_PRIVILEGED_HEAD.test(effective)) {
      return { kind: "effectful-named-function", requiresIdentity: true, mutating: true };
    }
    if (/^SELECT\b/i.test(effective) || /^WITH\b/i.test(effective)) {
      // A SELECT is not accepted merely because of its head. Reject locking,
      // SELECT INTO, data-modifying CTEs, and unreviewed function calls. The
      // small built-in allowlist contains catalog/introspection functions
      // used by these suites; arbitrary named calls are potentially effectful.
      if (/\b(?:FOR\s+(?:NO\s+KEY\s+)?UPDATE|FOR\s+SHARE|INTO)\b/i.test(effective) ||
          (/^WITH\b/i.test(effective) && /\b(?:INSERT|UPDATE|DELETE)\b/i.test(effective))) {
        return { kind: "supported-read", requiresIdentity: true, mutating: true };
      }
      const calls = [...effective.matchAll(/\b([a-z_][\w$]*)\s*\(/gi)]
        .map((match) => match[1].toLowerCase())
        .filter((name) => !["in", "values", "select", "exists", "over", "filter", "any"].includes(name));
      const pureCalls = new Set([
        "count", "sum", "min", "max", "avg", "coalesce", "nullif",
        "lower", "upper", "length", "substring", "round", "abs",
        "to_regclass", "to_regnamespace", "has_function_privilege",
        "has_database_privilege", "has_table_privilege", "has_schema_privilege",
        "current_database", "pg_backend_pid",
      ]);
      if (calls.some((name) => !pureCalls.has(name))) {
        return { kind: "effectful-named-function", requiresIdentity: true, mutating: true };
      }
      return { kind: "supported-read", requiresIdentity: false, mutating: false };
    }
    return undefined;
  };

  /**
   * Operation recognition is not authorization. Only complete, side-effect
   * free reads and existing DDL/CALL/DO statements have a settled scanner
   * verdict here; operations requiring identity/role-flow evidence stay
   * unclassified until that evidence can be bound to the exact connection.
   */
  const classifySql = (text: string): boolean | null => {
    const segments = text.includes(";") ? text.split(";") : [text];
    let verdict = false;
    for (const segment of segments) {
      if (!stripLeadingSqlComments(segment).trim()) continue;
      const operation = resolveSqlOperation(segment);
      if (!operation) return null;
      const effective = stripLeadingSqlComments(segment).replace(/\s+/g, " ").trim();
      if (PRIVILEGED.test(effective) || POTENTIALLY_PRIVILEGED_HEAD.test(effective)) {
        verdict = true;
        continue;
      }
      // Recognition is not authorization: identity-requiring operations are
      // sent to the existing same-connection mutation verifier. A recognized
      // statement with missing proof becomes a mutation finding, not an
      // unclassified-query finding.
      if (operation.requiresIdentity) {
        verdict = true;
        continue;
      }
      if (operation.kind === "supported-read" ||
          operation.kind === "transaction-control") continue;
      return null;
    }
    return verdict;
  };

  /** Dynamic authority-changing heads remain potentially privileged. */
  const classifyTemplateHead = (head: string): boolean | null => {
    const effective = stripLeadingSqlComments(head).replace(/\s+/g, " ").trim();
    return PRIVILEGED.test(effective) || POTENTIALLY_PRIVILEGED_HEAD.test(effective)
      ? true
      : null;
  };

  const trackExpr = (
    expr: ts.Expression,
  ): Tracked | undefined => {
    if (ts.isIdentifier(expr)) {
      const symbol = ts.isShorthandPropertyAssignment(expr.parent) && expr.parent.name === expr
        ? checker.getShorthandAssignmentValueSymbol(expr.parent)
        : checker.getSymbolAtLocation(expr);
      if (symbol) {
        const binding = bindingOf(expr);
        // A resolved but ambiguous symbol cannot inherit a same-named
        // binding's origin classification.
        if (!binding) return undefined;
        const entry = originAt(binding, expr);
        if (entry) return entry.scalar ? undefined : entry;
        return undefined;
      }
      const entry = tracked.get(expr.text);
      return entry?.scalar ? undefined : entry;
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
      if (name === "deriveDisposableDatabaseUrl" && expr.arguments[0]) {
        const origin = trackExpr(expr.arguments[0]);
        if (origin) return { ...origin, derived: true };
      }
      const local = localFunction(expr.expression);
      if (local) {
        let summary = summarizeHelper(local);
        // Arguments can flow through parameters that cannot be resolved by
        // the one-file summary. Preserve their recognizable origins, but do
        // not claim that an arbitrary helper leaves them unchanged.
        for (const argument of expr.arguments) {
          if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) continue;
          const value = trackExpr(argument);
          if (value) summary = summary ? mergeOrigins(summary, value) : mergeUnknownOrigin(value);
        }
        return summary && { ...summary, from: `helper@${local.getStart(sf)}` };
      }
      if (ts.isIdentifier(expr.expression) && checker.getSymbolAtLocation(expr.expression)) {
        let summary: Tracked | undefined;
        for (const argument of expr.arguments) {
          if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) continue;
          const value = trackExpr(argument);
          if (value) summary = summary ? mergeOrigins(summary, value) : mergeUnknownOrigin(value);
        }
        return summary;
      }
      if (originReturning.has(name)) {
        const base = originReturning.get(name)!;
        return {
          ...base,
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
          return { ...recv, derived: true };
        }
      }
    }
    // A property access on a tracked value (fresh.url, fresh.pool).
    if (ts.isPropertyAccessExpression(expr)) {
      const recv = trackExpr(expr.expression as ts.Expression);
      if (recv) {
        return { ...recv, derived: true };
      }
    }
    // Anything else that embeds a tracked identifier: derived when it
    // rewrites the URL (replace / path template / concatenation).
    let referenced: Tracked | undefined;
    const findOrigin = (node: ts.Node): true | undefined => {
      if (ts.isFunctionLike(node) || ts.isClassExpression(node)) return undefined;
      if (ts.isIdentifier(node)) {
        const origin = trackExpr(node);
        if (origin) {
          referenced = origin;
          return true;
        }
      }
      return ts.forEachChild(node, findOrigin);
    };
    findOrigin(expr);
    if (referenced) {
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
      return {
        ...referenced,
        derived: referenced.derived || (!isParse && derived),
      };
    }
    return undefined;
  };

  // Summaries aggregate all syntactically possible returns while excluding
  // nested function bodies, whose returns belong to a different call.
  const activeHelperSummaries = new Set<ts.FunctionLikeDeclaration>();
  function summarizeHelper(fn: ts.FunctionLikeDeclaration): Tracked | undefined {
    if (!fn.body || activeHelperSummaries.has(fn)) return undefined;
    activeHelperSummaries.add(fn);
    let origin: Tracked | undefined;
    let unknown = false;
    let hasReturn = false;
    const consume = (expr: ts.Expression): void => {
      while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) expr = expr.expression;
      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr) || ts.isClassExpression(expr)) {
        unknown = true;
      } else if (ts.isConditionalExpression(expr)) {
        consume(expr.whenTrue);
        consume(expr.whenFalse);
      } else if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken,
                 ts.SyntaxKind.QuestionQuestionToken].includes(expr.operatorToken.kind)) {
        consume(expr.left);
        consume(expr.right);
      } else {
        const found = trackExpr(expr);
        if (found) origin = origin ? mergeOrigins(origin, found) : found;
        else unknown = true;
      }
    };
    const walk = (node: ts.Node): void => {
      if (node !== fn.body && ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node)) {
        hasReturn = true;
        if (node.expression) consume(node.expression);
        else unknown = true;
        return;
      }
      ts.forEachChild(node, walk);
    };
    if (ts.isBlock(fn.body)) walk(fn.body);
    else { hasReturn = true; consume(fn.body); }
    const terminates = (statement: ts.Statement): boolean => {
      if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
      if (ts.isBlock(statement)) return statement.statements.some(terminates);
      if (ts.isIfStatement(statement)) return Boolean(statement.elseStatement) &&
        terminates(statement.thenStatement) && terminates(statement.elseStatement!);
      return false;
    };
    if (ts.isBlock(fn.body) && !terminates(fn.body)) unknown = true;
    activeHelperSummaries.delete(fn);
    return origin && (unknown || !hasReturn) ? mergeUnknownOrigin(origin) : origin;
  }

  type IterableOrigins = { origin?: Tracked; unknown: boolean };
  const mergeIterableOrigins = (a: IterableOrigins, b: IterableOrigins): IterableOrigins => ({
    origin: a.origin && b.origin ? mergeOrigins(a.origin, b.origin) : a.origin ?? b.origin,
    unknown: a.unknown || b.unknown,
  });

  // An alias may be read or copied to another const alias, but a mutation or
  // escape means its literal initializer no longer describes every element.
  const iterableAliasStable = (symbol: ts.Symbol, visited = new Set<ts.Symbol>()): boolean => {
    if (visited.has(symbol)) return false;
    visited.add(symbol);
    let stable = true;
    const scan = (node: ts.Node): void => {
      if (!stable) return;
      if (ts.isIdentifier(node) && bindingOf(node) === symbol) {
        const parent = node.parent;
        if (ts.isVariableDeclaration(parent) && parent.name === node) return;
        if (ts.isVariableDeclaration(parent) && parent.initializer === node &&
            ts.isIdentifier(parent.name) && ts.isVariableDeclarationList(parent.parent) &&
            (parent.parent.flags & ts.NodeFlags.Const)) {
          const alias = bindingOf(parent.name);
          if (!alias || !iterableAliasStable(alias, new Set(visited))) stable = false;
          return;
        }
        if ((ts.isForOfStatement(parent) && parent.expression === node) ||
            (ts.isSpreadElement(parent) && parent.expression === node)) return;
        stable = false;
        return;
      }
      ts.forEachChild(node, scan);
    };
    scan(sf);
    return stable;
  };

  type Projection = readonly (string | number | null)[];
  /** Conservative alternatives from array literals and stable local aliases. */
  const iterableOrigin = (
    expr: ts.Expression,
    projection: Projection = [],
    elementOnly = false,
  ): IterableOrigins => {
    const unknown = (): IterableOrigins => ({ unknown: true });
    const combine = (items: IterableOrigins[]): IterableOrigins =>
      items.reduce(mergeIterableOrigins, { unknown: false });
    const unwrap = (value: ts.Expression): ts.Expression => {
      let current = value;
      while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
             ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current) ||
             ts.isSatisfiesExpression(current)) current = current.expression;
      return current;
    };
    const isLogicalAlternative = (node: ts.Node): node is ts.BinaryExpression =>
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken,
       ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind);
    const values = (value: ts.Expression, seen: Set<ts.Symbol>): IterableOrigins => {
      const node = unwrap(value);
      if (ts.isFunctionLike(node) || ts.isClassExpression(node)) return unknown();
      if (ts.isConditionalExpression(node)) {
        return combine([values(node.whenTrue, seen), values(node.whenFalse, seen)]);
      }
      if (isLogicalAlternative(node)) {
        return combine([values(node.left, seen), values(node.right, seen)]);
      }
      if (ts.isArrayLiteralExpression(node)) {
        return combine(node.elements.map((element) =>
          ts.isOmittedExpression(element) ? unknown() :
          ts.isSpreadElement(element) ? iterable(element.expression, seen) : values(element, seen),
        ));
      }
      if (ts.isObjectLiteralExpression(node)) {
        return combine(node.properties.map((prop) => {
          if (ts.isPropertyAssignment(prop)) return values(prop.initializer, seen);
          if (ts.isShorthandPropertyAssignment(prop)) return values(prop.name, seen);
          if (ts.isGetAccessorDeclaration(prop)) return getterOrigins(prop, [], seen);
          if (ts.isSpreadAssignment(prop)) return values(prop.expression, seen);
          return unknown();
        }));
      }
      if (ts.isPropertyAccessExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.getText() === "process.env" && ENV_ORIGIN_ALIASES[node.name.text]) {
        return { origin: { kind: ENV_ORIGIN_ALIASES[node.name.text], derived: false }, unknown: false };
      }
      let containsNestedFunction = false;
      const findNestedFunction = (part: ts.Node): void => {
        if (part !== node && (ts.isFunctionLike(part) || ts.isClassExpression(part))) {
          containsNestedFunction = true;
          return;
        }
        ts.forEachChild(part, findNestedFunction);
      };
      findNestedFunction(node);
      let origin = containsNestedFunction ? undefined : trackExpr(node);
      let unknownAlternative = false;
      // Compound element expressions can mention more than one tracked
      // origin; trackExpr's first match alone is not an exhaustive union.
      const collect = (part: ts.Node): void => {
        if (ts.isFunctionLike(part) || ts.isClassExpression(part)) return;
        if (isLogicalAlternative(part) || ts.isConditionalExpression(part)) {
          const alternatives = isLogicalAlternative(part)
            ? [part.left, part.right] : [part.whenTrue, part.whenFalse];
          const summary = combine(alternatives.map((alternative) => values(alternative, seen)));
          if (summary.origin) origin = origin ? mergeOrigins(origin, summary.origin) : summary.origin;
          unknownAlternative ||= summary.unknown;
          return;
        }
        if (ts.isIdentifier(part)) {
          if (ts.isPropertyAccessExpression(part.parent) && part.parent.name === part) return;
          const found = trackExpr(part);
          if (found) origin = origin ? mergeOrigins(origin, found) : found;
          return;
        }
        ts.forEachChild(part, collect);
      };
      if (!ts.isIdentifier(node)) collect(node);
      const opaqueCall = ts.isCallExpression(node) &&
        !(ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "replace") &&
        calleeName(node.expression) !== "deriveDisposableDatabaseUrl";
      return origin ? { origin, unknown: opaqueCall || unknownAlternative } : unknown();
    };
    // Only getter returns are values of accessor properties. Nested
    // functions have their own return statements and are not executed here.
    const activeGetters = new Set<ts.GetAccessorDeclaration>();
    function getterOrigins(getter: ts.GetAccessorDeclaration, path: Projection, seen: Set<ts.Symbol>): IterableOrigins {
      if (!getter.body || activeGetters.has(getter)) return unknown();
      activeGetters.add(getter);
      const returns: IterableOrigins[] = [];
      const scan = (part: ts.Node): void => {
        if (part !== getter.body && (ts.isFunctionLike(part) || ts.isClassExpression(part))) return;
        if (ts.isReturnStatement(part)) {
          let result: IterableOrigins = unknown();
          if (part.expression) {
            let expr: ts.Expression = unwrap(part.expression);
            const keys: (string | number | null)[] = [];
            while (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
              if (ts.isPropertyAccessExpression(expr)) keys.unshift(expr.name.text);
              else if (ts.isStringLiteral(expr.argumentExpression) || ts.isNumericLiteral(expr.argumentExpression)) {
                keys.unshift(expr.argumentExpression.text);
              } else keys.unshift(null);
              expr = unwrap(expr.expression);
            }
            if (expr.kind === ts.SyntaxKind.ThisKeyword && keys.length && ts.isObjectLiteralExpression(getter.parent)) {
              result = projectValue(getter.parent, [...keys, ...path], seen);
            } else {
              result = projectValue(part.expression, path, seen);
            }
          }
          returns.push(result);
          return;
        }
        ts.forEachChild(part, scan);
      };
      scan(getter.body);
      const terminates = (statement: ts.Statement): boolean => {
        if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
        if (ts.isBlock(statement)) return statement.statements.some(terminates);
        if (ts.isIfStatement(statement)) {
          return Boolean(statement.elseStatement) && terminates(statement.thenStatement) &&
            terminates(statement.elseStatement!);
        }
        return false;
      };
      const result = combine(returns);
      activeGetters.delete(getter);
      return { ...result, unknown: result.unknown || !terminates(getter.body) };
    }

    // Select a destructured field before merging alternatives, so unrelated
    // fields do not donate their origins to this binding.
    const projectValue = (value: ts.Expression, path: Projection, seen: Set<ts.Symbol>): IterableOrigins => {
      const node = unwrap(value);
      if (!path.length) return values(node, seen);
      if (ts.isConditionalExpression(node)) {
        return combine([projectValue(node.whenTrue, path, seen), projectValue(node.whenFalse, path, seen)]);
      }
      if (isLogicalAlternative(node)) {
        return combine([projectValue(node.left, path, seen), projectValue(node.right, path, seen)]);
      }
      const [key, ...rest] = path;
      if (key === null && ts.isObjectLiteralExpression(node)) {
        // A dynamic key can select any property (or none). Keep every
        // possible origin while retaining uncertainty about the selection.
        const candidates = node.properties.map((prop): IterableOrigins => {
          if (ts.isPropertyAssignment(prop)) return projectValue(prop.initializer, rest, seen);
          if (ts.isShorthandPropertyAssignment(prop)) return projectValue(prop.name, rest, seen);
          if (ts.isGetAccessorDeclaration(prop)) return getterOrigins(prop, rest, seen);
          if (ts.isSpreadAssignment(prop)) return projectValue(prop.expression, path, seen);
          return unknown();
        });
        return { ...combine(candidates), unknown: true };
      }
      if (key === null && ts.isArrayLiteralExpression(node)) {
        const candidates = node.elements.map((element): IterableOrigins =>
          ts.isOmittedExpression(element) ? unknown() :
          ts.isSpreadElement(element) ? projectValue(element.expression, path, seen) :
          projectValue(element, rest, seen),
        );
        return { ...combine(candidates), unknown: true };
      }
      if (key !== null && ts.isObjectLiteralExpression(node) && typeof key === "string") {
        const matches: IterableOrigins[] = [];
        for (const prop of node.properties) {
          if (ts.isSpreadAssignment(prop)) {
            const spread = projectValue(prop.expression, path, seen);
            matches.push({ ...spread, unknown: true });
          } else {
            const name = prop.name;
            const staticName = name && ts.isComputedPropertyName(name)
              ? (ts.isStringLiteral(name.expression) || ts.isNumericLiteral(name.expression) ? name.expression.text : undefined)
              : name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined);
            if (staticName !== undefined && staticName !== key) continue;
            let candidate: IterableOrigins;
            if (ts.isPropertyAssignment(prop)) candidate = projectValue(prop.initializer, rest, seen);
            else if (ts.isShorthandPropertyAssignment(prop)) candidate = projectValue(prop.name, rest, seen);
            else if (ts.isGetAccessorDeclaration(prop)) candidate = getterOrigins(prop, rest, seen);
            else candidate = unknown(); // Methods and setters are not getter values.
            matches.push(staticName === undefined ? { ...candidate, unknown: true } : candidate);
          }
        }
        return matches.length ? combine(matches) : unknown();
      }
      if (key !== null && ts.isArrayLiteralExpression(node) && typeof key === "number") {
        if (node.elements.some(ts.isSpreadElement)) return { ...values(node, seen), unknown: true };
        const element = node.elements[key];
        return element && !ts.isOmittedExpression(element) ? projectValue(element, rest, seen) : unknown();
      }
      if (ts.isIdentifier(node)) {
        const binding = bindingOf(node);
        const declaration = binding?.declarations?.length === 1 ? binding.declarations[0] : undefined;
        if (binding && !seen.has(binding) && declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
          const next = new Set(seen);
          next.add(binding);
          const result = projectValue(declaration.initializer, path, next);
          const stable = ts.isVariableDeclarationList(declaration.parent) &&
            Boolean(declaration.parent.flags & ts.NodeFlags.Const) && iterableAliasStable(binding);
          return { ...result, unknown: result.unknown || !stable };
        }
      }
      if (key === null) return { ...values(node, seen), unknown: true };
      const possibleOrigin = trackExpr(node);
      return possibleOrigin ? { origin: possibleOrigin, unknown: true } : unknown();
    };
    const iterable = (value: ts.Expression, seen: Set<ts.Symbol>): IterableOrigins => {
      const node = unwrap(value);
      if (ts.isArrayLiteralExpression(node)) {
        return combine(node.elements.map((element) =>
          ts.isOmittedExpression(element) ? unknown() :
          ts.isSpreadElement(element) ? iterable(element.expression, seen) :
          projectValue(element, projection, seen),
        ));
      }
      if (ts.isConditionalExpression(node)) {
        return combine([iterable(node.whenTrue, seen), iterable(node.whenFalse, seen)]);
      }
      if (isLogicalAlternative(node)) {
        return combine([iterable(node.left, seen), iterable(node.right, seen)]);
      }
      if (ts.isIdentifier(node)) {
        const binding = bindingOf(node);
        if (!binding || seen.has(binding) || binding.declarations?.length !== 1) return unknown();
        const declaration = binding.declarations[0];
        const next = new Set(seen);
        next.add(binding);
        const isConst = ts.isVariableDeclaration(declaration) &&
          ts.isVariableDeclarationList(declaration.parent) &&
          Boolean(declaration.parent.flags & ts.NodeFlags.Const);
        let result = ts.isVariableDeclaration(declaration) && declaration.initializer
          ? iterable(declaration.initializer, next)
          : unknown();
        const stable = isConst && iterableAliasStable(binding);
        if (!stable) {
          // Mutable or escaped collections are uncertain, but known values
          // written into them still contribute possible origin classifications.
          const scannedAliases = new Set<ts.Symbol>();
          const scanAliasWrites = (current: ts.Symbol): void => {
            if (scannedAliases.has(current)) return;
            scannedAliases.add(current);
            const matches = (candidate: ts.Node): boolean =>
              ts.isIdentifier(candidate) && bindingOf(candidate) === current;
            const scanWrites = (part: ts.Node): void => {
              if (ts.isVariableDeclaration(part) && part.initializer &&
                  matches(part.initializer) && ts.isIdentifier(part.name)) {
                const alias = bindingOf(part.name);
                if (alias) scanAliasWrites(alias);
              } else if (ts.isBinaryExpression(part) &&
                         part.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
                if (matches(part.left)) {
                  result = mergeIterableOrigins(result, iterable(part.right, next));
                } else if ((ts.isElementAccessExpression(part.left) || ts.isPropertyAccessExpression(part.left)) &&
                           matches(part.left.expression)) {
                  result = mergeIterableOrigins(result, projectValue(part.right, projection, next));
                }
              } else if (ts.isCallExpression(part)) {
                const mutator = ts.isPropertyAccessExpression(part.expression) &&
                  matches(part.expression.expression) &&
                  ["push", "unshift", "splice", "fill"].includes(part.expression.name.text);
                // When a collection escapes, other arguments might be inserted
                // into it by the callee. The actual effect remains unknown.
                const passedToCall = part.arguments.some(matches);
                if (mutator || passedToCall) {
                  for (const argument of part.arguments) {
                    if (matches(argument)) continue;
                    result = mergeIterableOrigins(result, ts.isSpreadElement(argument)
                      ? iterable(argument.expression, next) : projectValue(argument, projection, next));
                  }
                }
              }
              ts.forEachChild(part, scanWrites);
            };
            scanWrites(sf);
          };
          scanAliasWrites(binding);
        }
        return { ...result, unknown: result.unknown || !stable };
      }
      const possibleOrigin = trackExpr(node);
      return possibleOrigin ? { origin: possibleOrigin, unknown: true } : unknown();
    };
    return elementOnly ? projectValue(expr, projection, new Set()) : iterable(expr, new Set());
  };

  // Two sweeps so later declarations see earlier functions.
  for (let sweep = 0; sweep < 2; sweep += 1) {
    const visit = (node: ts.Node): void => {
      if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
        // Each iteration writes its target before entering the body. The
        // loop may execute zero times, so this is a conditional unknown
        // write rather than a source of proven derive provenance.
        // For-in yields property keys, never the object's property values.
        type Source = { expr: ts.Expression; path: Projection; elementOnly: boolean };
        const initialSources: Source[] = ts.isForOfStatement(node)
          ? [{ expr: node.expression, path: [], elementOnly: false }]
          : [];
        const project = (sources: Source[], key: string | number | null): Source[] =>
          sources.map((source) => ({ ...source, path: [...source.path, key] }));
        const withDefault = (sources: Source[], expr: ts.Expression | undefined): Source[] =>
          expr ? [...sources, { expr, path: [], elementOnly: true }] : sources;
        const propertyKey = (name: ts.PropertyName | undefined): string | null => {
          if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) return name.text;
          if (name && ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression)) return name.expression.text;
          return null;
        };
        const recordIterationTarget = (target: ts.Node, sources: Source[]): void => {
          if (ts.isIdentifier(target)) {
            const binding = bindingOf(target);
            if (binding) {
              let summary: IterableOrigins = { unknown: !ts.isForOfStatement(node) };
              for (const source of sources) {
                summary = mergeIterableOrigins(summary, iterableOrigin(source.expr, source.path, source.elementOnly));
              }
              const origin = summary.origin && summary.unknown
                ? mergeUnknownOrigin(summary.origin) : summary.origin;
              if (origin) recordOrigin(binding, origin, target);
              else clearOrigin(binding, target);
              deriveBindings.set(target, { binding, node: target });
            }
          } else if (ts.isVariableDeclarationList(target)) {
            target.declarations.forEach((decl) => recordIterationTarget(decl.name, sources));
          } else if (ts.isObjectBindingPattern(target)) {
            target.elements.forEach((element) => {
              const key = element.dotDotDotToken ? null : propertyKey(element.propertyName ??
                (ts.isIdentifier(element.name) ? element.name : undefined));
              recordIterationTarget(element.name, withDefault(project(sources, key), element.initializer));
            });
          } else if (ts.isArrayBindingPattern(target)) {
            target.elements.forEach((element, index) => {
              if (ts.isBindingElement(element)) {
                const key = element.dotDotDotToken ? null : index;
                recordIterationTarget(element.name, withDefault(project(sources, key), element.initializer));
              }
            });
          } else if (ts.isObjectLiteralExpression(target)) {
            target.properties.forEach((prop) => {
              if (ts.isShorthandPropertyAssignment(prop)) {
                recordIterationTarget(prop.name, withDefault(project(sources, prop.name.text), prop.objectAssignmentInitializer));
              } else if (ts.isPropertyAssignment(prop)) {
                recordIterationTarget(prop.initializer, project(sources, propertyKey(prop.name)));
              } else if (ts.isSpreadAssignment(prop)) {
                recordIterationTarget(prop.expression, project(sources, null));
              }
            });
          } else if (ts.isArrayLiteralExpression(target)) {
            target.elements.forEach((element, index) => {
              if (!ts.isOmittedExpression(element)) {
                recordIterationTarget(element, project(sources, ts.isSpreadElement(element) ? null : index));
              }
            });
          } else if (ts.isSpreadElement(target) || ts.isParenthesizedExpression(target)) {
            recordIterationTarget(target.expression, sources);
          } else if (ts.isBinaryExpression(target) &&
                     target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            recordIterationTarget(target.left, withDefault(sources, target.right));
          }
        };
        recordIterationTarget(node.initializer, initialSources);
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = node.initializer;
        const initText = init.getText();
        let envOrigin: Tracked | undefined;
        // Environment-variable aliases (Issue 4D): any name bound from a
        // known bootstrap/test-admin env var becomes an origin.
        if (ts.isIdentifier(node.name)) {
          for (const [envName, kind] of Object.entries(ENV_ORIGIN_ALIASES)) {
            if (initText.includes(`process.env.${envName}`)) {
              envOrigin = { kind, derived: false };
              tracked.set(node.name.text, envOrigin);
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
        // Intermediate configuration objects (Issue 4A).
        if (ts.isIdentifier(node.name) && ts.isObjectLiteralExpression(init)) {
          configLiterals.set(node.name.text, init);
        }
        // Derived-policy result flow (Issue 1, Round-12): a declaration
        // binds the name to the derive result (directly, through await,
        // or through an alias) — or INVALIDATES any earlier provenance.
        if (ts.isIdentifier(node.name)) {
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
            call = deriveResultAt(init, node);
          }
          const binding = bindingOf(node.name);
          if (binding) deriveBindings.set(node, { binding, node, call });
        } else if (ts.isObjectBindingPattern(node.name)) {
          // A destructured declaration is a fresh binding, never a proven
          // derive result — it invalidates same-named provenance.
          for (const element of node.name.elements) {
            if (element.name && ts.isIdentifier(element.name)) {
              const binding = bindingOf(element.name);
              if (binding) deriveBindings.set(element, { binding, node: element });
            }
          }
        }
        const value = trackExpr(init) ?? envOrigin;
        if (value && ts.isIdentifier(node.name)) {
          tracked.set(node.name.text, value);
          const binding = bindingOf(node.name);
          if (binding) recordOrigin(binding, value, node);
        } else if (value && ts.isObjectBindingPattern(node.name)) {
          // const { name, pool, url } = await freshDatabase(…) — every
          // bound identifier carries the helper's origin-derived values.
          for (const element of node.name.elements) {
            if (element.name && ts.isIdentifier(element.name)) {
              const elName = element.name.text;
              const elementValue: Tracked = {
                ...value,
                derived: true,
                scalar: /^(name|db|dbname|database|report)$/i.test(elName),
              };
              tracked.set(elName, elementValue);
              const binding = bindingOf(element.name);
              if (binding) recordOrigin(binding, elementValue, element);
            }
          }
        } else if (ts.isIdentifier(node.name)) {
          const binding = bindingOf(node.name);
          if (binding) clearOrigin(binding, node);
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        const value = trackExpr(node.right);
        const binding = bindingOf(node.left);
        if (value) {
          tracked.set(node.left.text, value);
          if (binding) recordOrigin(binding, value, node);
        } else if (binding) {
          clearOrigin(binding, node);
        }
        // Round-12: a reassignment to anything not proven to originate
        // from the same derived-policy call INVALIDATES the name.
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
          assignCall = deriveResultAt(node.right, node);
        }
        if (binding) deriveBindings.set(node, { binding, node, call: assignCall });
        const lit = literalValue(node.right);
        if (lit !== undefined) constLiterals.set(node.left.text, lit);
      } else if (ts.isBinaryExpression(node) &&
                 node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                 (ts.isObjectLiteralExpression(node.left) || ts.isArrayLiteralExpression(node.left))) {
        // Assignment patterns are writes to their existing bindings, not
        // ordinary object/array expressions or derived-policy proofs.
        const writeTarget = (target: ts.Node, path: Projection): void => {
          if (ts.isIdentifier(target)) {
            const binding = bindingOf(target);
            if (!binding) return;
            const summary = iterableOrigin(node.right, path, true);
            if (summary.origin) recordOrigin(binding,
              summary.unknown ? mergeUnknownOrigin(summary.origin) : summary.origin, target);
            else clearOrigin(binding, target);
            deriveBindings.set(target, { binding, node: target });
          } else if (ts.isObjectLiteralExpression(target)) {
            for (const prop of target.properties) {
              if (ts.isShorthandPropertyAssignment(prop)) writeTarget(prop.name, [...path, prop.name.text]);
              else if (ts.isPropertyAssignment(prop)) {
                const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name)
                  ? prop.name.text : null;
                writeTarget(prop.initializer, [...path, key]);
              } else if (ts.isSpreadAssignment(prop)) writeTarget(prop.expression, [...path, null]);
            }
          } else if (ts.isArrayLiteralExpression(target)) {
            target.elements.forEach((element, index) => {
              if (!ts.isOmittedExpression(element)) writeTarget(element, [...path, index]);
            });
          } else if (ts.isSpreadElement(target) || ts.isParenthesizedExpression(target)) {
            writeTarget(target.expression, path);
          } else if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            writeTarget(target.left, path);
          }
        };
        writeTarget(node.left, []);
      } else if (
        (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstCompoundAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastCompoundAssignment) ||
        ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          (node.operator === ts.SyntaxKind.PlusPlusToken ||
           node.operator === ts.SyntaxKind.MinusMinusToken) && ts.isIdentifier(node.operand))
      ) {
        // Compound writes and increments also replace the value, but their
        // result is not a proven, unmodified derive result.
        const target = ts.isBinaryExpression(node) ? node.left as ts.Identifier : node.operand as ts.Identifier;
        const binding = bindingOf(target);
        if (binding) {
          const previous = originAt(binding, target);
          if (previous) recordOrigin(binding, { ...previous, derived: true }, node);
          else clearOrigin(binding, node);
          deriveBindings.set(node, { binding, node });
        }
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
                  originReturning.set(fnName, { ...t });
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
  const verifiedWrapperCalls = new Set<ts.CallExpression>();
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
          staticString(v) ??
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
        isIdentityVerifierCall(p.parent.expression)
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
    const variants = resolveSqlVariants(arg);
    if (variants) {
      const classifications = variants.map(classifySql);
      if (classifications.some((classification) => classification === null)) {
        return { privileged: null, head: variants[0] ?? "" };
      }
      return {
        privileged: classifications.some(Boolean),
        head: variants[0] ?? "",
      };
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
        if (isIdentityVerifierCall(callLike.expression)) {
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
      const verifiedPool = ts.isCallExpression(callLike)
        ? verifiedWrapperForPool(callLike)
        : undefined;
      if (verifiedPool && ts.isCallExpression(args[0])) {
        verifiedWrapperCalls.add(args[0]);
      }
      const isVerifiedWrapperConfig = ts.isCallExpression(callLike) &&
        verifiedWrapperCalls.has(callLike);
      const initialConfig = verifiedPool?.config ?? args[0];
      const objectConfig = initialConfig ? resolveConfigLiteral(initialConfig) : undefined;
      const isObjectFactory =
        ts.isCallExpression(callLike) &&
        objectConfig !== undefined &&
        effectiveProps(objectConfig).some(
          (p) =>
            p.key === "connectionString" || p.key === "host",
        );
      const looksLikeConstruction =
        (isNew || isKnownCall || isObjectFactory) && !GATED_CALLEES.has(name) &&
        !isVerifiedWrapperConfig;

      if (looksLikeConstruction) {
        const config = initialConfig;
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
            origin = { ...base };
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
            node: callLike,
            line: sf.getLineAndCharacterOfPosition(callLike.getStart(sf)).line + 1,
            snippet: normalize(callLike.getText()),
            tracked: origin,
            roleExempt,
            derived: verifiedPool ? false : derived,
            hooked: Boolean(verifiedPool),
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
          if (isIdentityVerifierCall(n.expression) && isAwaitedCall(n)) {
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
          if (isIdentityVerifierCall(n.expression)) {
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
  const cleanDeriveUse = (root: ts.Node, id: ts.Identifier): boolean => {
    let found = false;
    let clean = true;
    const visit = (n: ts.Node): void => {
      if (!clean) return;
      if (n === id) {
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
      let covered = false;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && deriveResultAt(node, c.node) &&
            cleanDeriveUse(c.configNode!, node)) covered = true;
        ts.forEachChild(node, visit);
      };
      visit(c.configNode);
      if (covered) return true;
    }
    return false;
  };

  for (const c of constructions) {
    // Only the binding-aware wrapper proof above can set `hooked`; it proves
    // the imported config wrapper, physical-client callback, identity verifier,
    // target flow, expected role/address, and direct safePool construction.
    if (c.hooked) continue;
    const exc = exceptionMatched(c.snippet);
    if (c.roleExempt && !c.tracked.mixedOrigin) {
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
      : gatesInScope.some((g) =>
          c.tracked.kind === "test-admin"
            ? g.name === "assertDisposableTestAdminTarget" || g.name === "guardedTestAdminClient"
            : GATE_CALLS.has(g.name) && g.name !== "assertDisposableTestAdminTarget" &&
              g.name !== "guardedTestAdminClient",
        );
    // An exception or a gate for just one branch cannot classify a value
    // whose possible origins or role exemptions differ.
    if (!c.tracked.mixedOrigin && (hasGate || exc)) continue;
    findings.push({
      kind: c.derived
        ? "derived-construction-without-derived-policy"
        : "construction-without-target-gate",
      line: c.line,
      detail: c.tracked.mixedOrigin
        ? "connection has mixed origin classifications that cannot be safely gated" +
          (c.tracked.possibleKinds?.length
            ? ` (recognized origins: ${[...c.tracked.possibleKinds].sort().join(", ")})`
            : "")
        : c.derived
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
          hooked: Boolean(c?.hooked) || HOOKED_POOL_FACTORIES.has(callee),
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

  /**
   * Prove role/transaction commands against one verified client. This is a
   * tiny path-sensitive session model: commands in other functions, other
   * receivers, divergent branches, or before a same-client role-pinned
   * identity check cannot establish the flow.
   */
  const roleEventsCache = new WeakMap<ts.Node, Map<string, { call: ts.CallExpression; statements: string[] }[]>>();

  const roleTransactionFlow = (
    use: ts.CallExpression,
    receiver: string,
    currentSql: readonly string[],
  ): { ok: boolean; reason: string } => {
    const fn = enclosingFunction(use);
    const pos = use.getStart(sf);
    const configuredRole = provenRoleFor(receiver, pos);
    const origin = entryOriginKind(resolveEntry(receiver, pos), pos);
    const liveIdentitySites = verifySites.filter((site) =>
      site.pos < pos && verifyBinds(site.receivers, receiver) && verifyLiveAt(site, use),
    );
    const identity = liveIdentitySites.find((site) => {
      const assertedRole = site.expectedRole ?? (origin === "bootstrap" ? "ponte" : undefined);
      const independentlyKnownRole = configuredRole ??
        (origin === "bootstrap"
          ? (isRoleExemptReceiver(receiver, pos) ? site.expectedRole : "ponte")
          : origin === "test-admin" ? site.expectedRole : undefined);
      return assertedRole !== undefined && (
        (independentlyKnownRole !== undefined && assertedRole === independentlyKnownRole) ||
        (configuredRole === undefined && Object.values(roleConstants).includes(assertedRole))
      );
    });
    if (!identity) {
      const asserted = liveIdentitySites.map((site) => site.expectedRole ?? "ponte(default)").join(",") || "none";
      return { ok: false, reason: `no same-client verification pins the connection role (configured=${configuredRole ?? "unknown"}, origin=${origin ?? "unknown"}, roleExempt=${isRoleExemptReceiver(receiver, pos)}, asserted=${asserted})` };
    }

    let byReceiver = roleEventsCache.get(fn);
    if (!byReceiver) {
      byReceiver = new Map();
      roleEventsCache.set(fn, byReceiver);
    }
    let events = byReceiver.get(receiver);
    if (!events) {
      events = [];
      const visitEvents = (candidate: ts.Node): void => {
        if (ts.isCallExpression(candidate) &&
            enclosingFunction(candidate) === fn && queryReceiver(candidate) === receiver &&
            candidate.arguments.length > 0) {
          const statements = resolveSqlVariants(candidate.arguments[0]);
          if (statements) events!.push({ call: candidate, statements });
        }
        ts.forEachChild(candidate, visitEvents);
      };
      visitEvents(fn);
      events.sort((a, b) => a.call.getStart(sf) - b.call.getStart(sf));
      byReceiver.set(receiver, events);
    }

    let inTransaction = false;
    let roleWasChanged = false;
    for (const event of events) {
      const eventPath = statementPath(fn, event.call);
      const eventSite: VerifySite = {
        pos: event.call.getStart(sf), receivers: [receiver], fn, path: eventPath,
      };
      const priorDominatesUse = dominates(
        eventSite, fn, statementPath(fn, use), pos,
      );
      if (!priorDominatesUse) continue;
      for (const text of event.statements) {
        const sql = stripLeadingSqlComments(text).replace(/\s+/g, " ").trim();
        if (/^(?:BEGIN|START TRANSACTION)\b/i.test(sql)) inTransaction = true;
        else if (/^SET\s+TRANSACTION\s+READ\s+ONLY$/i.test(sql)) {
          if (!inTransaction) return { ok: false, reason: "SET TRANSACTION is outside a proven transaction" };
        } else if (/^SET\s+LOCAL\s+ROLE\s+([a-z_][a-z0-9_]*)$/i.test(sql)) {
          if (!inTransaction) return { ok: false, reason: "SET LOCAL ROLE is not enclosed by BEGIN" };
          roleWasChanged = true;
        } else if (/^SET\s+ROLE\s+([a-z_][a-z0-9_]*)$/i.test(sql)) {
          roleWasChanged = true;
        } else if (/^(?:COMMIT|END)\b/i.test(sql)) {
          if (!inTransaction) return { ok: false, reason: "COMMIT has no dominating BEGIN on this client" };
          inTransaction = false;
        } else if (/^(?:ROLLBACK|ABORT)\b/i.test(sql)) {
          if (!inTransaction) return { ok: false, reason: "ROLLBACK has no active transaction on this client" };
          inTransaction = false;
        } else if (/^RESET\s+ROLE\s*$/i.test(sql)) {
          if (!roleWasChanged) return { ok: false, reason: "RESET ROLE has no preceding verified role transition" };
          roleWasChanged = false;
        }
      }
    }

    for (const text of currentSql) {
      const sql = stripLeadingSqlComments(text).replace(/\s+/g, " ").trim();
      if (/^SET\s+LOCAL\s+ROLE\s+([a-z_][a-z0-9_]*)$/i.test(sql)) {
        const target = sql.match(/^SET\s+LOCAL\s+ROLE\s+([a-z_][a-z0-9_]*)$/i)![1];
        if (!inTransaction || !/^ponte_[a-z0-9_]+$/i.test(target)) {
          return { ok: false, reason: "SET LOCAL ROLE requires an active transaction and a finite Ponte role" };
        }
      } else if (/^SET\s+ROLE\s+([a-z_][a-z0-9_]*)$/i.test(sql)) {
        const target = sql.match(/^SET\s+ROLE\s+([a-z_][a-z0-9_]*)$/i)![1];
        if (!/^ponte_[a-z0-9_]+$/i.test(target)) {
          return { ok: false, reason: "SET ROLE target is not a finite approved role name" };
        }
      } else if (/^(?:COMMIT|END)\b/i.test(sql)) {
        if (!inTransaction) return { ok: false, reason: "COMMIT has no dominating BEGIN on this client" };
      } else if (/^RESET\s+ROLE\s*$/i.test(sql)) {
        if (!roleWasChanged) return { ok: false, reason: "RESET ROLE has no preceding verified role transition" };
      }
    }
    return { ok: true, reason: "same-client identity and role/transaction flow verified" };
  };

  const visitD = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const pos = node.getStart(sf);
      const line = sf.getLineAndCharacterOfPosition(pos).line + 1;

      // Direct query on a tracked receiver.
      const recv = queryReceiver(node);
      if (recv && node.arguments.length > 0) {
        const arg = node.arguments[0];
        let cls = classifyQueryArg(arg);
        const pool = resolveReceiverPool(recv, pos);
        const entry = resolveEntry(recv, pos);
        const originKind = entryOriginKind(entry, pos);
        const sqlVariants = resolveSqlVariants(arg);
        const roleFlowOperations = sqlVariants?.map(resolveSqlOperation);
        const needsRoleFlow = Boolean(roleFlowOperations?.length) &&
          roleFlowOperations!.every((operation) =>
            operation?.kind === "role-session-control" ||
            (operation?.kind === "transaction-control" && operation.requiresIdentity),
          );
        let roleFlowRejected = false;
        if (needsRoleFlow && pool && originKind === "bootstrap") {
          const flow = roleTransactionFlow(node, recv, sqlVariants!);
          if (flow.ok) cls = { privileged: false, head: cls.head };
          else {
            roleFlowRejected = true;
            findings.push({
              kind: "mutation-before-identity-verification",
              line,
              detail: `${cls.head.slice(0, 60)}… has unverified same-client role/transaction flow: ${flow.reason}`,
              snippet: normalize(node.getText()).slice(0, 200),
            });
          }
        }

        if (!roleFlowRejected && cls.privileged === null && pool && originKind === "bootstrap") {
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
        } else if (!roleFlowRejected && cls.privileged === true && pool) {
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
