import {
  collectAlias,
  globalValue,
  isOutboundFetch,
  possibleFetch,
  staticKey,
} from './fetch-source.mjs';
import { contains, owner, same } from './flow.mjs';
import { canAbandon } from './ownership-flow.mjs';
import {
  each,
  field,
  forwarded,
  iterator,
  localFunction,
  mappedFetch,
  observes,
  outer,
  promise,
  result,
  slot,
} from './ownership-values.mjs';
import { binding, globalName, mayEscapeLetter, methods, origin, unwrap } from './value-origin.mjs';

const metadata = new Set(['ok', 'status', 'bodyUsed', 'settledStatus']);

// Mark the actual use, not the declaration: a handoff in one arm of an if
// says nothing about ownership in the other arm. A clone is a different body.
function abandoned(source, start, initial, analysis, parameter = false) {
  // Recursive or unusually deep helpers are opaque potential owners.
  if (--analysis.remaining < 0) return false;
  const loops = new Map();
  const handoffs = new Set();
  const returns = new Set();
  const calls = new Map();
  const values = new Map();
  const seen = new Set();
  const scope = owner(start);

  // Capturing a binding does not transfer it at declaration time. Visit direct
  // invocations in the enclosing function. Passing the callback elsewhere is
  // still a potential transfer, not a claim that its code runs synchronously.
  function capture(fn, value, output) {
    const use = fn.parent;
    function invoke(call) {
      if (output && result(fn) === unwrap(value)) follow(call, fn.async ? promise(output) : output);
      else calls.set(call, fn);
    }
    if (owner(use) !== scope) {
      handoffs.add(start);
      return;
    }
    if (use.type === 'CallExpression' && use.callee === fn) {
      invoke(use);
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
        invoke(parent);
      } else {
        handoffs.add(ref.identifier);
      }
    }
  }

  function alias(pattern, kind) {
    if (pattern.type === 'AssignmentPattern') return alias(pattern.left, kind);
    if (pattern.type === 'ObjectPattern') {
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') return false;
        const item = field(kind, staticKey(source, prop));
        if (item && !alias(prop.value, item)) return false;
      }
      return true;
    }
    if (pattern.type === 'ArrayPattern' && kind.item) {
      return pattern.elements.every((element, index) => {
        if (!element) return true;
        if (element.type === 'RestElement') return false;
        const item = field(kind, index);
        return !item || alias(element, item);
      });
    }
    const variable = binding(source, pattern);
    if (!variable) return false;
    const assigned = pattern.parent.type === 'AssignmentExpression';
    if (assigned && owner(variable.defs[0]?.node) !== scope) return false;
    if (seen.has(variable)) return true;
    seen.add(variable);
    // A plain overwrite in this block kills the old alias. Conditional and
    // cross-scope mutation are opaque; don't infer which value survived.
    let until = Infinity;
    for (const ref of variable.references) {
      if (!ref.isWrite() || ref.identifier === pattern || ref.init) continue;
      if (metadata.has(kind)) return true;
      const assignment = ref.identifier.parent;
      if (
        assignment.type !== 'AssignmentExpression' ||
        assignment.operator !== '=' ||
        assignment.parent.type !== 'ExpressionStatement' ||
        assignment.parent.parent !== pattern.parent.parent.parent
      ) {
        return false;
      }
      until = Math.min(until, assignment.range[1]);
    }
    for (const ref of variable.references) {
      if (assigned && ref.identifier.range[0] < pattern.range[0] && owner(ref.identifier) === scope)
        continue;
      if (ref.isRead() && ref.identifier.range[0] < until) follow(ref.identifier, kind);
    }
    return true;
  }

  function claim(value, output) {
    const fn = owner(value);
    if (fn !== scope) capture(fn, value, output);
    (output ? returns : handoffs).add(value);
  }

  function callback(value, kind, use, fn, index, wrap) {
    if (!fn) return claim(value);
    const param = fn.params[index];
    if (!param) return;
    const output = forwarded(source, fn, param, kind);
    if (output && !metadata.has(output.promise ?? output)) return follow(use, wrap(output));
    if (!abandoned(source, param, kind, analysis, true)) claim(value);
  }

  function member(value, kind, node) {
    const key = staticKey(source, node);
    const item = field(kind, key);
    if (item) return follow(node, item);
    const method = outer(node);
    const use = method.parent;
    if (use.type !== 'CallExpression' || use.callee !== method) return;
    const handler = unwrap(use.arguments[0]);
    if (kind.promise) {
      if (
        ['catch', 'finally'].includes(key) ||
        (key === 'then' &&
          (!handler || handler.type === 'Literal' || globalName(source, handler) === 'undefined'))
      ) {
        return follow(use, kind);
      }
      if (key === 'then') {
        return callback(value, kind.promise, use, localFunction(source, handler), 0, promise);
      }
    }
    if ((kind.key === each || Number.isInteger(kind.key)) && ['map', 'forEach'].includes(key)) {
      return callback(value, kind.item, use, localFunction(source, handler), 0, (output) =>
        slot(kind.key, output),
      );
    }
    if (kind === 'response' && methods.has(key)) return claim(value);
    if (kind === 'body') {
      if (['cancel', 'pipeTo', 'tee'].includes(key)) return claim(value);
      if (key === 'getReader') return follow(use, 'reader');
      if (key === 'pipeThrough') return follow(use, 'body');
      const stream = iterator(source, node, use);
      if (stream) return follow(use, stream);
    }
    if (kind === 'reader' && ['cancel', 'read'].includes(key)) return claim(value);
    if (kind === 'iterator' && ['next', 'return'].includes(key)) return claim(value);
  }

  function argument(value, kind, use, index) {
    const callee = origin(source, use.callee);
    if (use.type === 'NewExpression' && globalValue(source, callee) === 'Response') {
      // ResponseInit supplies metadata. A new Response around the stream still
      // has to be read or passed on, just like the original response.
      if (index === 0 && kind === 'body') follow(use, 'response');
      return;
    }
    if (observes(source, callee, kind)) return;
    if (callee.type === 'MemberExpression' && globalValue(source, callee.object) === 'Promise') {
      const key = staticKey(source, callee);
      if (key === 'resolve') return follow(use, promise(kind));
      if (kind.item && ['all', 'allSettled'].includes(key)) {
        const item = kind.item.promise ?? kind.item;
        const result = key === 'all' ? item : { ...slot('value', item), settled: true };
        return follow(use, promise(slot(kind.key, result)));
      }
    }
    return callback(value, kind, use, localFunction(source, callee), index, (output) => output);
  }

  function follow(value, kind) {
    values.set(value, kind);
    value = outer(value);
    const parent = value.parent;
    if (parent.type === 'AwaitExpression') return follow(parent, kind.promise ?? kind);
    if (parent.type === 'VariableDeclarator' && parent.init === value) {
      if (parent.parent.parent.type !== 'ExportNamedDeclaration' && alias(parent.id, kind)) return;
      if (!metadata.has(kind)) claim(value);
      return;
    }
    if (metadata.has(kind)) return;
    if (parent.type === 'MemberExpression' && parent.object === value) {
      return member(value, kind, parent);
    }
    if (
      parent.type === 'ArrayExpression' &&
      !parent.elements.some((element) => element?.type === 'SpreadElement')
    ) {
      return follow(parent, slot(parent.elements.indexOf(value), kind));
    }
    if (parent.type === 'Property' && parent.value === value) {
      const key = staticKey(source, parent);
      if (key !== undefined) return follow(parent.parent, slot(key, kind));
    }
    // For a pending body, the left side of && is just a truthiness test.
    if (parent.type === 'LogicalExpression' && parent.left === value && parent.operator === '&&')
      return;
    // If the acquisition itself is in an arm, only that arm can leave this
    // body pending. A pre-existing body must be selected on *both* arms to
    // follow the result as an unconditional alias of that body.
    if (
      parent.type === 'ConditionalExpression' &&
      parent.test !== value &&
      (contains(value, start) || same(source, parent.consequent, parent.alternate))
    ) {
      return follow(parent, kind);
    }
    if (parent.type === 'LogicalExpression' && contains(value, start)) {
      return follow(parent, kind);
    }
    if (parent.type === 'SequenceExpression' && value === parent.expressions.at(-1)) {
      return follow(parent, kind);
    }
    let expr = value;
    while (
      (expr.parent.type === 'ConditionalExpression' && expr !== expr.parent.test) ||
      expr.parent.type === 'LogicalExpression' ||
      (expr.parent.type === 'SequenceExpression' && expr === expr.parent.expressions.at(-1))
    ) {
      expr = expr.parent;
    }
    const use = expr.parent;
    switch (use.type) {
      case 'ReturnStatement':
      case 'ArrowFunctionExpression':
        return claim(value, kind);
      case 'ThrowStatement': {
        // Some frameworks accept a thrown Response. Only an uncaught throw
        // can transfer it outside this function; throwing metadata cannot.
        if (kind !== 'response') return;
        const boundary = owner(use);
        for (let node = use; node !== boundary; node = node.parent) {
          const parent = node.parent;
          if (parent.type === 'TryStatement' && parent.block === node && parent.handler) {
            if (parent.handler.param) alias(parent.handler.param, kind);
            return;
          }
        }
        return claim(value, kind);
      }
      case 'CallExpression':
      case 'NewExpression':
        return argument(value, kind, use, use.arguments.indexOf(expr));
      case 'AssignmentExpression':
        if (
          use.parent.type === 'ExpressionStatement' &&
          use.operator === '=' &&
          alias(use.left, kind)
        )
          return;
        return claim(value);
      case 'ForOfStatement':
        if (kind === 'noCancelIterator') loops.set(use, 'drain');
        else if (
          kind.item &&
          use.left.type === 'VariableDeclaration' &&
          alias(use.left.declarations[0].id, kind.item)
        ) {
          loops.set(use, 'element');
        } else claim(value);
        return;
      case 'YieldExpression':
      case 'ExportDefaultDeclaration':
      case 'VariableDeclarator':
      case 'Property':
      case 'PropertyDefinition':
      case 'ArrayExpression':
      case 'ExportSpecifier':
        return claim(value);
    }
  }

  if (parameter) {
    if (!alias(start, initial)) return false;
  } else {
    follow(start, initial);
  }
  return canAbandon(source, start, {
    handoffs,
    returns,
    values,
    parameter,
    calls,
    loops,
    scope,
    prefixes: analysis.prefixes,
  });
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
    // Neither AST nodes nor lexical identities may be shared between files.
    const prefixes = new WeakMap();
    const callees = new WeakMap();
    const aliases = new Set(['fetch']);
    const candidates = [];
    return {
      VariableDeclarator(node) {
        collectAlias(node, aliases);
      },
      CallExpression(node) {
        if (possibleFetch(node.callee)) candidates.push(node);
      },
      // A closure may refer to an alias declared later. Finish the index
      // before asking Oxlint for lexical scopes (expensive on first use).
      'Program:exit'() {
        for (const node of candidates) {
          if (!isOutboundFetch(source, node, aliases, callees)) continue;
          const map = mappedFetch(source, owner(node), node);
          const response = promise('response');
          if (
            abandoned(source, map ?? node, map ? slot(each, response) : response, {
              prefixes,
              remaining: 32,
            })
          ) {
            context.report({
              node,
              message:
                'This fetch response body may be left unconsumed. Read it, cancel it with response.body?.cancel(), or hand it off on every path.',
            });
          }
        }
      },
    };
  },
};
