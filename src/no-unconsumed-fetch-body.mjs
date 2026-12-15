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
  const values = new Map();
  const seen = new Set();
  const scope = owner(start);

  function alias(pattern, kind) {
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
    if (!variable || variable.references.some((ref) => !ref.init && ref.isWrite())) {
      return false;
    }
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
    if (parent.type === 'VariableDeclarator' && parent.init === value) {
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
      if (
        kind === 'promise' &&
        (['catch', 'finally'].includes(key) || (key === 'then' && !use.arguments.length))
      ) {
        return follow(use, kind);
      }
      if (kind === 'promise' && key === 'then') {
        const fn = unwrap(use.arguments[0]);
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
    // A captured value can escape via a deferred callback. Don't guess when
    // that callback runs or whether its body will be consumed.
    handoffs.add(owner(value) === scope ? value : start);
  }

  if (parameter) {
    if (!alias(start, 'response')) {
      return false;
    }
  } else {
    follow(start, 'promise');
  }
  return canAbandon(source, start, { handoffs, values, parameter });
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
