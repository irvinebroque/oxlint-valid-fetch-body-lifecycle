# oxlint-valid-fetch-body-lifecycle

Oxlint JS plugin with two independently configurable rules:

- `valid-fetch-body-lifecycle` prevents double consumption of Fetch `Request`/`Response` bodies, cloning an already-consumed body, and leaving a fresh body clone unowned across an unrelated `await`.
- `no-unconsumed-fetch-body` checks that the original response body from an outbound `fetch` is read, canceled, or handed off on every path.

## The Problem

Fetch `Request` and `Response` bodies are single-use `ReadableStream` instances. Violating their lifecycle rules causes silent resource leaks or runtime crashes that type checkers do not catch:

1. **Double body consumption**: Calling `text()`, `json()`, `arrayBuffer()`, `bytes()`, `blob()`, or `formData()` more than once on the same `Request` or `Response` — whether directly, through an alias, or via a helper function — throws `TypeError: Body is unusable` (or `Body has already been used`) in production.
2. **Cloning after a read**: Calling `.clone()` after the body has already been read fails with the same `TypeError` because the underlying stream is already disturbed or locked.
3. **Unowned body clones across `await`**: Calling `.clone()` tees the underlying `ReadableStream` into two branches backed by a shared internal buffer. If a fresh clone sits unused across an unrelated `await` that rejects, neither caller nor callee cancels or drains that branch — buffering memory, pinning sockets open, and triggering stalled-body warnings or connection-pool exhaustion in runtimes like Cloudflare Workers, Node/Undici, and Deno.
4. **Abandoned fetch responses**: Reading `ok`, `status`, or `headers` does not consume the response body. An ignored fetch or an early return on an HTTP error can leave the stream open even if the success path reads it.

## Problematic Code

### Consuming a body twice (directly, via an alias, or through a helper)

```ts
async function handleResponse(response: Response) {
  const alias = response;
  const data = await alias.json();
  const raw = await response.text(); // Error: body already consumed
  return { data, raw };
}

function decode(res: Response) {
  return res.json();
}

async function inspect(response: Response) {
  await decode(response);
  return response.text(); // Error: body already consumed via decode()
}
```

### Cloning a body after reading it

```ts
async function fetchAndArchive(url: string) {
  const response = await fetch(url);
  const payload = await response.arrayBuffer();
  const copy = response.clone(); // Error: body already consumed
  return { payload, copy };
}
```

### Conditional read falling through to a second read

```ts
async function parse(data: BodyInit, debug: boolean) {
  const response = new Response(data);
  if (debug) {
    await response.text();
  }
  return response.json(); // Error: body may already be consumed on this path
}
```

### Leaving a fresh body clone unowned across an unrelated `await`

```ts
async function uploadWithAudit(req: Request) {
  const copy = req.clone(); // Error: unowned if upload(req) rejects
  await upload(req);
  await recordAuditLog(copy);
}

async function checkAndSave(res: Response) {
  const copy = res.clone(); // Error: reading metadata (.status) does not take ownership
  console.log(copy.status);
  await saveMetadata(res);
  return copy;
}
```

### Ignoring a response or abandoning it on an error path

```ts
async function load(url: string) {
  const res = await fetch(url); // Error: the throw below leaves this body unclaimed
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function check(url: string) {
  await fetch(url); // Error: awaiting the response is not enough
  return (await fetch(url)).status; // Error: metadata only
}
```

## Safe Alternatives

### Reuse the decoded value or clone before the first read

```ts
async function fetchAndArchive(url: string) {
  const response = await fetch(url);
  const copy = response.clone();
  const [payload, text] = await Promise.all([response.arrayBuffer(), copy.text()]);
  return { payload, text };
}
```

### Keep reads on mutually exclusive paths

```ts
async function parse(response: Response, format: 'json' | 'text') {
  if (format === 'json') {
    return response.json();
  }
  return response.text();
}
```

### Hand off clones before awaiting, or cancel/dispose in `finally`

```ts
async function uploadWithAudit(req: Request) {
  const copy = req.clone();
  try {
    await upload(req);
    await recordAuditLog(copy);
  } finally {
    void copy.body?.cancel().catch(() => {});
  }
}

async function cacheWhileReading(res: Response, cache: Cache, key: Request) {
  const copy = res.clone();
  const cached = cache.put(key, copy); // Handed off synchronously before awaiting
  const body = await res.text();
  await cached;
  return body;
}
```

### Read, cancel, or transfer the original fetch response

```ts
async function load(url: string) {
  const res = await fetch(url);
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

async function proxy(url: string, env: Env) {
  const res = await env.MY_SERVICE.fetch(url);
  return new Response(res.body, res); // Or simply return res
}

async function check(url: string) {
  return (await fetch(url, { method: 'HEAD' })).status;
}
```

### What `no-unconsumed-fetch-body` tracks

- **Which calls?** Global `fetch` (also `globalThis.fetch`, `self.fetch`, and `window.fetch`), and Workers-style `env.NAME.fetch` or `this.env.NAME.fetch`. Stable aliases and destructured bindings are supported. Shadowed globals and arbitrary `client.fetch()` methods are ignored. The `env` convention is a syntax heuristic, not a type check.
- **When is there a body?** A statically visible `HEAD` method, including one inherited from a `Request`, is exempt unless overridden. A direct assignment to a local options object’s `method` before `fetch` can override its initializer; a conditional write cannot establish `HEAD`. The rule recognizes body-presence guards and null-body statuses (101, 204, 205, 304). It checks explicit branches, fallthrough, `return`, `throw`, and `finally`. A `finally` that replaces a return can prevent the caller from receiving the response.
- **Who owns it?** The rule follows simple local aliases, object fields, array positions, `.then()` handlers, local helpers, and static inputs to `Promise.resolve`, `Promise.all`, and `Promise.allSettled`. Logging, JSON serialization, passing the response as `ResponseInit`, and `ctx.waitUntil(fetch(url))` do not consume a body. Reading a clone does **not** consume the original.
- **What counts?** Calling `text`, `json`, `arrayBuffer`, `bytes`, `blob`, or `formData`; canceling; reading, iterating, or piping the stream; or transferring ownership. A new `Response` wrapping the same stream must itself be read or handed off. An async iterator normally cancels on early exit, but not with `preventCancel: true`.

This is a local check, not proof that a stream drains. Returning a resource, throwing a response to an outer handler, or passing it to an opaque consumer can transfer ownership. The rule doesn't verify external callbacks, dynamic property writes, every loop iteration, implicit exceptions, or rejected promises. It bounds guard alternatives and local helper analysis, so complex control flow, indirect service bindings, and dynamic request methods can still lead to missed or unnecessary reports.

## Usage

Install the plugin alongside `oxlint`:

```sh
npm install --save-dev oxlint oxlint-valid-fetch-body-lifecycle
```

Add either or both rules to your `.oxlintrc.json`. The new rule is opt-in: keeping just `valid-fetch-body-lifecycle` preserves the previous behavior.

```json
{
  "jsPlugins": ["oxlint-valid-fetch-body-lifecycle"],
  "rules": {
    "oxlint-valid-fetch-body-lifecycle/valid-fetch-body-lifecycle": "error",
    "oxlint-valid-fetch-body-lifecycle/no-unconsumed-fetch-body": "error"
  }
}
```

You can also import the rules programmatically to compose them into a custom plugin:

```js
import { rule, noUnconsumedFetchBody } from 'oxlint-valid-fetch-body-lifecycle';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'valid-fetch-body-lifecycle': rule,
    'no-unconsumed-fetch-body': noUnconsumedFetchBody,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
