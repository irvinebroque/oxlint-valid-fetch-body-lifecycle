import { globalValue, staticKey } from './fetch-source.mjs';
import { binding, origin, unwrap } from './value-origin.mjs';

// Follow a single response through a wrapper without attributing sibling
// fields, array elements or other promises to that response.
export const promise = (item) => (item.promise ? item : { promise: item });
export const slot = (key, item) => ({ key, item });
export const each = Symbol('mapped element');

export function field(kind, key) {
  if (kind === 'response' && ['body', 'bodyUsed', 'ok', 'status'].includes(key)) return key;
  if (kind.item && (key === kind.key || (kind.key === each && Number.isInteger(key))))
    return kind.item;
  if (kind.settled && key === 'status') return 'settledStatus';
}

export function outer(node) {
  while (node.parent.expression === node && unwrap(node.parent) !== node.parent) {
    node = node.parent;
  }
  return node;
}

export function localFunction(source, callee) {
  const fn = origin(source, callee);
  if (!fn || fn.generator) return;
  if (['ArrowFunctionExpression', 'FunctionExpression'].includes(fn.type)) return fn;
  const variable = binding(source, fn);
  const decl = variable?.defs[0]?.node;
  if (
    decl?.type === 'FunctionDeclaration' &&
    !decl.generator &&
    !variable.references.some((ref) => !ref.init && ref.isWrite())
  )
    return decl;
}

export function result(fn) {
  const body = fn.body;
  if (body.type !== 'BlockStatement') return unwrap(body);
  if (body.body.length === 1 && body.body[0].type === 'ReturnStatement') {
    return unwrap(body.body[0].argument);
  }
}

// A transparent local helper may just forward the resource. Its caller, not
// the act of invoking it, decides whether the returned value is consumed.
export function forwarded(source, fn, param, kind) {
  if (param.type !== 'Identifier') return;
  const value = result(fn);
  const member = value?.type === 'MemberExpression';
  const id = member ? unwrap(value.object) : value;
  if (id?.type !== 'Identifier' || binding(source, param) !== binding(source, id)) return;
  const output = member ? field(kind, staticKey(source, value)) : kind;
  if (output) return fn.async ? promise(output) : output;
}

// An array map that returns a fetch creates a collection of pending responses.
// Start in the surrounding scope to observe what happens to the collection.
export function mappedFetch(source, fn, call) {
  const map = fn.parent;
  if (map?.type !== 'CallExpression' || map.arguments[0] !== fn) return;
  const returned = result(fn);
  if (
    returned !== call &&
    !(returned?.type === 'AwaitExpression' && unwrap(returned.argument) === call)
  )
    return;
  const callee = unwrap(map.callee);
  if (
    staticKey(source, callee) === 'map' &&
    origin(source, callee.object)?.type === 'ArrayExpression'
  )
    return map;
}

export function observes(source, callee, kind) {
  const receiver = globalValue(source, callee.object);
  const method = staticKey(source, callee);
  if (receiver === 'console')
    return ['log', 'info', 'debug', 'warn', 'error', 'dir', 'table', 'trace', 'assert'].includes(
      method,
    );
  if (receiver === 'JSON') return method === 'stringify';
  if (receiver === 'Response') return method === 'json';
  if (receiver === 'Object') return ['keys', 'entries', 'values', 'is'].includes(method);
  // Extending the task's lifetime doesn't consume its fulfillment value.
  if (method === 'waitUntil' && kind.promise) {
    const ctx = unwrap(callee.object);
    const name = ctx?.object?.type === 'ThisExpression' ? staticKey(source, ctx) : ctx?.name;
    return ['ctx', 'context', 'executionCtx'].includes(name);
  }
  return ['Boolean', 'String', 'Number'].includes(globalValue(source, callee));
}

export function iterator(source, member, call) {
  const key = member.computed ? origin(source, member.property) : undefined;
  const symbol =
    key?.type === 'MemberExpression' &&
    staticKey(source, key) === 'asyncIterator' &&
    globalValue(source, key.object) === 'Symbol';
  if (!symbol && staticKey(source, member) !== 'values') return;
  const options = origin(source, call.arguments[0]);
  const cancel = options?.properties?.findLast(
    (prop) => staticKey(source, prop) === 'preventCancel',
  );
  return origin(source, cancel?.value)?.value === true ? 'noCancelIterator' : 'iterator';
}
