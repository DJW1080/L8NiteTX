export function createCommitQueue() {
  let pending = Promise.resolve();
  function commit(operation) {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  // While automation holds the write lock for file preparation, let Start and
  // Stop proceed in their original order. They still share a single receipt
  // writer, and each operation runs either here or in the main queue, once.
  let preparation;
  const waiting = new Set();
  commit.transport = (operation, enqueue = commit) => new Promise((resolve, reject) => {
    const run = async cancel => {
      try { resolve(await operation(cancel)); }
      catch (error) { reject(error); }
    };
    if (preparation) preparation.dispatch(run);
    else {
      // A command may already be queued when a preceding start begins preparing.
      waiting.add(run);
      enqueue(() => waiting.delete(run) && run()).catch(error => {
        if (waiting.delete(run)) reject(error);
      });
    }
  });

  commit.allowTransport = () => {
    let tail = Promise.resolve();
    const window = {
      cancelled: false,
      dispatch(run) {
        tail = tail.then(() => run(() => { window.cancelled = true; }));
      },
      drain() { return tail; },
      close() {
        preparation = undefined;
        return tail;
      },
    };
    preparation = window;
    for (const run of waiting) window.dispatch(run);
    waiting.clear();
    return window;
  };
  return commit;
}
