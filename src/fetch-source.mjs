import { propertyName } from './ast.mjs';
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

// Recover a short property path through stable aliases and object destructuring.
// For Workers only, env is a conventional root even when it is a parameter.
function path(source, expression, workers = false) {
  const keys = [];
  const seen = new Set();
  let node = unwrap(expression);
  while (node) {
    if (node.type === 'MemberExpression') {
      keys.push(staticKey(source, node));
      node = unwrap(node.object);
      continue;
    }
    if (workers && node.type === 'ThisExpression') return ['this', ...keys.reverse()];
    if (node.type !== 'Identifier') break;
    const variable = runtimeBinding(source, node);
    if (!variable || (workers && node.name === 'env')) return [node.name, ...keys.reverse()];
    if (seen.has(variable) || variable.defs.length !== 1) break;
    seen.add(variable);
    const { node: decl, parent } = variable.defs[0];
    if (decl.type !== 'VariableDeclarator' || !decl.init) break;
    if (
      parent.kind !== 'const' &&
      (parent.kind !== 'let' || variable.references.some((ref) => !ref.init && ref.isWrite()))
    )
      break;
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

// Return the winning method expression, undefined if absent, or null if an
// unknown property could override it. Only absence permits HEAD inheritance.
function methodProperty(source, init, seen = new Set()) {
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
      const method = methodProperty(source, origin(source, prop.argument), seen);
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
    const method = methodProperty(source, origin(source, call.arguments[1]));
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

export function isOutboundFetch(source, call) {
  if (call?.type !== 'CallExpression') return false;
  const parts = path(source, call.callee, true);
  const service =
    parts.at(-1) === 'fetch' &&
    ((parts.length === 3 && parts[0] === 'env') ||
      (parts.length === 4 && parts[0] === 'this' && parts[1] === 'env'));
  return (globalKey(parts) === 'fetch' || service) && !isHead(source, call);
}
