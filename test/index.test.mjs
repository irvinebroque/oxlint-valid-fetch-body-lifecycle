import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { noUnconsumedFetchBody, rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

function lintCases(t, cases, ruleName = 'valid-fetch-body-lifecycle') {
  const dir = mkdtempSync(join(tmpdir(), 'oxlint-valid-fetch-body-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, '.oxlintrc.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: 'off' },
      jsPlugins: [join(root, 'src/index.mjs')],
      rules: {
        [`oxlint-valid-fetch-body-lifecycle/${ruleName}`]: 'error',
      },
    }),
  );
  const files = [];
  for (let i = 0; i < cases.length; i++) {
    const file = `case-${i}.ts`;
    writeFileSync(join(dir, file), cases[i].code);
    files.push(file);
  }
  const result = spawnSync(oxlintBin, ['-c', configPath, '-f', 'json', '--', ...files], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.ok([0, 1].includes(result.status), result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  const byFile = new Map(files.map((file) => [file, []]));
  for (const diag of parsed.diagnostics) {
    assert.equal(diag.code, `oxlint-valid-fetch-body-lifecycle(${ruleName})`);
    const list = byFile.get(diag.filename);
    assert.ok(list, `Unexpected file in diagnostics: ${diag.filename}`);
    list.push(diag);
  }
  return files.map((file, i) => ({
    ...cases[i],
    diagnostics: byFile.get(file),
  }));
}

test('exports plugin metadata and standalone rule', () => {
  assert.equal(plugin.meta.name, 'oxlint-valid-fetch-body-lifecycle');
  assert.equal(plugin.rules['valid-fetch-body-lifecycle'], rule);
  assert.equal(plugin.rules['no-unconsumed-fetch-body'], noUnconsumedFetchBody);
});

test('flags double body consumption and post-read clones', (t) => {
  const results = lintCases(t, [
    {
      name: 'double read through const alias',
      code: 'async function f(r: Response) { const a = r; await a.json(); return r.text(); }',
    },
    {
      name: 'double read through hoisted transparent helper',
      code: 'async function f(r: Response) { await decode(r); return r.text(); } function decode(data) { return data.json(); }',
    },
    {
      name: 'double read through arrow helper',
      code: 'const parse = (data) => data.json(); async function f(r: Request) { await r.text(); return parse(r); }',
    },
    {
      name: 'clone after consuming fetched response',
      code: 'async function f() { const a = await fetch(url); await a.arrayBuffer(); return a.clone(); }',
    },
    {
      name: 'parallel double read in Promise.all',
      code: 'function f(r: Request) { return Promise.all([r.formData(), r.text()]); }',
    },
    {
      name: 'conditional read falling through to second read',
      code: 'async function f() { const r = new Response(data); if (flag) await r.text(); return r.json(); }',
    },
    {
      name: 'globalThis.fetch with bytes and blob',
      code: 'async function f() { const r = await globalThis.fetch(url); await r.bytes(); return r.blob(); }',
    },
    {
      name: 'computed property double read',
      code: "async function f(r: Response) { await r['json'](); return r['text'](); }",
    },
  ]);

  for (const item of results) {
    assert.equal(item.diagnostics.length, 1, item.name);
    assert.match(item.diagnostics[0].message, /already been consumed/u, item.name);
  }
});

test('flags fresh body clones left unowned across unrelated awaits', (t) => {
  const results = lintCases(t, [
    {
      name: 'clone idle across awaited call',
      code: 'async function f(req: Request) { const copy = req.clone(); await upload(req); log(copy); }',
    },
    {
      name: 'conditional clone across conditional await',
      code: 'async function f(r: Response) { const data = r; const c = active ? data.clone() : null; const id = local ? await a() : await b(); if (c) log(c); }',
    },
    {
      name: 'cloned fetch response idle across await',
      code: 'async function f() { const response = await fetch(url); const copy = response.clone(); const result = await parse(response); return copy; }',
    },
    {
      name: 'inner shadowed clone does not hand off outer clone',
      code: 'async function f(r: Request) { const copy = r.clone(); function g() { const copy = r.clone(); use(copy); } await send(r); return copy; }',
    },
    {
      name: 'non-null alias does not hand off clone',
      code: 'async function f(r: Request) { const c = r.clone(); const pass = c!; await first(); use(pass); }',
    },
    {
      name: 'metadata read does not hand off clone',
      code: 'async function f() { const r: Response = get(); const c = r.clone(); log(c.status); await save(); use(c); }',
    },
    {
      name: 'unused clone before awaited call',
      code: 'async function f(r: Request) { const c = r.clone(); await next(); }',
    },
    {
      name: 'unicode-escaped clone method',
      code: String.raw`async function f(req: Request) { const copy = req.cl\u006fne(); await upload(req); send(copy); }`,
    },
  ]);

  for (const item of results) {
    assert.equal(item.diagnostics.length, 1, item.name);
    assert.match(item.diagnostics[0].message, /no owner/u, item.name);
  }
});

test('allows safe body consumption and owned clone patterns', (t) => {
  const results = lintCases(t, [
    {
      name: 'mutually exclusive discriminant branches',
      code: "async function f(r: Response, p) { if (p === 'one') await r.json(); if (p === 'two') await r.text(); }",
    },
    {
      name: 'opposite boolean guards',
      code: 'async function f(r: Response, p) { if (p) await r.json(); if (!p) await r.text(); }',
    },
    {
      name: 'early return in if branch',
      code: 'async function f(r: Response) { if (flag) return r.json(); return r.text(); }',
    },
    {
      name: 'early return after awaited read',
      code: 'async function f(r: Response) { if (flag) { await r.json(); return; } return r.text(); }',
    },
    {
      name: 'ternary choosing one consumer',
      code: 'async function f(r: Response) { return flag ? r.json() : r.text(); }',
    },
    {
      name: 'clone before reading both branches',
      code: 'async function f(r: Response) { const c = r.clone(); return Promise.all([r.text(), c.text()]); }',
    },
    {
      name: 'deferred closure not immediately invoked',
      code: 'async function f(r: Response) { const later = () => r.json(); return r.text(); }',
    },
    {
      name: 'shadowed response variable in inner block',
      code: 'async function f(r: Response) { await r.text(); { const r = await fetch(url); return r.text(); } }',
    },
    {
      name: 'unrelated type with json and text methods',
      code: 'function f(r: Record) { r.json(); r.text(); }',
    },
    {
      name: 'clone handed off directly to awaited call',
      code: 'async function f(r: Request) { const copy = r.clone(); await send(copy); return copy.url; }',
    },
    {
      name: 'clone cleaned up in finally',
      code: 'async function f(r: Response) { const copy = r.clone(); try { await persist(r); } finally { dispose(copy); } }',
    },
    {
      name: 'clone claimed synchronously before await',
      code: 'async function f(r: Response) { const copy = r.clone(); claim(copy); await write(); return copy; }',
    },
    {
      name: 'unrelated model.clone() call',
      code: 'async function f(model: Model) { const copy = model.clone(); await save(); return copy; }',
    },
    {
      name: 'shadowed Request class',
      code: 'class Request {} async function f(r: Request) { const copy = r.clone(); await save(); return copy; }',
    },
    {
      name: 'Promise.allSettled cannot reject',
      code: 'async function f(r: Request) { const copy = r.clone(); await Promise.allSettled([first(), second()]); return copy; }',
    },
    {
      name: 'clone handed off via const alias before second await',
      code: 'async function f(r: Request) { const c = r.clone(); const a = c; await send(a); await end(); }',
    },
  ]);

  for (const item of results) {
    assert.deepEqual(item.diagnostics, [], item.name);
  }
});

function lintFetchBodies(t, bodies) {
  const cases = bodies.map((body) => ({
    name: body,
    code: `async function run(url, env, flag) { ${body} }`,
  }));
  return lintCases(t, cases, 'no-unconsumed-fetch-body');
}

test('flags discarded fetches and metadata-only uses, including aliases', (t) => {
  const results = lintFetchBodies(t, [
    'fetch(url);',
    'await fetch(url);',
    'void fetch(url).catch(log);',
    'return fetch(url).then(r => r.status);',
    'return fetch(url).then(() => null);',
    'return fetch(url).then(r => { if (!r.ok) throw error; return r.json(); });',
    'const res = await globalThis.fetch(url); return res.ok;',
    'const res = await env.MY_SERVICE.fetch(url); log(res.headers.get("x"));',
    'const send = globalThis.fetch; return (await send(url)).status;',
    'const pending = fetch(url); const res = await pending; const a = res!; log(a.statusText);',
    'const { status, headers } = await fetch(url); return { status, headers };',
    'const res = await fetch(url); return new Response(null, res);',
    'const res = await fetch(url); return res.clone().text();',
    'const res = await fetch(url); { const res = other; await res.text(); }',
    'await fetch(url, { method: "POST" });',
  ]);
  for (const item of results) {
    assert.equal(item.diagnostics.length, 1, item.name);
    assert.match(item.diagnostics[0].message, /unconsumed/u, item.name);
  }
});

test('reports once per abandoned fetch, including early exits and fallthrough', (t) => {
  const results = lintFetchBodies(
    t,
    [
      'if (!r.ok) throw new Error("bad"); return r.json();',
      'if (!r.ok) return r.status; return r.text();',
      'if (flag) return; await r.body?.cancel();',
      'switch (r.status) { case 200: return r.json(); default: throw error; }',
      'switch (r.status) { case 500: return null; default: return r.json(); }',
      'switch (r.status) { case 200: await r.json(); break; }',
      'if (r.ok) await r.json();',
      'if (flag) return r; if (r.ok) return r.bytes();',
      'return r.ok ? r.text() : null;',
      'flag && await r.text();',
      'try { if (!r.ok) return; return r.json(); } finally { log(r.status); }',
      'try { throw error; } catch { return r.status; }',
      'try { return r.status; } finally { if (flag) await r.body?.cancel(); }',
      'const other = await fetch(url); return other.json();',
    ].map((body) => `const r = await fetch(url); ${body}`),
  );
  for (const item of results) {
    assert.equal(item.diagnostics.length, 1, item.name);
    const span = item.diagnostics[0].labels[0].span;
    assert.equal(span.offset, item.code.indexOf('fetch(url)'), item.name);
  }
});

test('allows reads, cancellation, ownership transfers and mutually exclusive branches', (t) => {
  const results = lintFetchBodies(t, [
    'return fetch(url);',
    'return (await fetch(url)).bytes();',
    'return fetch(url).then(r => r.json());',
    'return fetch(url).then(r => r);',
    'return fetch(url).then(decode);',
    'const r = await fetch(url); for await (const chunk of r.body) { log(chunk); }',
    'const r = await fetch(url); if (r.body && !r.bodyUsed) await r.body.cancel();',
    'const r = await fetch(url); switch (r.status) { case 200: return r.json(); default: return r; }',
    'const r = await fetch(url); switch (r.status) { case 200: break; default: return r; } return r.json();',
    'const p = fetch(url); const r = await p; return r;',
    'const r = await env.MY_SERVICE.fetch(url); return new Response(r.body, r);',
    'const r = await fetch(url); const alias = r as Response; return decode(alias);',
    'const r = await fetch(url); const stream = r.body; await stream?.cancel();',
    'const {body: stream} = await fetch(url); await stream?.pipeTo(output);',
    'const r = await fetch(url); if (r.body) await r.body.cancel();',
    'const r = await fetch(url); if (!r.body) return; return r.body.getReader();',
    'const r = await fetch(url); if (r.status === 204) return; return r.json();',
    'const r = await fetch(url); if (r.ok) return r.json(); await r.body?.cancel();',
    'const r = await fetch(url); if (!r.ok) { await r.body?.cancel(); throw error; } return r;',
    'const r = await fetch(url); if (flag) await r.text(); else await r.arrayBuffer();',
    'const r = await fetch(url); if (flag) await r.json(); if (!flag) await r.text();',
    'const r = await fetch(url); if (r.ok) await r.text(); if (!r.ok) await r.body?.cancel();',
    'const r = await fetch(url); return flag ? r.blob() : r.formData();',
    'const r = await fetch(url); try { if (flag) throw error; return; } finally { await r.body?.cancel(); }',
    'const r = await fetch(url); try { return r.status; } finally { if (!r.bodyUsed) void r.body?.cancel(); }',
    'const r = await fetch(url); try { throw error; } catch { await r.body?.cancel(); }',
    'if (flag) { const r = await fetch(url); return r.json(); }',
  ]);
  for (const item of results) {
    assert.deepEqual(item.diagnostics, [], item.name);
  }
});

test('ignores explicit HEAD requests, shadowed fetches and unrelated objects', (t) => {
  const results = lintFetchBodies(t, [
    'await fetch(url, {method: "HEAD"});',
    'const options = {method: "head"}; await env.SERVICE.fetch(url, options);',
    'await fetch(new Request(url, { method: "HEAD" }));',
    'function fetch(url) { return url; } await fetch(url);',
    'const globalThis = client; await globalThis.fetch(url);',
    'await client.fetch(url);',
    'await db.table.fetch(url);',
    'const res: Response = await request(url); return res.status;',
  ]);
  for (const item of results) {
    assert.deepEqual(item.diagnostics, [], item.name);
  }
});

// Each pair contrasts an unclaimed body with a nearly identical safe path.
function checkOwnershipPairs(t, pairs) {
  const results = lintFetchBodies(t, pairs.flat());
  for (const [index, item] of results.entries()) {
    assert.equal(item.diagnostics.length, index % 2 === 0 ? 1 : 0, item.name);
  }
}

test('preserves reachability and opposite guards on pending paths', (t) => {
  checkOwnershipPairs(t, [
    ['if (true) await fetch(url);', 'if (false) await fetch(url);'],
    ['if (flag) return; await fetch(url);', 'return; await fetch(url);'],
    ['true && fetch(url);', 'false && fetch(url);'],
    ['for (const x of [1]) await fetch(url);', 'for (const x of []) await fetch(url);'],
    ['while (true) { await fetch(url); break; }', 'while (false) { await fetch(url); }'],
    [
      'if (flag) return; const r = await fetch(url); if (flag) return r;',
      'if (flag) return; const r = await fetch(url); if (!flag) return r;',
    ],
  ]);
});

test('refines response conditions and runs finalizers before transferring a return', (t) => {
  checkOwnershipPairs(
    t,
    [
      ['throw new Error(r.statusText);', 'throw r;'],
      [
        'try { throw r; } catch (e) { return e.status; }',
        'try { throw r; } catch (e) { return e.text(); }',
      ],
      ['if (200 === r.status) return; return r;', 'if (204 === r.status) return; return r;'],
      ['if (null !== r.body) return; return r;', 'if (null === r.body) return; return r;'],
      ['if (r.bodyUsed === true) return r;', 'if (r.bodyUsed === false) return r;'],
      [
        'if (flag && r.ok) return r;',
        'if (flag && r.ok) await r.text(); if (!(flag && r.ok)) return r;',
      ],
      [
        'if (r.status === 200) await r.text(); if (r.status !== 201) return r;',
        'if (r.status === 200) await r.text(); if (r.status !== 200) return r;',
      ],
      [
        'if (r.status >= 400) await r.text(); if (r.status < 399) return r;',
        'if (r.status >= 400) await r.text(); if (400 > r.status) return r;',
      ],
      [
        'switch (r.status) { case 403: case 304: return null; default: return r; }',
        'switch (r.status) { case 204: case 304: return null; default: return r; }',
      ],
      [
        'switch (r.ok) { case true: return r; }',
        'switch (r.ok) { case true: return r; case false: return r.text(); }',
      ],
      [
        'try { return r; } finally { if (flag) throw failure; }',
        'try { return r; } finally { if (flag) { await r.body?.cancel(); throw failure; } }',
      ],
      [
        'try { return r; } finally { if (flag) return null; }',
        'try { return r.text(); } finally { if (flag) return null; }',
      ],
      [
        'const read = () => r.text(); if (flag) return read(); return r.status;',
        'const read = () => r.text(); if (flag) return read(); return r;',
      ],
      [
        'function read() { return r.text(); }',
        'function read() { return r.text(); } return read();',
      ],
      ['return (() => r.ok ? r.text() : 0)();', 'return (() => r.ok ? r.text() : r.json())();'],
    ].map((pair) => pair.map((body) => `const r = await fetch(url); ${body}`)),
  );
});

test('tracks fulfillment values through handlers and static promise collections', (t) => {
  checkOwnershipPairs(t, [
    ['fetch(url).then(null, onError);', 'return fetch(url).then(null, onError);'],
    ['fetch(url).then(undefined, onError);', 'fetch(url).then(r => r.text(), onError);'],
    [
      'return fetch(url).then(r => r).then(x => x.url);',
      'return fetch(url).then(r => r).then(x => x.text());',
    ],
    [
      'return fetch(url).then(r => r.body).then(b => b?.locked);',
      'return fetch(url).then(r => r.body).then(b => b?.cancel());',
    ],
    [
      'function inspect(x) { return x.ok; } return fetch(url).then(inspect);',
      'function parse(x) { return x.json(); } return fetch(url).then(parse);',
    ],
    [
      'const r = await Promise.resolve(fetch(url)); return r.status;',
      'const r = await Promise.resolve(fetch(url)); return r;',
    ],
    [
      'const [a,b] = await Promise.all([fetch(url),fetch(other)]); await a.text(); return b.status;',
      'const [a,b] = await Promise.all([fetch(url),fetch(other)]); await a.text(); return b;',
    ],
    [
      'const [item] = await Promise.allSettled([fetch(url)]); if (item.status === "fulfilled") return item.value.url;',
      'const [item] = await Promise.allSettled([fetch(url)]); if (item.status === "fulfilled") return item.value.text();',
    ],
    [
      'const rs = await Promise.all([url].map(x => fetch(x))); return rs.map(r => r.ok);',
      'const rs = await Promise.all([url].map(x => fetch(x))); return rs.map(r => r.text());',
    ],
    ['ctx.waitUntil(fetch(url));', 'ctx.waitUntil(fetch(url).then(r => r.body?.cancel()));'],
  ]);
});

test('follows local aliases without counting metadata as a transfer', (t) => {
  checkOwnershipPairs(t, [
    [
      'async function load() { let r; r = await fetch(url); return r.status; } return load();',
      'let r; async function load() { r = await fetch(url); } await load(); return r;',
    ],
    [
      'const r = await fetch(url); const get = () => r; return get().status;',
      'const r = await fetch(url); const get = () => r; return get().text();',
    ],
    [
      'const rs = await Promise.all([fetch(url)]); for (const r of rs) log(r.status);',
      'const rs = await Promise.all([fetch(url)]); for (const r of rs) await r.text();',
    ],
    ['let r; r = await fetch(url); log(r.ok);', 'let r; r = await fetch(url); return r.text();'],
    [
      'let r = await fetch(url); r = other; return r.text();',
      'let r = await fetch(url); await r.text(); r = other; return r.text();',
    ],
    [
      'const box = { data: await fetch(url) }; return box.data.status;',
      'const box = { data: await fetch(url) }; return box.data.text();',
    ],
    [
      'const pass = x => x; return pass(await fetch(url)).headers;',
      'const pass = x => x; return pass(await fetch(url)).json();',
    ],
    [
      'const read = x => x.headers.get("age"); return read(await fetch(url));',
      'const read = x => x.bytes(); return read(await fetch(url));',
    ],
    [
      'let {status = 0} = await fetch(url); status++;',
      'const {body = null} = await fetch(url); await body?.cancel();',
    ],
    ['console.log(await fetch(url));', 'console.log(await (await fetch(url)).text());'],
    [
      'return Response.json(await fetch(url));',
      'return Response.json(await (await fetch(url)).json());',
    ],
    [
      'const r = await fetch(url); return Response.json({ ok: r.ok }, r);',
      'const r = await fetch(url); await r.text(); return Response.json({ ok: r.ok }, r);',
    ],
    [
      'const r = await fetch(url); return JSON.stringify(r.body);',
      'const r = await fetch(url); return JSON.stringify(await r.text());',
    ],
  ]);
});

test('tracks stream wrappers, iterators and the status of a possible body', (t) => {
  checkOwnershipPairs(
    t,
    [
      [
        'const Reply = Response; return new Reply(null, r);',
        'return new globalThis.Response(r.body, r);',
      ],
      [
        'const copy = new Response(r.body, r); return copy.status;',
        'const copy = new Response(r.body, r); return copy.text();',
      ],
      [
        'const reader = r.body.getReader(); reader.releaseLock();',
        'const reader = r.body.getReader(); await reader.cancel();',
      ],
      ['return r.body && r.status;', 'return r.body && r.text();'],
      ['r.body.values();', 'for await (const chunk of r.body.values()) { return chunk; }'],
      [
        'r.body[Symbol.asyncIterator]();',
        'for await (const chunk of r.body[Symbol.asyncIterator]()) { log(chunk); }',
      ],
      [
        'for await (const chunk of r.body.values({ preventCancel: true })) { return chunk; }',
        'for await (const chunk of r.body.values({ preventCancel: true })) { log(chunk); }',
      ],
      [
        'if ([204, 400].includes(r.status)) return; return r;',
        'if ([204, 304].includes(r.status)) return; return r;',
      ],
      [
        'const status = 301; if (r.status === status) return; return r;',
        'const status = 304; if (r.status === status) return; return r;',
      ],
    ].map((pair) => pair.map((body) => `const r = await fetch(url); ${body}`)),
  );
});

test('distinguishes global and Worker fetch aliases from local values', (t) => {
  checkOwnershipPairs(t, [
    [
      'let send = fetch; await send(url);',
      'let send = fetch; send = async () => new Response(); await send(url);',
    ],
    [
      'const { fetch: send } = globalThis; await send(url);',
      'const globalThis = { fetch: String }; const { fetch: send } = globalThis; await send(url);',
    ],
    [
      'type fetch = Response; const r: fetch = await fetch(url); return r.url;',
      'async function local(fetch) { { type fetch = Response; await fetch(url); } } await local(String);',
    ],
    [
      'const bindings = env; const { AUTH: auth } = bindings; await auth.fetch(url);',
      'const { AUTH: auth } = env; return (await auth.fetch(url)).text();',
    ],
    [
      'const svc = this.env.AUDIT; await svc.fetch(url);',
      'const svc = this.env.AUDIT; await svc.fetch(url, {method: "HEAD"});',
    ],
    [
      'const Reply = globalThis.Response; const r = await fetch(url); return new Reply(null, r);',
      'const Reply = globalThis.Response; const r = await fetch(url); return new Reply(r.body, r);',
    ],
    [
      'const key = "clone" as const; return (await fetch(url))[key]().text();',
      'const key = "text" as const; return (await fetch(url))[key]();',
    ],
  ]);
});

test('uses only definite method assignments before fetch', (t) => {
  checkOwnershipPairs(t, [
    [
      'const init = {method: "HEAD"}; init.method = "GET"; return (await fetch(url, init)).status;',
      'const init = {method: "GET"}; init.method = "HEAD"; return (await fetch(url, init)).status;',
    ],
    [
      'const init = {method: "HEAD"}; if (flag) init.method = "GET"; await fetch(url, init);',
      'const init = {method: "HEAD"}; await fetch(url, init); init.method = "GET";',
    ],
    [
      'const init = {method: "GET"}; if (flag) init.method = "HEAD"; await fetch(url, init);',
      'const init = {method: "GET"}; init.method = "HEAD"; await fetch(url, init); init.method = "GET";',
    ],
  ]);
});

test('inherits HEAD through requests and clones unless overridden', (t) => {
  checkOwnershipPairs(t, [
    [
      'const req = new Request(url, {method: "HEAD"}); await fetch(req, {method: "GET"});',
      'const req = new Request(url, {method: "HEAD"}); await fetch(req, {headers: {accept: "*/*"}});',
    ],
    [
      'const Req = globalThis.Request; await fetch(new Req(url, {method: "GET"}).clone());',
      'const Req = globalThis.Request; await fetch(new Req(url, {method: "head"}).clone());',
    ],
    [
      'const init = {method: "HEAD"}; await fetch(url, {...init, method: "GET"});',
      'const init = {method: "HEAD"}; await fetch(url, {...init, redirect: "manual"});',
    ],
    [
      'await fetch(url, {method: "HEAD", ...env.options});',
      'await fetch(url, {...env.options, method: "HEAD"});',
    ],
    [
      'await globalThis[`fetch`](url, {[`method`]: `GET`});',
      'await globalThis[`fetch`](url, {[`method`]: `HEAD`});',
    ],
  ]);
});

test('distinguishes a conditional acquisition from a conditional use of an existing response', (t) => {
  checkOwnershipPairs(t, [
    [
      'const r = flag ? await fetch(url) : null; return r?.status;',
      'const r = flag ? await fetch(url) : null; return r?.text();',
    ],
    [
      'const r = flag && await fetch(url); return r && r.ok;',
      'const r = flag && await fetch(url); return r && r.text();',
    ],
    [
      'const r = await fetch(url); return (flag ? r : r).status;',
      'const r = await fetch(url); return (flag ? r : r).text();',
    ],
    [
      'const r = await fetch(url); return (flag ? r : other).text();',
      'const r = await fetch(url); const alias = r; return (flag ? r : alias).text();',
    ],
    [
      'const r = flag ? await fetch(url) : other; return r.status;',
      'const r = flag ? await fetch(url) : other; return r.text();',
    ],
    ['this.ctx.waitUntil(fetch(url));', 'this.ctx.waitUntil(fetch(url).then(r => r.text()));'],
  ]);
});

test('resolves late and shadowed fetch aliases in their own lexical scopes', (t) => {
  checkOwnershipPairs(t, [
    [
      'const run = async () => (await send(url)).status; const send = fetch; return run();',
      'const run = async () => (await send(url)).status; const send = client.fetch; return run();',
    ],
    [
      'const key = "fetch"; const { [key]: get } = globalThis; await get!(url);',
      'const key = "read"; const { [key]: get } = globalThis; await get!(url);',
    ],
    [
      String.raw`const s\u0065nd = globalThis.f\u0065tch; await (send as typeof fetch)(url);`,
      String.raw`const s\u0065nd = other.f\u0065tch; await (send as typeof fetch)(url);`,
    ],
    [
      'const send = fetch; { const send = other; await send(url); } await send(url);',
      'const send = fetch; await (await send(url)).text(); { const send = other; await send(url); }',
    ],
    [
      'const init = { method: "HEAD" }; await fetch(url, init); init.method = "GET"; await fetch(url, init);',
      'const init = { method: "GET" }; await (await fetch(url, init)).json(); init.method = "HEAD"; await fetch(url, init);',
    ],
  ]);
});

test('keeps reachability, deferred calls and finalizers independent between fetches', (t) => {
  const first = 'const a = await fetch(url); await a.text();';
  checkOwnershipPairs(
    t,
    [
      [
        'if (flag) return; const r = await fetch(url); if (flag) return r;',
        'if (flag) return; const r = await fetch(url); if (!flag) return r;',
      ],
      [
        'if (flag) return; await fetch(url);',
        'if (flag) return; if (!flag) return; await fetch(url);',
      ],
      [
        'try { return fetch(url); } finally { if (flag) return null; }',
        'try { return fetch(url); } finally { log(flag); }',
      ],
      [
        'const r = await fetch(url); const read = () => r.json(); if (flag) return read();',
        'const r = await fetch(url); const read = () => r.json(); log(flag); return read();',
      ],
      [
        'const r = await fetch(url); const stream = r.body.values({preventCancel:true}); for await (const x of stream) break;',
        'const r = await fetch(url); const stream = r.body.values({preventCancel:true}); for await (const x of stream) log(x);',
      ],
    ].map((pair) => pair.map((body) => first + body)),
  );
  checkOwnershipPairs(t, [
    [
      'function read() { return later.json(); } ' +
        first +
        ' const later = await fetch(url); if (flag) return read();',
      'function read() { return later.json(); } ' +
        first +
        ' const later = await fetch(url); return read();',
    ],
  ]);
});
