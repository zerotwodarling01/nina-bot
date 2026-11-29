export function createSerialWriteQueue() {
  let tail = Promise.resolve();
  let pending = 0;

  function enqueue(operation) {
    if (typeof operation !== 'function') {
      throw new TypeError('A write queue operation must be a function.');
    }

    pending += 1;
    const result = tail.then(() => operation());
    tail = result.catch(() => undefined).finally(() => {
      pending -= 1;
    });

    return result;
  }

  async function drain() {
    while (pending > 0) {
      const currentTail = tail;
      await currentTail;
    }
  }

  return {
    enqueue,
    drain,
    get pending() {
      return pending;
    }
  };
}
