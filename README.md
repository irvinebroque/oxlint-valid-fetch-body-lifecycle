# oxlint-valid-fetch-body-lifecycle

Oxlint JS plugin that prevents double consumption of Fetch `Request`/`Response` bodies, cloning an already-consumed body, and leaving a fresh body clone unowned across an unrelated `await`.

## The Problem

Fetch `Request` and `Response` bodies are single-use `ReadableStream` instances. Violating their lifecycle rules causes silent resource leaks or runtime crashes that type checkers do not catch:

1. **Double body consumption**: Calling `text()`, `json()`, `arrayBuffer()`, `bytes()`, `blob()`, or `formData()` more than once on the same `Request` or `Response` — whether directly, through an alias, or via a helper function — throws `TypeError: Body is unusable` (or `Body has already been used`) in production.
2. **Cloning after a read**: Calling `.clone()` after the body has already been read fails with the same `TypeError` because the underlying stream is already disturbed or locked.
3. **Unowned body clones across `await`**: Calling `.clone()` tees the underlying `ReadableStream` into two branches backed by a shared internal buffer. If a fresh clone sits unused across an unrelated `await` that rejects, neither caller nor callee cancels or drains that branch — buffering memory, pinning sockets open, and triggering stalled-body warnings or connection-pool exhaustion in runtimes like Cloudflare Workers, Node/Undici, and Deno.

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

## Usage

Install the plugin alongside `oxlint`:

```sh
npm install --save-dev oxlint oxlint-valid-fetch-body-lifecycle
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-valid-fetch-body-lifecycle"],
  "rules": {
    "oxlint-valid-fetch-body-lifecycle/valid-fetch-body-lifecycle": "error"
  }
}
```

You can also import the standalone rule programmatically to compose it into a custom plugin:

```js
import { rule } from 'oxlint-valid-fetch-body-lifecycle';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'valid-fetch-body-lifecycle': rule,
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
