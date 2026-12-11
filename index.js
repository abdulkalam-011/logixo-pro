'use strict';
const fs = require('node:fs');
const { format } = require('node:util');
const { AsyncLocalStorage } = require('node:async_hooks');

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
const COLORS = { trace: 90, debug: 36, info: 32, warn: 33, error: 31, fatal: 35 };
const RESERVED = ['level', 'time', 'msg'];
const CENSOR = '[REDACTED]';
const BUFFER_LIMIT = 4096;
const noop = () => {};

/* ---------- buffered output with flush on exit ---------- */

const open = new Set();
let hooked = false;

function writeAll(fd, text) {
  const buf = Buffer.from(text);
  let offset = 0;
  while (offset < buf.length) {
    try {
      offset += fs.writeSync(fd, buf, offset);
    } catch (err) {
      if (err.code !== 'EAGAIN') return; // logging must never crash the app
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

function flushAll() {
  for (const dest of open) dest.flush();
}

function hookProcess() {
  if (hooked) return;
  hooked = true;
  process.on('exit', flushAll); // also runs after an uncaught exception
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const handler = () => {
      flushAll();
      process.removeListener(signal, handler);
      // keep the normal "signal kills the process" behaviour
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.on(signal, handler);
  }
}

function fdDestination(fd, sync, owned) {
  let buffer = '';
  let scheduled = false;
  let closed = false;
  const dest = {
    isTTY: fd === 1 && Boolean(process.stdout.isTTY),
    write(text) {
      if (closed) return;
      if (sync) return writeAll(fd, text);
      buffer += text;
      if (buffer.length >= BUFFER_LIMIT) dest.flush();
      else if (!scheduled) {
        scheduled = true;
        setImmediate(dest.flush);
      }
    },
    flush() {
      scheduled = false;
      if (!buffer) return;
      const text = buffer;
      buffer = '';
      writeAll(fd, text);
    },
    close() {
      if (closed) return;
      dest.flush();
      closed = true;
      open.delete(dest);
      if (owned) fs.closeSync(fd);
    },
  };
  open.add(dest);
  hookProcess();
  return dest;
}

/* ---------- serialization ---------- */

function serializeError(err) {
  const out = { ...err, type: err.name, message: err.message, stack: err.stack };
  if (err.cause !== undefined) out.cause = err.cause;
  return out;
}

const stripQuery = (url) => String(url).split('?')[0];

const defaultSerializers = {
  req: (r) => (r && r.method && r.url ? { method: r.method, url: stripQuery(r.url) } : r),
  res: (r) => (r && typeof r.statusCode === 'number' ? { statusCode: r.statusCode } : r),
};

// Redacts by key name ("password") or exact path ("headers.authorization").
function safeStringify(object, keys, paths) {
  const stack = [];
  return JSON.stringify(object, function (key, value) {
    while (stack.length && stack[stack.length - 1].out !== this) stack.pop();
    const parent = stack[stack.length - 1];
    const path = parent && parent.path ? `${parent.path}.${key}` : key;
    if (key && (keys.has(key.toLowerCase()) || paths.has(path.toLowerCase()))) return CENSOR;
    if (typeof value === 'bigint') return value.toString();
    if (value === null || typeof value !== 'object') return value;
    if (stack.some((s) => s.source === value)) return '[Circular]';
    const out = value instanceof Error ? serializeError(value) : value;
    stack.push({ source: value, out, path });
    return out;
  });
}

// Log fields must be a plain object: honour toJSON, and wrap arrays and other values.
function toFields(value) {
  const plain = typeof value?.toJSON === 'function' ? value.toJSON() : value;
  if (Array.isArray(plain)) return { items: plain };
  if (plain === null || typeof plain !== 'object') return { value: plain };
  return plain;
}

const pad = (n) => String(n).padStart(2, '0');

// Terminals get the time only; files also get the date so lines from different days stay clear.
function prettyTime(time, withDate) {
  const d = new Date(time);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}` : clock;
}

function prettyFormat(record, color) {
  const { level, time, msg, err, ...rest } = record;
  let label = level.toUpperCase().padEnd(5);
  if (color) label = `\x1b[${COLORS[level]}m${label}\x1b[0m`;
  let text = `${prettyTime(time, !color)} ${label} ${msg}`;
  if (Object.keys(rest).length) text += ' ' + JSON.stringify(rest);
  if (err) text += '\n' + (err.stack || JSON.stringify(err));
  return text;
}

/* ---------- logger ---------- */

function createLogger(options = {}) {
  const {
    level = 'info',
    base = {},
    redact = [],
    serializers = {},
    formatter,
    file,
    destination,
    streams,
    sync = false,
  } = options;

  const allSerializers = { ...defaultSerializers, ...serializers };
  const keys = new Set();
  const paths = new Set();
  for (const item of redact) (item.includes('.') ? paths : keys).add(item.toLowerCase());
  const hasRedact = redact.length > 0;
  const context = new AsyncLocalStorage();
  const check = (name) => {
    if (name !== 'silent' && !Object.hasOwn(LEVELS, name)) throw new Error(`Unknown log level: ${name}`);
    return name;
  };

  let owned = null;
  let outputs;
  if (streams) {
    outputs = streams.map((s) => ({ min: LEVELS[check(s.level || 'trace')], dest: s.destination }));
  } else {
    if (destination) owned = null;
    else owned = fdDestination(file ? fs.openSync(file, 'a') : 1, sync, Boolean(file));
    outputs = [{ min: 0, dest: destination || owned }];
  }

  const tty = !streams && !destination && !file && Boolean(process.stdout.isTTY);
  const pretty = options.pretty ?? (tty && process.env.NODE_ENV !== 'production');

  // Fast path: flat primitive values need no custom replacer.
  const isFlat = (data) => {
    for (const key in data) {
      const v = data[key];
      if (typeof v === 'bigint' || (v !== null && typeof v === 'object')) return false;
      if (allSerializers[key]) return false;
    }
    return true;
  };

  function build(bindings, initialLevel) {
    let current;
    const logger = {};

    function toLine(name, data, msg) {
      const store = context.getStore();
      const time = Date.now();
      if (!hasRedact && !store && isFlat(bindings) && (!data || isFlat(data))) {
        let clash = false;
        if (data) {
          for (const key in data) {
            if (RESERVED.includes(key) || Object.hasOwn(bindings, key)) { clash = true; break; }
          }
        }
        if (!clash) {
          let line = `{"level":"${name}","time":${time},"msg":${JSON.stringify(msg)}`;
          if (prefix) line += ',' + prefix;
          if (data) {
            const body = JSON.stringify(data);
            if (body.length > 2) line += ',' + body.slice(1, -1);
          }
          return line + '}';
        }
      }
      const merged = { ...bindings, ...store, ...data };
      for (const key in allSerializers) {
        if (merged[key] !== undefined) merged[key] = allSerializers[key](merged[key]);
      }
      for (const key of RESERVED) delete merged[key];
      return safeStringify({ level: name, time, msg, ...merged }, keys, paths);
    }

    const prefix = isFlat(bindings)
      ? JSON.stringify(Object.fromEntries(Object.entries(bindings).filter(([k]) => !RESERVED.includes(k)))).slice(1, -1)
      : '';

    function emit(name, args) {
      let data;
      let rest = args;
      const first = args[0];
      if (first instanceof Error) {
        data = { err: first };
        rest = args.slice(1);
        if (!rest.length) rest = [first.message];
      } else if (first !== null && typeof first === 'object') {
        data = first;
        rest = args.slice(1);
      } else if (args.length === 2 && args[1] !== null && typeof args[1] === 'object' && !/%[sdifjoOc]/.test(first)) {
        data = args[1] instanceof Error ? { err: args[1] } : args[1]; // message-first also works
        rest = [first];
      }

      let line;
      let pretied;
      try {
        if (data !== undefined) data = toFields(data);
        // Objects placed inside the message must be redacted too.
        if (hasRedact) {
          rest = rest.map((arg) => (arg !== null && typeof arg === 'object'
            ? JSON.parse(safeStringify(toFields(arg), keys, paths))
            : arg));
        }
        if (!rest.length && data?.msg !== undefined) rest = [data.msg];
        const msg = rest.length === 0 ? '' : rest.length === 1 ? String(rest[0]) : format(...rest);
        line = toLine(name, data, msg);
        if (formatter) pretied = formatter(JSON.parse(line));
        else if (pretty) pretied = prettyFormat(JSON.parse(line), tty);
      } catch (error) {
        line = JSON.stringify({ level: name, time: Date.now(), msg: 'log serialization failed', reason: String(error && error.message) });
      }

      const text = (pretied ?? line) + '\n';
      for (const out of outputs) {
        if (LEVELS[name] < out.min) continue;
        try { out.dest.write(text); } catch { /* a broken destination must not crash the app */ }
      }
      if (name === 'fatal') logger.flush();
    }

    function setLevel(next) {
      current = check(next);
      const min = current === 'silent' ? Infinity : LEVELS[current];
      for (const name in LEVELS) {
        logger[name] = LEVELS[name] >= min ? (...args) => emit(name, args) : noop;
      }
    }

    Object.defineProperty(logger, 'level', { get: () => current, set: setLevel, enumerable: true });
    logger.silent = noop;
    logger.isLevelEnabled = (name) => name !== 'silent' && logger[name] !== noop;
    logger.child = (extra = {}, opts = {}) => build({ ...bindings, ...extra }, opts.level || current);
    // Every log inside fn (including async work) gets these fields.
    logger.withContext = (fields, fn) => context.run({ ...context.getStore(), ...fields }, fn);
    logger.flush = () => { for (const o of outputs) o.dest.flush?.(); };
    logger.close = () => owned?.close();
    setLevel(initialLevel);
    return logger;
  }

  return build(base, level);
}

// Express middleware: request id + one line per finished (or aborted) request.
function httpLogger(logger) {
  const { randomUUID } = require('node:crypto');
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    const requestId = req.headers?.['x-request-id'] || randomUUID();
    res.setHeader?.('x-request-id', requestId);
    req.log = logger.child({ requestId });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const status = res.statusCode;
      const aborted = res.writableFinished === false;
      const name = status >= 500 ? 'error' : status >= 400 || aborted ? 'warn' : 'info';
      const ms = Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100; // 2 decimals
      req.log[name]({ method: req.method, path: stripQuery(req.originalUrl || req.url), status, ms, aborted }, 'request completed');
    };
    res.on('finish', finish);
    res.on('close', finish);
    logger.withContext({ requestId }, next);
  };
}

module.exports = createLogger;
module.exports.createLogger = createLogger;
module.exports.httpLogger = httpLogger;