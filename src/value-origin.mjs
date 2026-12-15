import { propertyName } from './ast.mjs';

// ASCII letters occupy 0x41–0x5a and 0x61–0x7a. Keep the fast path for
// ordinary text containing escaped whitespace, punctuation or non-ASCII data.
export function mayEscapeLetter(text) {
  return /\\(?:x[4-7]|u00[4-7]|u\{0*[4-7])/u.test(text);
}

// Follow only lexical identities. Reassignments, object mutations and calls
// cannot in general be reduced to a value by looking at their spelling.
export function binding(source, node) {
  if (node?.type !== 'Identifier') {
    return;
  }
  for (let scope = source.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) {
      return variable;
    }
  }
}

export function unwrap(node) {
  while (
    [
      'TSAsExpression',
      'TSSatisfiesExpression',
      'TSNonNullExpression',
      'TSInstantiationExpression',
      'TSTypeAssertion',
      'ChainExpression',
      'ParenthesizedExpression',
    ].includes(node?.type)
  ) {
    node = node.expression;
  }
  return node;
}

export function origin(source, expression) {
  let node = unwrap(expression);
  if (node?.type !== 'Identifier') {
    return node;
  }
  const seen = new Set();
  while (node?.type === 'Identifier') {
    const variable = binding(source, node);
    if (!variable || seen.has(variable) || variable.defs.length !== 1) {
      break;
    }
    seen.add(variable);
    const { node: declaration, parent } = variable.defs[0];
    if (
      declaration.type !== 'VariableDeclarator' ||
      declaration.id.type !== 'Identifier' ||
      parent.kind !== 'const' ||
      !declaration.init
    ) {
      break;
    }
    node = unwrap(declaration.init);
  }
  return node;
}

export function globalName(source, node) {
  if (node?.type === 'Identifier' && !binding(source, node)?.defs.length) {
    return node.name;
  }
}

export function sameSlot(source, left, read) {
  const right = unwrap(read);
  if (left.type !== right.type) {
    return false;
  }
  if (left.type === 'Identifier') {
    return left.name === right.name && binding(source, left) === binding(source, right);
  }
  if (left.type === 'ThisExpression') {
    return true;
  }
  if (left.type !== 'MemberExpression') {
    return false;
  }
  const key = propertyName(left);
  if (key === undefined || key !== propertyName(right)) {
    return false;
  }
  return sameSlot(source, unwrap(left.object), right.object);
}

export const methods = new Set(['text', 'json', 'arrayBuffer', 'bytes', 'blob', 'formData']);

export function fetchCall(source, call) {
  if (call?.type !== 'CallExpression') {
    return false;
  }
  const callee = origin(source, call.callee);
  return (
    globalName(source, callee) === 'fetch' ||
    (propertyName(callee) === 'fetch' &&
      ['globalThis', 'self', 'window'].includes(globalName(source, origin(source, callee.object))))
  );
}
