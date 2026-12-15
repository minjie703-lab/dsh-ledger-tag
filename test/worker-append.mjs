import { withEventsLock, computeNextId } from '../src/store/index.js';

const [eventsPath, lockPath, workerId, countStr] = process.argv.slice(2);
const count = Number.parseInt(countStr, 10);

for (let i = 0; i < count; i += 1) {
  await withEventsLock(eventsPath, lockPath, async ({ events, append }) => {
    const id = computeNextId(events, 'entry_added', 'L');
    await append({
      type: 'entry_added',
      id,
      kind: 'note',
      text: `worker-${workerId}-item-${i}`,
      source: 'measured',
      conditions: '',
      evidence: [],
      refs: [],
      tags: []
    });
  }, { timeoutMs: 15000 });
}
