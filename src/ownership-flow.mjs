import { contains, owner } from './flow.mjs';
import { binding, unwrap } from './value-origin.mjs';

// Only paths on which this fetch is still unclaimed need to be tracked. Keep
// a single state per completion (next, return, throw, break, continue). At a
// join retain only facts shared by both paths, not a growing list of paths.
function merge(...results) {
  const joined = {};
  for (const result of results) {
    for (const [kind, facts] of Object.entries(result)) {
      if (!facts) {
        continue;
      }
      const prior = joined[kind];
      joined[kind] = prior
        ? new Map([...prior].filter(([key, value]) => facts.get(key) === value))
        : facts;
    }
  }
  return joined;
}

function assume(source, values, facts, test, truth) {
  if (!facts) {
    return;
  }
  test = unwrap(test);
  if (test.type === 'UnaryExpression' && test.operator === '!') {
    return assume(source, values, facts, test.argument, !truth);
  }
  if (test.type === 'LogicalExpression' && test.operator !== '??') {
    const left = assume(source, values, facts, test.left, truth);
    if (truth === (test.operator === '&&')) {
      return assume(source, values, left, test.right, truth);
    }
    return merge({ next: left }, { next: assume(source, values, facts, test.right, truth) }).next;
  }
  if (test.type === 'Literal') {
    return Boolean(test.value) === truth ? facts : undefined;
  }
  if (test.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(test.operator)) {
    const left = unwrap(test.left);
    const equal = truth === test.operator.startsWith('=');
    if (test.right.type === 'Literal') {
      const value = test.right.value;
      if (value === null && values.get(left) === 'body') {
        return equal ? undefined : facts;
      }
      if (values.get(left) === 'status' && [101, 204, 205, 304].includes(value)) {
        return equal ? undefined : facts;
      }
      if (typeof value === 'boolean' && values.get(left) === 'ok') {
        return assume(source, values, facts, left, value === equal);
      }
    }
  }
  const kind = values.get(test);
  // On a pending path the body exists and is not already used.
  if (['response', 'body', 'bodyUsed'].includes(kind)) {
    return truth === (kind !== 'bodyUsed') ? facts : undefined;
  }
  const key = kind === 'ok' ? kind : binding(source, test);
  if (!key || key.references?.some((ref) => !ref.init && ref.isWrite())) {
    return facts;
  }
  if (facts.has(key)) {
    return facts.get(key) === truth ? facts : undefined;
  }
  return new Map(facts).set(key, truth);
}

export function canAbandon(source, start, { handoffs, values, parameter }) {
  if (!handoffs.size) {
    return true;
  }
  const scope = owner(start);
  const relevant = new Set();
  for (const event of [start, ...handoffs]) {
    if (handoffs.has(event) && contains(event, start)) {
      return false;
    }
    for (let node = event; node !== scope && !relevant.has(node); node = node.parent) {
      relevant.add(node);
    }
  }

  function sequence(nodes, facts) {
    let result = { next: facts };
    for (const node of nodes) {
      const next = visit(node, result.next);
      delete result.next;
      result = merge(result, next);
    }
    return result;
  }

  function visit(node, facts) {
    if (!node) {
      return { next: facts };
    }
    if (handoffs.has(node) || (!facts && !contains(node, start))) {
      return {};
    }
    if (node === start) {
      return { next: new Map() };
    }
    switch (node.type) {
      case 'Program':
      case 'BlockStatement':
        return sequence(node.body, facts);
      case 'IfStatement':
      case 'ConditionalExpression': {
        const { next } = visit(node.test, facts);
        return merge(
          visit(node.consequent, assume(source, values, next, node.test, true)),
          visit(node.alternate, assume(source, values, next, node.test, false)),
        );
      }
      case 'LogicalExpression': {
        const { next } = visit(node.left, facts);
        if (node.operator === '??') {
          return merge({ next }, visit(node.right, next));
        }
        const and = node.operator === '&&';
        return merge(
          { next: assume(source, values, next, node.left, !and) },
          visit(node.right, assume(source, values, next, node.left, and)),
        );
      }
      case 'ReturnStatement':
      case 'ThrowStatement': {
        const { next } = visit(node.argument, facts);
        return node.type === 'ReturnStatement' ? { return: next } : { throw: next };
      }
      case 'TryStatement': {
        let result = visit(node.block, facts);
        if (node.handler) {
          const caught = visit(node.handler.body, result.throw);
          delete result.throw;
          result = merge(result, caught);
        }
        if (!node.finalizer) {
          return result;
        }
        if (contains(node.finalizer, start)) {
          return visit(node.finalizer);
        }
        // Cleanup runs even on a return or throw. If cleanup falls through,
        // resume the original completion, not the next ordinary statement.
        let after = {};
        for (const [kind, pending] of Object.entries(result)) {
          const cleanup = visit(node.finalizer, pending);
          const resumed = cleanup.next;
          delete cleanup.next;
          after = merge(after, cleanup, { [kind]: resumed });
        }
        return after;
      }
      case 'SwitchStatement': {
        const entry = visit(node.discriminant, facts).next;
        let result = {};
        for (const arm of node.cases) {
          // Each arm can be entered directly or by falling through the prior arm.
          const pending = merge(result, { next: entry }).next;
          delete result.next;
          result = merge(result, sequence(arm.consequent, pending));
        }
        const unmatched = node.cases.some((arm) => !arm.test) ? undefined : entry;
        const stopped = result.break;
        delete result.break;
        return merge(result, { next: stopped }, { next: unmatched });
      }
      case 'BreakStatement':
        return { break: facts };
      case 'ContinueStatement':
        return { continue: facts };
      case 'ForOfStatement':
      case 'ForInStatement':
      case 'ForStatement':
      case 'WhileStatement':
      case 'DoWhileStatement': {
        // Iterating a response stream transfers it before the first iteration.
        const entry = visit(node.right ?? node.init, facts).next;
        const body = visit(node.body, entry);
        const skipped = node.type === 'DoWhileStatement' ? undefined : entry;
        return merge(
          { next: body.next, return: body.return, throw: body.throw },
          { next: body.break },
          { next: body.continue },
          { next: skipped },
        );
      }
      default: {
        if (!relevant.has(node)) {
          return { next: facts };
        }
        // Descend only into expressions containing this fetch or a handoff.
        const children = source.visitorKeys[node.type].flatMap((key) => node[key]);
        return sequence(
          children.filter((child) => relevant.has(child)),
          facts,
        );
      }
    }
  }

  const root = scope.type === 'Program' ? scope : scope.body;
  const result = visit(root, parameter ? new Map() : undefined);
  return Object.values(result).some(Boolean);
}
