const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const createLogger = require('..');

const root = path.join(__dirname, '..');
function setup(options) {
  const lines = [];
  const logger = createLogger({ ...options, destination: { write: (t) => lines.push(t) } });
  return { logger, lines, last: () => JSON.parse(lines.at(-1)) };
}

test('levels, runtime change and unknown level', () => {
  const { logger, lines } = setup({ level: 'warn' });
  logger.info('no');
  logger.level = 'info';
  logger.info('yes');
  assert.strictEqual(lines.length, 1);
  assert.throws(() => createLogger({ level: 'loud' }));
});

test('both argument orders and printf style', () => {
  const { logger, last } = setup();
  logger.info({ id: 1 }, 'a');
  assert.strictEqual(last().id, 1);
  logger.info('b', { id: 2 });
  assert.deepStrictEqual([last().msg, last().id], ['b', 2]);
  logger.info('user %s has %d', 'x', 3);
  assert.strictEqual(last().msg, 'user x has 3');
});

test('redaction by key and path, including child bindings', () => {
  const { logger, last } = setup({ redact: ['password', 'headers.authorization'] });
  logger.child({ password: 'p' }).info({ headers: { Authorization: 't' }, other: { authorization: 'keep' } }, 'x');
  assert.strictEqual(last().password, '[REDACTED]');
  assert.strictEqual(last().headers.Authorization, '[REDACTED]');
  assert.strictEqual(last().other.authorization, 'keep');
});

test('errors, causes, circular, BigInt, clashes and throwing getters', () => {
  const { logger, lines, last } = setup();
  logger.error(new Error('boom', { cause: new Error('root') }));
  assert.strictEqual(last().err.cause.message, 'root');
  const loop = { n: 1n };
  loop.self = loop;
  logger.info(loop);
  assert.strictEqual(last().self.self, '[Circular]');
  logger.child({ a: 1 }).info({ a: 2, level: 'fake' }, 'x');
  assert.strictEqual(lines.at(-1).match(/"a":/g).length, 1);
  assert.strictEqual(last().level, 'info');
  logger.info({ get bad() { throw new Error('nope'); } });
  assert.strictEqual(last().msg, 'log serialization failed');
});

test('custom formatter, pretty and multiple streams', () => {
  const custom = setup({ formatter: (r) => `${r.level}|${r.msg}` });
  custom.logger.info('hi');
  assert.strictEqual(custom.lines[0], 'info|hi\n');
  const pretty = setup({ pretty: true });
  pretty.logger.info('hello');
  assert.match(pretty.lines[0], /INFO +hello/);
  const all = [];
  const errors = [];
  const logger = createLogger({ streams: [
    { destination: { write: (t) => all.push(t) } },
    { level: 'error', destination: { write: (t) => errors.push(t) } },
  ] });
  logger.info('a');
  logger.error('b');
  assert.deepStrictEqual([all.length, errors.length], [2, 1]);
});

test('context follows async work', async () => {
  const { logger, last } = setup();
  await logger.withContext({ requestId: 'r1' }, async () => {
    await new Promise((r) => setTimeout(r, 5));
    logger.info('inside');
  });
  assert.strictEqual(last().requestId, 'r1');
});

test('http middleware', () => {
  const { logger, lines, last } = setup();
  const res = Object.assign(new EventEmitter(), { statusCode: 500, setHeader() {} });
  createLogger.httpLogger(logger)({ method: 'GET', url: '/a?token=1', headers: {} }, res, () => {});
  res.emit('finish');
  res.emit('close');
  assert.strictEqual(lines.length, 1);
  assert.deepStrictEqual([last().level, last().path], ['error', '/a']);
});

for (const [name, ending] of [['process.exit', 'process.exit(0)'], ['uncaught exception', "throw new Error('crash')"]]) {
  test(`buffered logs survive ${name}`, () => {
    const code = `const l=require(${JSON.stringify(root)})();for(let i=0;i<500;i++)l.info('n'+i);${ending}`;
    const out = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' }).stdout;
    assert.strictEqual(out.trim().split('\n').length, 500);
  });
}

test('buffered logs survive SIGTERM', { skip: process.platform === 'win32' }, () => {
  const code = `const l=require(${JSON.stringify(root)})();l.info('last words');process.kill(process.pid,'SIGTERM');setTimeout(()=>{},1000)`;
  const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.match(result.stdout, /last words/);
  assert.strictEqual(result.signal, 'SIGTERM');
});

test('writes to a file', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sl-')), 'app.log');
  const logger = createLogger({ file });
  logger.info('saved');
  logger.close();
  assert.match(fs.readFileSync(file, 'utf8'), /saved/);
});

test('arrays, dates, toJSON objects and a msg field give valid output', () => {
  const { logger, last } = setup();
  logger.info([1, 2], 'array');
  assert.deepStrictEqual(last().items, [1, 2]);
  logger.info(new Date(0), 'date');
  assert.strictEqual(last().value, '1970-01-01T00:00:00.000Z');
  logger.info({ toJSON: () => ({ name: 'a' }) }, 'doc');
  assert.strictEqual(last().name, 'a');
  logger.info({ msg: 'from field' });
  assert.strictEqual(last().msg, 'from field');
});

test('objects inside the message are redacted', () => {
  const { logger, lines } = setup({ redact: ['password'] });
  logger.info('login %o', { password: 'secret' });
  logger.info('a', 'b', { password: 'secret' });
  assert.ok(!lines.join('').includes('secret'));
});

test('request time has at most 2 decimals and file-style pretty lines include the date', () => {
  const { logger, last } = setup();
  const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {} });
  createLogger.httpLogger(logger)({ method: 'GET', url: '/', headers: {} }, res, () => {});
  res.emit('finish');
  assert.ok((String(last().ms).split('.')[1] || '').length <= 2);
  const pretty = setup({ pretty: true });
  pretty.logger.info('hello');
  assert.match(pretty.lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /);
});