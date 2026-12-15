import { contains } from './flow.mjs';
import { propertyName } from './ast.mjs';
import { binding, origin, unwrap } from './value-origin.mjs';

// Each completion (next, return, throw, etc.) carries alternatives for the
// guards still in force. Keep a small bound, then retain only common facts.
// Reachability starts before the fetch so earlier guards and exits still apply.
const pending = Symbol('pending body');
const maxPaths = 8;
const active = (paths) => paths?.[0].has(pending);

function union(left, right) {
  if (!left || left === right) return right;
  if (!right) return left;
  // Once a path has passed this acquisition point without acquiring the body,
  // it can't produce a diagnostic for this fetch at any subsequent statement.
  if (active(left) !== active(right)) return active(left) ? left : right;
  const paths = [...left, ...right];
  if (paths.length <= maxPaths) return paths;
  const shared = [...paths[0]].filter(([key, value]) => paths.every((p) => p.get(key) === value));
  return [new Map(shared)];
}

function append(joined, result) {
  for (const kind in result) {
    if (result[kind]) joined[kind] = union(joined[kind], result[kind]);
  }
  return joined;
}

function merge(...results) {
  const joined = {};
  for (const result of results) append(joined, result);
  return joined;
}

function record(paths, key, value) {
  if (!paths) return;
  const possible = [];
  for (const facts of paths) {
    if (!facts.has(key)) possible.push(new Map(facts).set(key, value));
    else if (facts.get(key) === value) possible.push(facts);
  }
  return possible.length ? possible : undefined;
}

const reverse = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

function compare(source, values, paths, left, operator, right, truth) {
  if (!paths) return;
  left = origin(source, left);
  right = origin(source, right);
  if (left.type === 'Literal') {
    [left, right] = [right, left];
    operator = reverse[operator] ?? operator;
  }
  if (right.type !== 'Literal') return paths;
  const kind = values.get(left);
  const value = right.value;
  if (['===', '!==', '==', '!='].includes(operator)) {
    const equal = truth === operator.startsWith('=');
    if (kind === 'settledStatus') return (value === 'fulfilled') === equal ? paths : undefined;
    if (kind === 'body' && value === null) return equal ? undefined : paths;
    if (typeof value === 'boolean') {
      if (kind === 'bodyUsed') return value === equal ? undefined : paths;
      if (kind === 'ok') return record(paths, 'ok', value === equal);
    }
    if (kind === 'status' && typeof value === 'number') {
      if ([101, 204, 205, 304].includes(value)) return equal ? undefined : paths;
      paths = record(paths, `status=${value}`, equal);
      if (equal) {
        paths = record(paths, 'status', value);
        paths = record(paths, 'ok', value >= 200 && value < 300);
      }
    }
  } else if (kind === 'status' && typeof value === 'number' && reverse[operator]) {
    // A status is an integer. Express both sides of each boundary as < n.
    const boundary = ['<=', '>'].includes(operator) ? Math.floor(value) + 1 : Math.ceil(value);
    return record(paths, `status<${boundary}`, truth === operator.startsWith('<'));
  }
  return paths;
}

export function canAbandon(
  source,
  start,
  { handoffs, returns, values, parameter, calls, loops, scope, prefixes },
) {
  let first = start.range[0];
  let last = start.range[1];
  // Most wrappers (await, variable declaration, expression statement) have
  // only one relevant child. Store that route; null denotes a join or leaf.
  const relevant = new Map();
  for (const event of [start, ...handoffs, ...returns, ...calls.keys()]) {
    if (!contains(scope, event)) return false;
    first = Math.min(first, event.range[0]);
    last = Math.max(last, event.range[1]);
    if (!parameter && contains(event, start)) {
      if (handoffs.has(event)) return false;
      if (returns.has(event)) {
        // An enclosing finally may override even a direct return of fetch().
        let node = event;
        while (node !== scope && node.type !== 'TryStatement') node = node.parent;
        if (node === scope) return false;
      }
    }
    if (relevant.has(event)) continue;
    relevant.set(event, null);
    for (let child = event; child !== scope; child = child.parent) {
      const parent = child.parent;
      if (relevant.has(parent)) {
        relevant.set(parent, null);
        break;
      }
      relevant.set(parent, child);
    }
  }

  function assume(paths, test, truth) {
    if (!paths) return;
    test = unwrap(test);
    if (test.type === 'UnaryExpression' && test.operator === '!') {
      return assume(paths, test.argument, !truth);
    }
    if (test.type === 'LogicalExpression' && test.operator !== '??') {
      const left = assume(paths, test.left, truth);
      if (truth === (test.operator === '&&')) return assume(left, test.right, truth);
      return union(left, assume(paths, test.right, truth));
    }
    if (test.type === 'Literal') return Boolean(test.value) === truth ? paths : undefined;
    if (test.type === 'BinaryExpression') {
      return compare(source, values, paths, test.left, test.operator, test.right, truth);
    }
    if (
      test.type === 'CallExpression' &&
      propertyName(test.callee) === 'includes' &&
      test.arguments.length === 1 &&
      values.get(unwrap(test.arguments[0])) === 'status'
    ) {
      const array = origin(source, test.callee.object);
      if (
        array?.type === 'ArrayExpression' &&
        array.elements.every((el) => el?.type === 'Literal')
      ) {
        let result = truth ? undefined : paths;
        for (const item of array.elements) {
          const match = compare(
            source,
            values,
            truth ? paths : result,
            test.arguments[0],
            '===',
            item,
            truth,
          );
          result = truth ? union(result, match) : match;
        }
        return result;
      }
    }
    const kind = values.get(test);
    // On a pending path the body exists and is not already used.
    if (['response', 'body', 'bodyUsed'].includes(kind)) {
      return truth === (kind !== 'bodyUsed') ? paths : undefined;
    }
    if (kind === 'ok') return record(paths, kind, truth);
    const key = binding(source, test);
    if (!key || key.references.some((ref) => !ref.init && ref.isWrite())) return paths;
    return record(paths, key, truth);
  }

  function sequence(nodes, paths, from = 0, through) {
    const result = { next: paths };
    for (let i = from; result.next && i < nodes.length; i++) {
      const next = visit(nodes[i], result.next);
      // Only fallthrough proceeds to the next statement. Keep accumulated
      // abrupt completions without copying the whole result at each step.
      result.next = undefined;
      append(result, next);
      if (through && nodes[i].range[1] >= through) break;
    }
    return result;
  }

  function visit(node, paths) {
    if (!node || !paths) return { next: paths };
    if (handoffs.has(node)) return {};
    if (node === start) paths = record(paths, pending, true);
    if (returns.has(node)) {
      // A return hands ownership to the caller only *after* finally completes.
      return { transfer: contains(node, start) ? record(paths, pending, true) : paths };
    }
    if (node === start) return { next: paths };
    if (calls.has(node)) {
      const result = visit(calls.get(node).body, paths);
      return { next: union(result.next, result.return), throw: result.throw };
    }
    switch (node.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return { next: paths };
      case 'Program':
      case 'BlockStatement':
        return sequence(node.body, paths);
      case 'IfStatement':
      case 'ConditionalExpression': {
        const { next } = visit(node.test, paths);
        return merge(
          visit(node.consequent, assume(next, node.test, true)),
          visit(node.alternate, assume(next, node.test, false)),
        );
      }
      case 'LogicalExpression': {
        const left = visit(node.left, paths);
        const and = node.operator === '&&';
        const skip = node.operator === '??' ? left.next : assume(left.next, node.left, !and);
        const run = node.operator === '??' ? left.next : assume(left.next, node.left, and);
        return merge({ ...left, next: skip }, visit(node.right, run));
      }
      case 'ReturnStatement':
      case 'ThrowStatement': {
        const result = visit(node.argument, paths);
        const next = result.next;
        delete result.next;
        return merge(result, node.type === 'ReturnStatement' ? { return: next } : { throw: next });
      }
      case 'TryStatement': {
        let result = visit(node.block, paths);
        if (node.handler) {
          // A catch may be entered due to an implicit exception in the try.
          // Analyze acquisitions there, without inventing failures of each call.
          const caught = visit(
            node.handler.body,
            result.throw ?? (contains(node.handler, start) ? paths : undefined),
          );
          delete result.throw;
          result = merge(result, caught);
        }
        if (!node.finalizer) return result;
        if (contains(node.finalizer, start)) return visit(node.finalizer, paths);
        let after = {};
        for (const [kind, incoming] of Object.entries(result)) {
          const cleanup = visit(node.finalizer, incoming);
          const resumed = cleanup.next;
          delete cleanup.next;
          after = merge(after, cleanup, { [kind]: resumed });
        }
        return after;
      }
      case 'SwitchStatement': {
        let unmatched = visit(node.discriminant, paths).next;
        const entries = new Map();
        for (const arm of node.cases) {
          if (arm.test) {
            entries.set(
              arm,
              compare(source, values, unmatched, node.discriminant, '===', arm.test, true),
            );
            unmatched = compare(
              source,
              values,
              unmatched,
              node.discriminant,
              '===',
              arm.test,
              false,
            );
          }
        }
        let result = {};
        for (const arm of node.cases) {
          const direct = arm.test ? entries.get(arm) : unmatched;
          if (!arm.test) unmatched = undefined;
          const entry = union(result.next, direct);
          delete result.next;
          result = merge(result, sequence(arm.consequent, entry));
        }
        result.next = union(union(result.next, result.break), unmatched);
        delete result.break;
        return result;
      }
      case 'BreakStatement':
        return { break: paths };
      case 'ContinueStatement':
        return { continue: paths };
      case 'ForOfStatement':
      case 'ForInStatement':
      case 'ForStatement':
      case 'WhileStatement':
      case 'DoWhileStatement': {
        const entry = visit(node.right ?? node.init, paths).next;
        const tested = node.test && node.type !== 'DoWhileStatement';
        const first = tested ? visit(node.test, entry).next : entry;
        const iterable = node.type === 'ForOfStatement' ? origin(source, node.right) : undefined;
        const elements = iterable?.type === 'ArrayExpression' ? iterable.elements : undefined;
        const nonempty =
          loops.get(node) === 'element' || elements?.some((el) => el?.type !== 'SpreadElement');
        const entered = tested
          ? assume(first, node.test, true)
          : elements?.length === 0
            ? undefined
            : first;
        const body = visit(node.body, entered);
        if (loops.get(node) === 'drain') {
          // With preventCancel, normal exhaustion drains the stream; leaving
          // via break, return or throw does not automatically cancel it.
          return {
            next: body.break,
            return: body.return,
            throw: body.throw,
            transfer: body.transfer,
          };
        }
        const skipped = tested
          ? assume(first, node.test, false)
          : node.right && !nonempty
            ? first
            : undefined;
        body.next = union(union(body.next, body.break), union(body.continue, skipped));
        delete body.break;
        delete body.continue;
        return body;
      }
      default: {
        const route = relevant.get(node);
        if (route === undefined) return { next: paths };
        if (route) return visit(route, paths);
        const children = source.visitorKeys[node.type].flatMap((key) => node[key]);
        return sequence(
          children.filter((child) => relevant.has(child)),
          paths,
        );
      }
    }
  }

  const root = scope.type === 'Program' ? scope : scope.body;
  let result;
  if (
    !parameter &&
    (root.type === 'BlockStatement' || root.type === 'Program') &&
    root.body.length > 2
  ) {
    // Before the first resource-specific event, flow depends only on the
    // enclosing function. Cache its fallthrough paths (including guards and
    // unreachable code), never the result of analyzing the previous fetch.
    // Hoisted callbacks can refer to this body before its declaration.
    for (const value of values.keys()) {
      first = Math.min(first, value.range[0]);
      last = Math.max(last, value.range[1]);
    }
    for (const loop of loops.keys()) last = Math.max(last, loop.range[1]);
    let prefix = prefixes.get(root);
    if (!prefix || prefix.end > first) {
      prefix = { end: -1, index: 0, paths: [new Map()] };
      prefixes.set(root, prefix);
    }
    while (prefix.paths && root.body[prefix.index]?.range[1] <= first) {
      const statement = root.body[prefix.index++];
      prefix.paths = visit(statement, prefix.paths).next;
      prefix.end = statement.range[1];
    }
    // Once this complete root statement (including any finally) finishes,
    // no later statement can discharge a remaining ownership obligation.
    result = sequence(root.body, prefix.paths, prefix.index, last);
  } else {
    result = visit(root, parameter ? record([new Map()], pending, true) : [new Map()]);
  }
  return Object.entries(result).some(([kind, paths]) => kind !== 'transfer' && active(paths));
}
