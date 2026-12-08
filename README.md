# logixo-pro

[![npm version](https://img.shields.io/npm/v/logixo-pro.svg)](https://www.npmjs.com/package/logixo-pro)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**logixo-pro** is a zero-dependency structured logger for Node.js 18 and later. It writes newline-delimited JSON by default, with optional readable terminal output, structured fields, redaction, child loggers, async context, and file or custom-stream destinations.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Log levels](#log-levels)
- [Logging arguments and errors](#logging-arguments-and-errors)
- [Configuration](#configuration)
- [Structured fields](#structured-fields)
- [Child loggers and async context](#child-loggers-and-async-context)
- [Destinations and output](#destinations-and-output)
- [HTTP middleware](#http-middleware)
- [TypeScript](#typescript)
- [Benchmark](#benchmark)

## Install

```sh
npm install logixo-pro
```

Requires Node.js 18 or later. The package supports ESM imports and CommonJS `require`, and includes TypeScript declarations.

## Quick start

```js
import createLogger from 'logixo-pro';
```

Create and use a logger:

```js
const logger = createLogger({
  level: 'info',
  base: { service: 'orders' },
  redact: ['password', 'headers.authorization'],
});

logger.info({ userId: 1 }, 'logged in');
logger.warn('inventory is low', { sku: 'ABC-123', quantity: 2 });
logger.error(new Error('payment failed'), { orderId: 42 });
```

CommonJS is also supported:

```js
const createLogger = require('logixo-pro');
```

By default, logixo-pro writes one JSON record per line to stdout. In an interactive stdout terminal, it uses readable output unless `NODE_ENV=production`. Set `pretty` to choose explicitly.

```json
{"level":"info","time":1730000000000,"msg":"logged in","service":"orders","userId":1}
{"level":"warn","time":1730000000001,"msg":"inventory is low","service":"orders","sku":"ABC-123","quantity":2}
```

Each JSON record has `level`, `time` (Unix time in milliseconds), and `msg` fields, followed by any structured fields.

## Log levels

Available levels, from least severe to most severe:

```text
trace < debug < info < warn < error < fatal
```

`level` sets the minimum severity emitted. The default is `info`; `silent` disables all log methods.

```js
const logger = createLogger({ level: 'warn' });

logger.info('not emitted');
logger.warn('emitted');

logger.level = 'debug'; // change the threshold at runtime
logger.debug('also emitted');

logger.level = 'silent';
logger.isLevelEnabled('info'); // false
```

Unknown levels throw an error. `isLevelEnabled(level)` can be used to check whether a level is enabled.

## Logging arguments and errors

Pass structured fields before or after a message:

```js
logger.info({ userId: 1 }, 'logged in');
logger.info('logged in', { userId: 1 });
```

Messages support Node.js `util.format` placeholders:

```js
logger.info('user %s logged in', 'abdul');
logger.info('price: %d', 25);
logger.info('request details: %o', { method: 'GET' });
```

Objects passed as the first argument are treated as fields. Arrays are stored in `items`; other primitive values are stored in `value`. Objects with a `toJSON()` method are serialized through that method.

Pass an `Error` to include it under `err`:

```js
logger.error(new Error('request failed'), { requestId: 'r1' });
```

Errors include their `type`, `message`, `stack`, `cause` (when present), and enumerable properties. Error causes are serialized as part of the error.

## Configuration

```js
const logger = createLogger({
  level: 'info',
  base: { app: 'checkout' },
  redact: ['password', 'headers.authorization'],
  serializers: {
    req: (req) => ({ method: req.method, url: req.url }),
  },
  pretty: false,
  sync: true,
});
```

| Option | Type | Default | Description |
|---|---|---|---|
| `level` | `string` | `'info'` | Minimum level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `silent`. |
| `base` | `object` | `{}` | Fields included in every record. |
| `redact` | `string[]` | `[]` | Field names or exact dot paths whose values are replaced with `[REDACTED]`. |
| `serializers` | `object` | `{}` | Functions that transform fields by name before serialization. |
| `pretty` | `boolean` | Automatic | `true` forces readable output; `false` forces JSON. By default, readable output is used only for an interactive stdout terminal outside production. |
| `formatter` | `(record) => string` | — | Formats a parsed record into one output line. Takes precedence over `pretty`. |
| `file` | `string` | — | Append output to this file instead of stdout. |
| `destination` | `object` | stdout | Custom destination with `write(text)` and optional `flush()`. |
| `streams` | `array` | — | Multiple destinations, each optionally filtered with `{ level, destination }`. When set, this option takes precedence over `file` and `destination`. |
| `sync` | `boolean` | `false` | Write immediately instead of buffering when using the built-in stdout or file destination. |

### Redaction

Redaction applies to structured fields, including nested objects and child bindings. Matching is case-insensitive:

```js
createLogger({ redact: ['password'] }); // redact any field named password
createLogger({ redact: ['headers.authorization'] }); // redact this exact path
```

Values written directly into a message string cannot be detected or redacted. Avoid putting secrets in message text.

### Serializers

Serializers transform fields with matching names. logixo-pro includes default serializers for `req` and `res`; you can override them:

```js
const logger = createLogger({
  serializers: {
    req: (req) => ({
      method: req.method,
      url: String(req.url).split('?')[0],
    }),
  },
});

logger.info({ req: { method: 'POST', url: '/checkout?draft=true' } }, 'checkout');
```

The default request serializer keeps the method and removes the query string from the URL. The default response serializer keeps `statusCode`.

## Structured fields

Use `base` for application-wide fields, child loggers or async context for scoped fields, and per-call fields for event-specific data. Per-call fields take precedence over context fields, which take precedence over child bindings and base fields.

`level`, `time`, and `msg` are reserved record fields. The logger supplies these values; values with those names in structured fields are not preserved. If fields at different scopes have the same ordinary key, the more specific scope wins.

## Child loggers and async context

Child loggers add bindings to every record they produce:

```js
const requestLogger = logger.child({
  component: 'checkout',
  requestId: 'req-123',
});

requestLogger.warn('retrying');
```

A child can set its own level without changing its parent:

```js
const debugLogger = logger.child({ component: 'worker' }, { level: 'debug' });
```

Use `withContext(fields, callback)` to include fields in log calls made inside a callback and its asynchronous work:

```js
await logger.withContext({ requestId: 'req-123' }, async () => {
  await loadUser();
  logger.info('user loaded');
});
```

## Destinations and output

### Files

The `file` option appends to the specified path. Close the logger when it is no longer needed; this flushes pending output and closes the file descriptor opened by logixo-pro:

```js
const logger = createLogger({ file: './logs/app.log' });

logger.info('service started');
logger.close();
```

### Custom destination

Provide a destination with a `write(text)` method. `flush()` is optional:

```js
const destination = {
  write(text) {
    sendToCollector(text);
  },
  flush() {
    // Flush collector-side buffers if needed.
  },
};

const logger = createLogger({ destination });
logger.info('sent to the collector');
logger.flush();
```

### Multiple streams

Each stream can set a minimum level. Its default level is `trace`:

```js
const logger = createLogger({
  streams: [
    { destination: process.stdout },
    { level: 'error', destination: process.stderr },
  ],
});

logger.info('written to stdout');
logger.error('written to both destinations');
```

### Buffering and shutdown

The built-in stdout and file destinations buffer briefly and write on the next event-loop turn. `flush()` writes pending output immediately. `fatal` records flush automatically.

logixo-pro also flushes built-in destinations when the process exits, including an exit following an uncaught exception, and on `SIGINT`, `SIGTERM`, and `SIGHUP`. `close()` closes only a file opened using the `file` option; it does not close stdout or caller-provided destinations.

`sync: true` disables buffering for the built-in stdout and file destinations. Writes are blocking and use no worker threads, so a slow disk or pipe can slow the application. Synchronous writes may be useful when durability is more important than throughput, but cannot protect against power loss or abrupt termination such as `SIGKILL`.

## HTTP middleware

`createLogger.httpLogger(logger)` returns middleware for Express-compatible frameworks:

```js
import express from 'express';
import createLogger from 'logixo-pro';

const app = express();
const logger = createLogger({ base: { service: 'orders' } });

app.use(createLogger.httpLogger(logger));

app.get('/health', (req, res) => {
  req.log.info({ active: true }, 'health check');
  res.send('ok');
});
```

The middleware uses the incoming `x-request-id` header or generates a UUID, sets the response `x-request-id`, and attaches a child logger as `req.log`. It emits one completion record when the response finishes or closes, with `method`, query-free `path`, `status`, `ms`, and `aborted` fields. The record uses `error` for 5xx responses, `warn` for 4xx responses or aborted responses, and `info` otherwise.

## TypeScript

The package includes declarations in `index.d.ts` and supports ESM imports:

```ts
import createLogger from 'logixo-pro';

const logger = createLogger({ level: 'debug' });
logger.info({ userId: 1 }, 'user loaded');
```

## Benchmark

From the project checkout, run the benchmark with:

```sh
npm run bench
```

The script measures logixo-pro logging to the operating system's null device and reports the median throughput in logs per second across five measured rounds, after a warm-up round. Results vary by machine, operating system, and Node.js version, so use them as a local comparison rather than a guaranteed performance figure.

To compare with Pino, install it temporarily and run the benchmark again:

```sh
npm install --no-save pino
npm run bench
```

When Pino is available, the results include both synchronous and asynchronous Pino runs.
#   l o g i x o - p r o  
 