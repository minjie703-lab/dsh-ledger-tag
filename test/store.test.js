import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  withLock,
  readEvents,
  appendEventRaw,
  foldEvents,
  withEventsLock,
  computeNextId,
  readProjectConfig,
  writeProjectConfig,
  trustProject,
  untrustProject,
  isTrusted,
  addWorkspaceLesson,
  addSessionLesson,
  clearSessionLessons
} from '../src/store/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function makeTempDir(prefix = 'dsh-ledger-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('foldEvents derives current status, tags, lessons, and glossary review', async () => {
  const events = [
    { v: 1, at: '2026-01-01T00:00:00Z', type: 'tag_added', name: 'design', zh: '设计', desc: 'Design' },
    { v: 1, at: '2026-01-01T00:00:01Z', type: 'tag_added', name: 'bug', zh: '缺陷', desc: 'Bug' },
    { v: 1, at: '2026-01-01T00:00:02Z', type: 'tag_added', name: 'old', zh: '旧', desc: 'Old' },
    { v: 1, at: '2026-01-01T00:00:03Z', type: 'tag_deprecated', name: 'old', reason: 'unused' },
    {
      v: 1,
      at: '2026-01-01T00:00:04Z',
      type: 'entry_added',
      id: 'L0001',
      kind: 'claim',
      text: 'Cache hit rate is 90%',
      source: 'measured',
      conditions: 'When TTL=60s',
      evidence: [],
      refs: [],
      tags: ['design']
    },
    {
      v: 1,
      at: '2026-01-01T00:00:05Z',
      type: 'tags_changed',
      target_id: 'L0001',
      add: ['bug'],
      remove: ['design']
    },
    {
      v: 1,
      at: '2026-01-01T00:00:06Z',
      type: 'status_changed',
      target_id: 'L0001',
      status: 'doubt',
      reason: 'Need re-measurement',
      superseded_by: ''
    },
    {
      v: 1,
      at: '2026-01-01T00:00:07Z',
      type: 'lesson_added',
      id: 'LS0001',
      scope: 'workspace',
      lesson: 'acquire lock first',
      when: 'writing events.jsonl',
      evidence: [],
      source: 'user'
    },
    { v: 1, at: '2026-01-01T00:00:08Z', type: 'lesson_hit', lesson_id: 'LS0001' },
    { v: 1, at: '2026-01-01T00:00:09Z', type: 'glossary_reviewed', hash: 'abc123', count: 12 }
  ];

  const folded = foldEvents(events);
  const entry = folded.entries.get('L0001');
  assert.equal(entry.status, 'doubt');
  assert.equal(entry.statusReason, 'Need re-measurement');
  assert.deepEqual(entry.tags, ['bug']);
  assert.deepEqual(entry.initialTags, ['design']);
  assert.equal(folded.tags.get('old').deprecated, true);
  assert.equal(folded.lessons.get('LS0001').hits, 1);
  assert.equal(folded.lastGlossaryReview.hash, 'abc123');
});

test('corrupt lines and crash half-lines are preserved untouched across reads and appends', async () => {
  const dir = await makeTempDir();
  try {
    const eventsPath = path.join(dir, 'events.jsonl');
    const lockPath = path.join(dir, 'events.lock');

    const validLine = JSON.stringify({ v: 1, at: '2026-01-01T00:00:00Z', type: 'entry_added', id: 'L0001', kind: 'note', text: 'first', source: 'user', conditions: '', evidence: [], refs: [], tags: [] });
    const corruptLine = '{"v":1,"type":"entry_added","text":"half-written'; // no trailing newline!
    await fs.writeFile(eventsPath, `${validLine}\n${corruptLine}`, 'utf8');

    const before = await readEvents(eventsPath);
    assert.equal(before.events.length, 1);
    assert.equal(before.corruptLines.length, 1);
    assert.equal(before.endedWithNewline, false);
    assert.equal(before.corruptLines[0].lineNumber, 2);

    // Append a new event; it must insert a newline first, leaving the corrupt line intact
    await withEventsLock(eventsPath, lockPath, async ({ events, append }) => {
      const id = computeNextId(events, 'entry_added', 'L');
      assert.equal(id, 'L0002');
      await append({
        type: 'entry_added',
        id,
        kind: 'note',
        text: 'second',
        source: 'user',
        conditions: '',
        evidence: [],
        refs: [],
        tags: []
      });
    });

    const rawAfter = await fs.readFile(eventsPath, 'utf8');
    const linesAfter = rawAfter.split('\n');
    assert.equal(linesAfter[0], validLine);
    assert.equal(linesAfter[1], corruptLine);

    const after = await readEvents(eventsPath);
    assert.equal(after.events.length, 2);
    assert.equal(after.corruptLines.length, 1);
    assert.equal(after.corruptLines[0].raw, corruptLine);
    assert.equal(after.endedWithNewline, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('8 concurrent child processes appending 50 entries each lose 0 entries and produce 0 duplicate IDs', async () => {
  const dir = await makeTempDir();
  try {
    const eventsPath = path.join(dir, 'events.jsonl');
    const lockPath = path.join(dir, 'events.lock');
    const workerScript = path.join(__dirname, 'worker-append.mjs');

    const workers = [];
    for (let w = 0; w < 8; w += 1) {
      workers.push(new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerScript, eventsPath, lockPath, String(w), '50'], {
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Worker ${w} exited with ${code}: ${stderr}`));
        });
      }));
    }

    await Promise.all(workers);

    const { events, corruptLines } = await readEvents(eventsPath);
    assert.equal(corruptLines.length, 0);
    assert.equal(events.length, 400);

    const folded = foldEvents(events);
    assert.equal(folded.duplicateIds.length, 0);
    assert.equal(folded.entries.size, 400);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('stale lock (>30s and dead PID on same host) is preempted; live lock times out with holder info', async () => {
  const dir = await makeTempDir();
  try {
    const lockPath = path.join(dir, 'test.lock');

    // Write a stale lock from a non-existent PID
    await fs.writeFile(lockPath, JSON.stringify({
      pid: 99999999,
      hostname: os.hostname(),
      acquiredAt: Date.now() - 40000,
      acquiredIso: '2020-01-01T00:00:00.000Z',
      token: 'stale-token'
    }), 'utf8');

    let entered = false;
    await withLock(lockPath, async () => {
      entered = true;
    }, { timeoutMs: 1000, staleMs: 30000 });
    assert.equal(entered, true);

    // Write a fresh lock held by current live PID
    await fs.writeFile(lockPath, JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: Date.now(),
      acquiredIso: new Date().toISOString(),
      token: 'live-token'
    }), 'utf8');

    await assert.rejects(
      () => withLock(lockPath, async () => {}, { timeoutMs: 200, staleMs: 30000, lang: 'en' }),
      (err) => {
        assert.match(err.message, /Timed out acquiring lock/);
        assert.match(err.message, new RegExp(`pid=${process.pid}`));
        return true;
      }
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('trust.json and workspace lesson deduplication work as expected', async () => {
  const dir = await makeTempDir();
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(dir, 'dsh-home');
  try {
    const projDir = path.join(dir, 'project');
    await fs.mkdir(projDir, { recursive: true });

    assert.equal(await isTrusted(projDir), false);
    await trustProject(projDir);
    assert.equal(await isTrusted(projDir), true);
    await untrustProject(projDir);
    assert.equal(await isTrusted(projDir), false);

    // Config precedence: project overrides global
    const cfgPath = path.join(projDir, '.ledger', 'config.json');
    const cfgLock = path.join(projDir, '.ledger', 'config.lock');
    await writeProjectConfig(cfgPath, cfgLock, { injectMaxChars: 900 });
    const merged = await readProjectConfig(cfgPath, { injectMaxChars: 2000, maxTags: 7 });
    assert.equal(merged.injectMaxChars, 900);
    assert.equal(merged.maxTags, 7);

    // Workspace lesson hit deduplication
    const eventsPath = path.join(projDir, '.ledger', 'events.jsonl');
    const eventsLock = path.join(projDir, '.ledger', 'events.lock');
    const r1 = await addWorkspaceLesson(eventsPath, eventsLock, {
      lesson: 'Run tests before commit',
      when: 'before committing',
      source: 'user'
    });
    assert.equal(r1.kind, 'added');

    const r2 = await addWorkspaceLesson(eventsPath, eventsLock, {
      lesson: '  run   TESTS before   commit ',
      when: 'before committing',
      source: 'user'
    });
    assert.equal(r2.kind, 'hit');
    assert.equal(r2.lesson.hits, 1);

    // Session lesson limit (40)
    clearSessionLessons('s1');
    for (let i = 0; i < 42; i += 1) {
      addSessionLesson('s1', { lesson: `Action ${i}`, when: `Cond ${i}` });
    }
    const rHit = addSessionLesson('s1', { lesson: 'action 41', when: 'Cond 41' });
    assert.equal(rHit.kind, 'hit');
  } finally {
    clearSessionLessons('s1');
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
