import test from 'node:test';
import assert from 'node:assert/strict';

async function loadQueueFactory() {
  const module = await import('../src/write-queue.js').catch(() => ({}));
  assert.equal(
    typeof module.createSerialWriteQueue,
    'function',
    'src/write-queue.js must export createSerialWriteQueue()'
  );
  return module.createSerialWriteQueue;
}

test('serial write queue runs operations one at a time and preserves order', async () => {
  const createSerialWriteQueue = await loadQueueFactory();
  const queue = createSerialWriteQueue();
  const order = [];
  let releaseFirst;
  let markFirstStarted;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });

  const first = queue.enqueue(async () => {
    order.push('first:start');
    markFirstStarted();
    await firstGate;
    order.push('first:end');
  });

  const second = queue.enqueue(async () => {
    order.push('second:start');
    order.push('second:end');
  });

  await firstStarted;
  assert.deepEqual(order, ['first:start']);

  releaseFirst();
  await Promise.all([first, second]);

  assert.deepEqual(order, [
    'first:start',
    'first:end',
    'second:start',
    'second:end'
  ]);
  assert.equal(queue.pending, 0);
});

test('a rejected operation does not prevent later writes', async () => {
  const createSerialWriteQueue = await loadQueueFactory();
  const queue = createSerialWriteQueue();
  const completed = [];

  await assert.rejects(
    queue.enqueue(async () => {
      throw new Error('simulated persistence failure');
    }),
    /simulated persistence failure/
  );

  await queue.enqueue(async () => {
    completed.push('next-write');
  });

  assert.deepEqual(completed, ['next-write']);
  await queue.drain();
  assert.equal(queue.pending, 0);
});

test('drain waits for writes added while it is already waiting', async () => {
  const createSerialWriteQueue = await loadQueueFactory();
  const queue = createSerialWriteQueue();
  let releaseFirst;
  let releaseSecond;
  let markFirstStarted;
  let markSecondStarted;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const secondStarted = new Promise(resolve => { markSecondStarted = resolve; });

  const first = queue.enqueue(async () => {
    markFirstStarted();
    await firstGate;
  });

  await firstStarted;
  const draining = queue.drain();

  const second = queue.enqueue(async () => {
    markSecondStarted();
    await secondGate;
  });

  releaseFirst();
  await secondStarted;

  let drainFinished = false;
  draining.then(() => { drainFinished = true; });
  await Promise.resolve();
  assert.equal(drainFinished, false);

  releaseSecond();
  await Promise.all([first, second, draining]);

  assert.equal(drainFinished, true);
  assert.equal(queue.pending, 0);
});
