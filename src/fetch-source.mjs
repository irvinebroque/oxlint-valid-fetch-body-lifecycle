import { propertyName } from './ast.mjs';
import { owner } from './flow.mjs';
import { origin, unwrap } from './value-origin.mjs';

function literal(source, expression) {
  const node = origin(source, expression);
  if (node?.type === 'Literal') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) {
    return node.quasis[0].value.cooked;
  }
}

export function staticKey(source, member) {
  return (
    propertyName(member) ??
    (member.computed ? literal(source, member.property ?? member.key) : undefined)
  );
}

// A type alias or interface does not shadow a runtime value in an outer scope.
function runtimeBinding(source, id) {
  for (let scope = source.getScope(id); scope; scope = scope.upper) {
    const variable = scope.set.get(id.name);
    if (
      variable?.defs.some(
        (def) =>
          def.isVariableDefinition !== false &&
          def.node.importKind !== 'type' &&
          def.parent?.importKind !== 'type',
      )
    ) {
      return variable;
    }
  }
}

function stableDeclaration(variable) {
  if (variable?.defs.length !== 1) return;
  const { node, parent } = variable.defs[0];
  if (node.type !== 'VariableDeclarator' || !node.init) return;
  if (
    parent.kind === 'const' ||
    (parent.kind === 'let' && !variable.references.some((ref) => !ref.init && ref.isWrite()))
  )
    return node;
}

// Recover a short property path through stable aliases and object destructuring.
// For Workers only, env is a conventional root even when it is a parameter.
function path(source, expression, workers = false) {
  const keys = [];
  let seen;
  let node = unwrap(expression);
  while (node) {
    if (node.type === 'MemberExpression') {
      keys.push(staticKey(source, node));
      node = unwrap(node.object);
      continue;
    }
    if (workers && node.type === 'ThisExpression') return ['this', ...keys.reverse()];
    if (node.type !== 'Identifier') break;
    if (workers && node.name === 'env') return [node.name, ...keys.reverse()];
    const variable = runtimeBinding(source, node);
    if (!variable) return [node.name, ...keys.reverse()];
    const decl = stableDeclaration(variable);
    if (!decl || seen?.has(variable)) break;
    (seen ??= new Set()).add(variable);
    if (decl.id.type === 'ObjectPattern') {
      const prop = decl.id.properties.find((p) => p.value?.name === node.name);
      if (!prop) break;
      keys.push(staticKey(source, prop));
    } else if (decl.id.type !== 'Identifier') {
      break;
    }
    node = unwrap(decl.init);
  }
  return [];
}

function globalKey(parts) {
  if (parts.length === 1) return parts[0];
  if (parts.length === 2 && ['globalThis', 'self', 'window'].includes(parts[0])) return parts[1];
}

export function globalValue(source, expression) {
  return globalKey(path(source, expression));
}

// Only a standalone assignment in the declaration's block is certain. A
// conditional write invalidates an earlier HEAD without establishing a new one.
function methodWrite(source, id) {
  if (id?.type !== 'Identifier') return;
  const variable = runtimeBinding(source, id);
  const decl = stableDeclaration(variable);
  if (decl?.id.type !== 'Identifier' || unwrap(decl.init).type !== 'ObjectExpression') return;
  const block = decl.parent.parent;
  const scope = owner(id);
  if (!['BlockStatement', 'Program'].includes(block.type) || owner(decl) !== scope) return;
  let latest = -1;
  let method;
  for (const { identifier: ref } of variable.references) {
    const member = ref.parent;
    if (member.type !== 'MemberExpression' || member.object !== ref) continue;
    const write = member.parent;
    if (write.type !== 'AssignmentExpression' || write.left !== member) continue;
    if (write.range[1] > id.range[0] || write.range[0] < latest || owner(write) !== scope) continue;
    const key = staticKey(source, member);
    if (key !== 'method' && key !== undefined) continue;
    latest = write.range[0];
    method =
      key === 'method' &&
      write.operator === '=' &&
      write.parent.type === 'ExpressionStatement' &&
      write.parent.parent === block
        ? write.right
        : null;
  }
  return method;
}

// Return the winning method expression, undefined if absent, or null if an
// unknown property could override it. Only absence permits HEAD inheritance.
function methodProperty(source, expression, seen = new Set()) {
  const write = methodWrite(source, unwrap(expression));
  if (write !== undefined) return write;
  const init = origin(source, expression);
  if (
    !init ||
    (init.type === 'Literal' && init.value === null) ||
    globalValue(source, init) === 'undefined'
  )
    return;
  if (init.type !== 'ObjectExpression' || seen.has(init)) return null;
  seen.add(init);
  for (let i = init.properties.length - 1; i >= 0; i--) {
    const prop = init.properties[i];
    if (prop.type === 'SpreadElement') {
      const method = methodProperty(source, prop.argument, seen);
      if (method !== undefined) return method;
    } else {
      const key = staticKey(source, prop);
      if (key === undefined) return null;
      if (key === 'method') return prop.value;
    }
  }
}

function isHead(source, call) {
  const seen = new Set();
  while (!seen.has(call)) {
    seen.add(call);
    const method = methodProperty(source, call.arguments[1]);
    if (method !== undefined && globalValue(source, method) !== 'undefined') {
      return /^head$/iu.test(literal(source, method));
    }
    let input = origin(source, call.arguments[0]);
    while (
      input?.type === 'CallExpression' &&
      staticKey(source, unwrap(input.callee)) === 'clone'
    ) {
      if (seen.has(input)) return false;
      seen.add(input);
      input = origin(source, unwrap(input.callee).object);
    }
    if (input?.type !== 'NewExpression' || globalValue(source, input.callee) !== 'Request')
      return false;
    call = input;
  }
  return false;
}

// Syntactic over-approximation of path(): stable aliases can only come from
// variable declarators. Keep computed keys until we can resolve their value.
function possibleKey(node) {
  const name = propertyName(node);
  return name === 'fetch' || name === undefined;
}

export function possibleFetch(callee) {
  const node = unwrap(callee);
  return node?.type === 'Identifier' || (node?.type === 'MemberExpression' && possibleKey(node));
}

export function collectAlias(node, aliases) {
  if (!node.init || !['const', 'let'].includes(node.parent.kind)) return;
  if (node.id.type === 'Identifier') {
    if (possibleFetch(node.init)) aliases.add(node.id.name);
  } else if (node.id.type === 'ObjectPattern') {
    for (const prop of node.id.properties) {
      if (prop.value?.type === 'Identifier' && possibleKey(prop)) aliases.add(prop.value.name);
    }
  }
}

export function isOutboundFetch(source, call, aliases, callees) {
  const callee = unwrap(call.callee);
  // Identifier resolution is stable within a lexical scope. HEAD, including
  // writes to the options object, is deliberately checked at each call site.
  let known;
  if (callee.type === 'Identifier') {
    if (!aliases.has(callee.name)) return false;
    const scope = source.getScope(callee);
    known = callees.get(scope);
    if (!known) {
      known = new Map();
      callees.set(scope, known);
    }
    const match = known.get(callee.name);
    if (match !== undefined) return match && !isHead(source, call);
  }
  const parts = path(source, callee, true);
  const service =
    parts.at(-1) === 'fetch' &&
    ((parts.length === 3 && parts[0] === 'env') ||
      (parts.length === 4 && parts[0] === 'this' && parts[1] === 'env'));
  const match = globalKey(parts) === 'fetch' || service;
  known?.set(callee.name, match);
  return match && !isHead(source, call);
}
