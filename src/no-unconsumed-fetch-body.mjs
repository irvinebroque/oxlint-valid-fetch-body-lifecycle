import { propertyName } from './ast.mjs';
import { owner } from './flow.mjs';
import { canAbandon } from './ownership-flow.mjs';
import {
  binding,
  fetchCall,
  globalName,
  mayEscapeLetter,
  methods,
  origin,
  unwrap,
} from './value-origin.mjs';

function serviceFetch(source, call) {
  const callee = origin(source, call.callee);
  if (propertyName(callee) !== 'fetch') {
    return false;
  }
  const service = origin(source, callee.object);
  if (service?.type !== 'MemberExpression') {
    return false;
  }
  const env = unwrap(service.object);
  return (
    (env.type === 'Identifier' && env.name === 'env') ||
    (env.object?.type === 'ThisExpression' && propertyName(env) === 'env')
  );
}

function headRequest(source, call) {
  let options = origin(source, call.arguments[1]);
  if (!options) {
    const request = origin(source, call.arguments[0]);
    if (request?.type === 'NewExpression' && globalName(source, request.callee) === 'Request') {
      options = origin(source, request.arguments[1]);
    }
  }
  if (options?.type !== 'ObjectExpression') {
    return false;
  }
  // A later spread or computed key could override an earlier method.
  const method = options.properties.findLast((prop) =>
    [undefined, 'method'].includes(propertyName(prop)),
  );
  if (!method || propertyName(method) !== 'method') {
    return false;
  }
  const value = origin(source, method.value);
  if (value?.type === 'TemplateLiteral' && !value.expressions.length) {
    return /^head$/iu.test(value.quasis[0].value.cooked);
  }
  return (
    value?.type === 'Literal' && typeof value.value === 'string' && /^head$/iu.test(value.value)
  );
}

// Mark the actual use, not the declaration: a handoff in one arm of an if
// says nothing about ownership in the other arm. A clone is a different body.
function abandoned(source, start, parameter = false) {
  const handoffs = new Set();
  const returns = new Set();
  const calls = new Map();
  const values = new Map();
  const seen = new Set();
  const scope = owner(start);

  // Capturing a binding does not transfer it at declaration time. Visit direct
  // invocations in the enclosing function. Passing the callback elsewhere is
  // still a potential transfer, not a claim that its code runs synchronously.
  function capture(fn) {
    const use = fn.parent;
    if (owner(use) !== scope) {
      handoffs.add(start);
      return;
    }
    if (use.type === 'CallExpression' && use.callee === fn) {
      calls.set(use, fn);
      return;
    }
    const id =
      fn.type === 'FunctionDeclaration'
        ? fn.id
        : use.type === 'VariableDeclarator' && use.parent.kind === 'const'
          ? use.id
          : null;
    const variable = binding(source, id);
    if (!variable || variable.references.some((ref) => !ref.init && ref.isWrite())) {
      handoffs.add(fn);
      return;
    }
    for (const ref of variable.references) {
      if (!ref.isRead() || owner(ref.identifier) !== scope) continue;
      const parent = ref.identifier.parent;
      if (parent.type === 'CallExpression' && parent.callee === ref.identifier) {
        calls.set(parent, fn);
      } else {
        handoffs.add(ref.identifier);
      }
    }
  }

  function alias(pattern, kind, assignment = false) {
    if (pattern.type === 'ObjectPattern' && kind === 'response') {
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          return false;
        }
        const key = propertyName(prop);
        if (['body', 'bodyUsed', 'ok', 'status'].includes(key) && !alias(prop.value, key)) {
          return false;
        }
      }
      return true;
    }
    const variable = binding(source, pattern);
    if (
      !variable ||
      variable.references.some(
        (ref) => ref.isWrite() && (assignment ? ref.identifier !== pattern : !ref.init),
      )
    )
      return false;
    if (!seen.has(variable)) {
      seen.add(variable);
      for (const ref of variable.references) {
        if (ref.isRead()) {
          follow(ref.identifier, kind);
        }
      }
    }
    return true;
  }

  function follow(value, kind) {
    values.set(value, kind);
    while (value.parent.expression === value && unwrap(value.parent) !== value.parent) {
      value = value.parent;
    }
    const parent = value.parent;
    if (parent.type === 'AwaitExpression') {
      return follow(parent, kind === 'promise' ? 'response' : kind);
    }
    let transfer = false;
    if (
      parent.type === 'AssignmentExpression' &&
      parent.right === value &&
      parent.operator === '='
    ) {
      if (parent.parent.type === 'ExpressionStatement' && alias(parent.left, kind, true)) return;
    } else if (parent.type === 'VariableDeclarator' && parent.init === value) {
      if (parent.parent.parent.type !== 'ExportNamedDeclaration' && alias(parent.id, kind)) {
        return;
      }
    } else if (!['promise', 'response', 'body'].includes(kind)) {
      return;
    } else if (parent.type === 'MemberExpression' && parent.object === value) {
      const key = propertyName(parent);
      if (kind === 'response' && ['body', 'bodyUsed', 'ok', 'status'].includes(key)) {
        return follow(parent, key);
      }
      const use = parent.parent;
      if (use.type !== 'CallExpression' || use.callee !== parent) {
        return;
      }
      const handler = unwrap(use.arguments[0]);
      if (
        kind === 'promise' &&
        (['catch', 'finally'].includes(key) ||
          (key === 'then' &&
            (!handler ||
              handler.type === 'Literal' ||
              globalName(source, handler) === 'undefined')))
      ) {
        return follow(use, kind);
      }
      if (kind === 'promise' && key === 'then') {
        const fn = handler;
        if (['ArrowFunctionExpression', 'FunctionExpression'].includes(fn.type)) {
          // The first parameter owns the resolved response on callback entry.
          if (!fn.params.length || abandoned(source, fn.params[0], true)) {
            return;
          }
        }
      } else if (
        !(kind === 'response' && methods.has(key)) &&
        !(kind === 'body' && ['cancel', 'getReader', 'pipeTo', 'pipeThrough', 'tee'].includes(key))
      ) {
        return;
      }
    } else {
      // Passing the value to another owner (including returning or storing it)
      // is an escape. Tests, discarded expressions and metadata are not.
      let expr = value;
      while (
        (expr.parent.type === 'ConditionalExpression' && expr !== expr.parent.test) ||
        expr.parent.type === 'LogicalExpression' ||
        (expr.parent.type === 'SequenceExpression' && expr === expr.parent.expressions.at(-1))
      ) {
        expr = expr.parent;
      }
      const use = expr.parent;
      transfer = use.type === 'ReturnStatement' || use.type === 'ArrowFunctionExpression';
      if (
        ![
          'ReturnStatement',
          'ArrowFunctionExpression',
          'YieldExpression',
          'ExportDefaultDeclaration',
          'CallExpression',
          'NewExpression',
          'AssignmentExpression',
          'VariableDeclarator',
          'Property',
          'PropertyDefinition',
          'ArrayExpression',
          'ForOfStatement',
          'ExportSpecifier',
        ].includes(use.type)
      ) {
        return;
      }
      // A Response used as ResponseInit only supplies metadata.
      if (
        use.type === 'NewExpression' &&
        globalName(source, use.callee) === 'Response' &&
        use.arguments[1] === expr
      ) {
        return;
      }
    }
    const fn = owner(value);
    if (fn !== scope) capture(fn);
    (transfer ? returns : handoffs).add(value);
  }

  if (parameter) {
    if (!alias(start, 'response')) {
      return false;
    }
  } else {
    follow(start, 'promise');
  }
  return canAbandon(source, start, { handoffs, returns, values, parameter, calls });
}

export const noUnconsumedFetchBody = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require an outbound fetch response body to be consumed, canceled, or handed off.',
      url: 'https://github.com/irvinebroque/oxlint-valid-fetch-body-lifecycle',
    },
  },
  create(context) {
    const source = context.sourceCode;
    if (!source.text.includes('fetch') && !mayEscapeLetter(source.text)) {
      return {};
    }
    return {
      CallExpression(node) {
        if (
          (!fetchCall(source, node) && !serviceFetch(source, node)) ||
          headRequest(source, node)
        ) {
          return;
        }
        if (abandoned(source, node)) {
          context.report({
            node,
            message:
              'This fetch response body may be left unconsumed. Read it, cancel it with response.body?.cancel(), or hand it off on every path.',
          });
        }
      },
    };
  },
};
