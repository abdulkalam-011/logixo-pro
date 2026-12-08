// Compares log calls writing to the null device. Install pino to include it.
const fs = require('node:fs');
const os = require('node:os');
const createLogger = require('..');

const N = 300000;
const BATCH = 100; // pause between batches so async writes can run, as in a real server

let pino;
try {
  pino = require('pino');
} catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND') throw err;
}

async function measure(log, finish) {
  const start = process.hrtime.bigint();
  for (let i = 0; i < N; i += BATCH) {
    for (let j = i; j < i + BATCH; j++) log({ userId: j, ok: true }, 'user logged in');
    await new Promise(setImmediate);
  }
  await finish();
  return N / (Number(process.hrtime.bigint() - start) / 1e9);
}

function logixoProRun() {
  const logger = createLogger({ file: os.devNull });
  return measure(logger.info, () => logger.close());
}

function pinoRun(sync) {
  const fd = fs.openSync(os.devNull, 'a');
  const dest = pino.destination({ dest: fd, sync, minLength: sync ? 0 : 4096 });
  const logger = pino({ base: null }, dest);
  return measure(logger.info.bind(logger), () => new Promise((resolve) => {
    dest.on('close', resolve);
    dest.end();
  }));
}

async function main() {
  const cases = { 'logixo-pro': logixoProRun };
  if (pino) {
    cases['pino sync=true'] = () => pinoRun(true);
    cases['pino sync=false'] = () => pinoRun(false);
  } else {
    console.log('pino not installed (npm install --no-save pino)');
  }

  const results = {};
  for (let round = 0; round <= 5; round++) {
    for (const [name, run] of Object.entries(cases)) {
      const rate = await run();
      if (round > 0) (results[name] ??= []).push(rate); // round 0 is warm-up
    }
  }

  console.log('median of 5 rounds');
  for (const [name, rates] of Object.entries(results)) {
    rates.sort((a, b) => a - b);
    console.log(name.padEnd(18), Math.round(rates[2]).toLocaleString(), 'logs/sec');
  }
}

main();