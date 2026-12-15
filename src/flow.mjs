import { propertyName } from './ast.mjs';
import { binding, globalName, origin, sameSlot, unwrap } from './value-origin.mjs';

const isFunction = (node) =>
  node?.type === 'FunctionDeclaration' ||
  node?.type === 'FunctionExpression' ||
  node?.type === 'ArrowFunctionExpression';

export function owner(node) {
  while (node && !isFunction(node) && node.type !== 'Program') {
    node = node.parent;
  }
  return node;
}

export function contains(parent, child) {
  return parent && child && parent.range[0] <= child.range[0] && child.range[1] <= parent.range[1];
}

export function same(source, a, b, depth = 0) {
  if (!a || !b || depth > 24) {
    return false;
  }
  const left = origin(source, a);
  const right = origin(source, b);
  if (left === right || sameSlot(source, left, right)) {
    return true;
  }
  if (left.type === 'Literal' && right.type === 'Literal') {
    return left.value === right.value;
  }
  return (
    left.type === 'MemberExpression' &&
    right.type === left.type &&
    propertyName(left) !== undefined &&
    propertyName(left) === propertyName(right) &&
    same(source, left.object, right.object, depth + 1)
  );
}

export function typed(source, expr, names) {
  const id = unwrap(expr);
  const def = binding(source, id)?.defs[0];
  if (!def || (def.type !== 'Parameter' && def.parent?.kind !== 'const')) {
    return false;
  }
  const type = def.name?.typeAnnotation?.typeAnnotation;
  return (type?.types ?? [type]).some(
    (part) => part?.type === 'TSTypeReference' && names.includes(globalName(source, part.typeName)),
  );
}

function exits(node) {
  if (node?.type === 'BlockStatement') {
    return node.body.some(exits);
  }
  if (node?.type === 'TryStatement') {
    return (
      exits(node.finalizer) || (exits(node.block) && (!node.handler || exits(node.handler.body)))
    );
  }
  if (node?.type === 'IfStatement') {
    return exits(node.consequent) && exits(node.alternate);
  }
  return ['ThrowStatement', 'ReturnStatement', 'ContinueStatement', 'BreakStatement'].includes(
    node?.type,
  );
}

// Walk dominating tests. An early return supplies the opposite condition on
// fallthrough. Never borrow a guard from another branch or another callback.
function guarded(node, accepts) {
  for (let child = node; child.parent && !isFunction(child); child = child.parent) {
    const p = child.parent;
    if (
      (p.type === 'IfStatement' || p.type === 'ConditionalExpression') &&
      p.test !== child &&
      accepts(p.test, child === p.consequent)
    ) {
      return true;
    }
    if (
      p.type === 'LogicalExpression' &&
      p.right === child &&
      p.operator !== '??' &&
      accepts(p.left, p.operator === '&&')
    ) {
      return true;
    }
    if (p.type !== 'BlockStatement') {
      continue;
    }
    for (const prior of p.body) {
      if (prior === child) {
        break;
      }
      if (prior.type !== 'IfStatement') {
        continue;
      }
      if (
        (exits(prior.consequent) && accepts(prior.test, false)) ||
        (exits(prior.alternate) && accepts(prior.test, true))
      ) {
        return true;
      }
    }
  }
  return false;
}

// Opposite conditions and distinct literal discriminants cannot coexist
// on a path through an immutable binding.
function conditions(source, node) {
  const results = [];
  guarded(node, (test, truth) => {
    if (test.type === 'UnaryExpression' && test.operator === '!') {
      truth = !truth;
      test = test.argument;
    }
    let value;
    if (
      test.type === 'BinaryExpression' &&
      ['===', '!=='].includes(test.operator) &&
      test.right.type === 'Literal'
    ) {
      truth = truth === (test.operator === '===');
      value = test.right.value;
      test = test.left;
    } else if (test.type !== 'Identifier') {
      return false;
    }
    const symbol = binding(source, test);
    if (symbol && !symbol.references.some((ref) => !ref.init && ref.isWrite())) {
      results.push({ symbol, value, truth });
    }
    return false;
  });
  return results;
}

function exclusive(source, a, b) {
  const left = conditions(source, a);
  return (
    left.length &&
    conditions(source, b).some((other) =>
      left.some(
        (first) =>
          first.symbol === other.symbol &&
          (first.value === other.value
            ? first.truth !== other.truth
            : first.value !== undefined && other.value !== undefined && first.truth && other.truth),
      ),
    )
  );
}

// A statement in either arm may not run. Establish a path to a later use
// without crossing a terminating branch or changing invocation.
export function reaches(before, after, source) {
  if (before.range[1] > after.range[0] || owner(before) !== owner(after)) {
    return false;
  }
  for (let child = before; child.parent; child = child.parent) {
    const p = child.parent;
    if (contains(p, after)) {
      if (source && exclusive(source, before, after)) {
        return false;
      }
      if (p.type === 'IfStatement' || p.type === 'ConditionalExpression') {
        return child === p.test;
      }
      if (p.type === 'SwitchStatement') {
        return false;
      }
      if (p.type === 'TryStatement' && p.block === child && contains(p.handler, after)) {
        return false;
      }
      if (p.type === 'BlockStatement' || p.type === 'Program') {
        for (let i = p.body.indexOf(child) + 1; i < p.body.length; i++) {
          if (contains(p.body[i], after)) {
            break;
          }
          if (exits(p.body[i])) {
            return false;
          }
        }
      }
      return true;
    }
    if (exits(p) && p.type !== 'IfStatement') {
      if (
        p.type === 'BlockStatement' &&
        p.parent.type === 'TryStatement' &&
        contains(p.parent.finalizer, after)
      ) {
        continue;
      }
      return false;
    }
  }
  return false;
}
