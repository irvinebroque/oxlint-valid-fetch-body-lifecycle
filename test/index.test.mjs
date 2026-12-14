import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin, { rule } from '../src/index.mjs';

const root = resolve(import.meta.dirname, '..');
const oxlintBin =
  process.env.OXLINT_BIN ??
  (existsSync(join(root, 'node_modules/.bin/oxlint'))
    ? join(root, 'node_modules/.bin/oxlint')
    : 'oxlint');

function lintCases(t, cases) {
  const dir = mkdtempSync(join(tmpdir(), 'oxlint-valid-fetch-body-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, '.oxlintrc.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      categories: { correctness: 'off' },
      jsPlugins: [join(root, 'src/index.mjs')],
      rules: {
        'oxlint-valid-fetch-body-lifecycle/valid-fetch-body-lifecycle': 'error',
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
    assert.equal(diag.code, 'oxlint-valid-fetch-body-lifecycle(valid-fetch-body-lifecycle)');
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
