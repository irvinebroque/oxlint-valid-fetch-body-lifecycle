import { propertyName } from './ast.mjs';
import { owner, reaches, same, typed } from './flow.mjs';
import { binding, globalName, mayEscapeLetter, origin, unwrap } from './value-origin.mjs';

const methods = new Set(['text', 'json', 'arrayBuffer', 'bytes', 'blob', 'formData']);
const bodies = ['Request', 'Response'];

function fetchCall(source, call) {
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

function typedBody(source, expr) {
  let current = unwrap(expr);
  const seen = new Set();
  while (current?.type === 'Identifier') {
    if (typed(source, current, bodies)) {
      return true;
    }
    const variable = binding(source, current);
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
    current = unwrap(declaration.init);
  }
  return false;
}

function body(source, expr, seen = new Set()) {
  const node = origin(source, expr);
  if (!node || seen.has(node)) {
    return;
  }
  seen.add(node);
  if (typedBody(source, expr) || typed(source, node, bodies)) {
    return node;
  }
  if (node.type === 'AwaitExpression' && fetchCall(source, origin(source, node.argument))) {
    return node;
  }
  if (node.type === 'NewExpression' && bodies.includes(globalName(source, node.callee))) {
    return node;
  }
  if (
    node.type === 'CallExpression' &&
    propertyName(node.callee) === 'clone' &&
    body(source, node.callee.object, seen)
  ) {
    return node;
  }
}

function bodyClone(source, expression) {
  const node = unwrap(expression);
  if (node?.type === 'ConditionalExpression') {
    return bodyClone(source, node.consequent) ?? bodyClone(source, node.alternate);
  }
  if (
    node?.type !== 'CallExpression' ||
    propertyName(node.callee) !== 'clone' ||
    node.arguments.length
  ) {
    return;
  }
  if (body(source, node.callee.object)) {
    return node;
  }
}

function awaitsCall(source, expression) {
  const node = unwrap(expression);
  if (node?.type === 'ConditionalExpression') {
    return awaitsCall(source, node.consequent) && awaitsCall(source, node.alternate);
  }
  if (node?.type !== 'AwaitExpression') {
    return false;
  }
  const call = unwrap(node.argument);
  if (call.type !== 'CallExpression') {
    return false;
  }
  const method = propertyName(call.callee);
  if (method === 'catch') {
    return false;
  }
  if (
    ['allSettled', 'resolve'].includes(method) &&
    globalName(source, origin(source, call.callee.object)) === 'Promise'
  ) {
    return (
      method === 'resolve' && call.arguments.length > 0 && call.arguments[0].type !== 'Literal'
    );
  }
  return true;
}

// An alias or metadata read leaves the body with its current owner. Stop on a
// potential transfer, including a reference from an opaque closure.
function firstHandoff(source, id) {
  const pending = [id];
  const visited = new Set();
  let first = Infinity;
  while (pending.length) {
    const variable = binding(source, pending.pop());
    if (!variable || visited.has(variable)) {
      continue;
    }
    visited.add(variable);
    for (const ref of variable.references) {
      if (!ref.isRead() || ref.identifier.range[0] >= first) {
        continue;
      }
      let value = ref.identifier;
      while (value.parent.expression === value && unwrap(value.parent) !== value.parent) {
        value = value.parent;
      }
      const parent = value.parent;
      if (
        parent.type === 'VariableDeclarator' &&
        parent.init === value &&
        parent.id.type === 'Identifier' &&
        parent.parent.kind === 'const'
      ) {
        pending.push(parent.id);
        continue;
      }
      if (
        parent.type === 'MemberExpression' &&
        parent.object === value &&
        [
          'ok',
          'status',
          'statusText',
          'headers',
          'url',
          'redirected',
          'method',
          'bodyUsed',
          'type',
        ].includes(propertyName(parent))
      ) {
        continue;
      }
      first = ref.identifier.range[0];
    }
  }
  return first;
}

// A clone owns a distinct branch. Cloning a *used* body fails like consuming it
// again, and leaving an unused clone across an unrelated await leaks it if the
// await rejects.
export const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow consuming a Fetch Request/Response body twice, cloning a consumed body, or leaving a body clone unowned across an unrelated await.',
      url: 'https://github.com/irvinebroque/oxlint-valid-fetch-body-lifecycle',
    },
  },
  create(context) {
    const source = context.sourceCode;
    const { text } = source;
    const escaped = mayEscapeLetter(text);
    const checkReads = /text|json|arrayBuffer|bytes|formData|blob/u.test(text) || escaped;
    const checkClones = text.includes('await') && (text.includes('clone') || escaped);
    if (!checkReads && !checkClones) {
      return {};
    }

    const reads = new Map();
    function remember(node, value, consume) {
      const receiver = body(source, value);
      if (!receiver) {
        return;
      }
      const fn = owner(node);
      if (!reads.has(fn)) {
        reads.set(fn, []);
      }
      reads.get(fn).push({ node, receiver, consume });
    }

    // Specialize a transparent reader at its actual argument. This also
    // handles calls before a hoisted function declaration.
    function forward(node) {
      let expr = node;
      while (expr.parent.type === 'AwaitExpression' || unwrap(expr.parent) === expr) {
        expr = expr.parent;
      }
      const fn = owner(node);
      if (
        fn.body !== expr &&
        !(expr.parent.type === 'ReturnStatement' && fn.body?.body?.[0] === expr.parent)
      ) {
        return;
      }
      const id =
        fn.id ??
        (fn.parent?.type === 'VariableDeclarator' && fn.parent.parent.kind === 'const'
          ? fn.parent.id
          : null);
      if (!id || fn.generator) {
        return;
      }
      const position = fn.params.findIndex(
        (param) => param.type === 'Identifier' && same(source, param, node.callee.object),
      );
      if (position < 0) {
        return;
      }
      const variable = binding(source, id);
      if (!variable || variable.references.some((ref) => !ref.init && ref.isWrite())) {
        return;
      }
      for (const ref of variable.references) {
        const use = ref.identifier.parent;
        if (use.type === 'CallExpression' && use.callee === ref.identifier) {
          remember(use, use.arguments[position], true);
        }
      }
    }

    const pending = new WeakMap();
    function checkPendingClones(statement) {
      const block = statement.parent;
      const clones = pending.get(block);
      if (!clones) {
        return;
      }
      pending.delete(block);
      for (const { clone, firstRead } of clones) {
        if (firstRead >= statement.range[1]) {
          context.report({
            node: clone,
            message:
              'This body clone has no owner if the next awaited call rejects. Hand it off before waiting or cancel unused branches in finally.',
          });
        }
      }
    }

    return {
      ...(checkReads
        ? {
            CallExpression(node) {
              const method = propertyName(node.callee);
              if ((!methods.has(method) && method !== 'clone') || node.arguments.length) {
                return;
              }
              remember(node, node.callee.object, method !== 'clone');
              if (method !== 'clone') {
                forward(node);
              }
            },
            'Program:exit'() {
              for (const calls of reads.values()) {
                if (calls.length < 2) {
                  continue;
                }
                const prior = new Map();
                for (const { node, receiver, consume } of calls.sort(
                  (a, b) => a.node.range[0] - b.node.range[0],
                )) {
                  const key = binding(source, receiver) ?? receiver;
                  const uses = prior.get(key) ?? [];
                  if (uses.some((previous) => reaches(previous, node, source))) {
                    context.report({
                      node,
                      message:
                        'This body has already been consumed on this path. Reuse its decoded value or clone it before the first read.',
                    });
                  }
                  if (consume) {
                    uses.push(node);
                    prior.set(key, uses);
                  }
                }
              }
            },
          }
        : null),
      ...(checkClones
        ? {
            VariableDeclaration(node) {
              if (node.parent.type !== 'BlockStatement') {
                return;
              }
              if (
                pending.has(node.parent) &&
                node.declarations.some((d) => awaitsCall(source, d.init))
              ) {
                checkPendingClones(node);
              }
              if (node.kind !== 'const') {
                return;
              }
              for (const { id, init } of node.declarations) {
                const clone = bodyClone(source, init);
                if (!clone || id.type !== 'Identifier') {
                  continue;
                }
                if (!pending.has(node.parent)) {
                  pending.set(node.parent, []);
                }
                pending.get(node.parent).push({ clone, firstRead: firstHandoff(source, id) });
              }
            },
            ExpressionStatement(node) {
              if (pending.has(node.parent) && awaitsCall(source, node.expression)) {
                checkPendingClones(node);
              }
            },
          }
        : null),
    };
  },
};

export default {
  meta: { name: 'oxlint-valid-fetch-body-lifecycle' },
  rules: { 'valid-fetch-body-lifecycle': rule },
};
