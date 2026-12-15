import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withLock } from './lock.js';

export const SCHEMA_VERSION = 1;

export const DEFAULT_TAGS = [
  { name: 'design', zh: '设计', desc: '架构、接口或方案设计结论' },
  { name: 'data', zh: '数据', desc: '数据集、指标、统计或数据管线结论' },
  { name: 'bug', zh: '缺陷', desc: '故障根因、缺陷复现与修复结论' },
  { name: 'process', zh: '流程', desc: '工程流程、构建部署或协作规范' },
  { name: 'docs', zh: '文档', desc: '文档约定、说明或知识库结论' },
  { name: 'version 1.0', zh: '版本1.0', desc: '1.0 版本里程碑与发布范围结论' },
  { name: 'result', zh: '结果', desc: '实验、基准测试或最终产出结果' }
];

function parseEventsRaw(raw) {
  const endedWithNewline = raw.length === 0 || raw.endsWith('\n');
  const lines = raw.split('\n');
  if (raw.endsWith('\n')) {
    lines.pop();
  }

  const events = [];
  const corruptLines = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNumber = i + 1;
    if (line.trim() === '') {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed);
      } else {
        corruptLines.push({ lineNumber, raw: line, error: 'Event must be a JSON object' });
      }
    } catch (err) {
      corruptLines.push({ lineNumber, raw: line, error: err.message });
    }
  }

  return {
    events,
    corruptLines,
    endedWithNewline,
    totalLines: lines.length,
    hash: computeContentHash(raw)
  };
}

/**
 * Read all events from a JSONL file.
 * Tolerates missing trailing newline (half-line from crash) and preserves corrupt lines in `corruptLines`.
 */
export async function readEvents(eventsPath) {
  let raw;
  try {
    raw = await fs.readFile(eventsPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        events: [],
        corruptLines: [],
        endedWithNewline: true,
        totalLines: 0,
        hash: computeContentHash('')
      };
    }
    throw err;
  }

  return parseEventsRaw(raw);
}

export function readEventsSync(eventsPath) {
  let raw;
  try {
    raw = fsSync.readFileSync(eventsPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        events: [],
        corruptLines: [],
        endedWithNewline: true,
        totalLines: 0,
        hash: computeContentHash('')
      };
    }
    throw err;
  }

  return parseEventsRaw(raw);
}

export function computeContentHash(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Append a single event to eventsPath. Must be called inside a lock!
 * If the existing file does not end with `\n` (crash half-line), appends `\n` first
 * so the half-line remains isolated as a corrupt line.
 */
export async function appendEventRaw(eventsPath, event) {
  await fs.mkdir(path.dirname(eventsPath), { recursive: true });
  let needsLeadingNewline = false;
  try {
    const stat = await fs.stat(eventsPath);
    if (stat.size > 0) {
      const fd = await fs.open(eventsPath, 'r');
      try {
        const buf = Buffer.alloc(1);
        await fd.read(buf, 0, 1, stat.size - 1);
        if (buf[0] !== 0x0a) {
          needsLeadingNewline = true;
        }
      } finally {
        await fd.close();
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const payload = {
    v: SCHEMA_VERSION,
    at: event.at || new Date().toISOString(),
    ...event
  };
  const line = (needsLeadingNewline ? '\n' : '') + JSON.stringify(payload) + '\n';
  await fs.appendFile(eventsPath, line, 'utf8');
  return payload;
}

/**
 * Compute next sequential ID (e.g. L0001) from existing events.
 */
export function computeNextId(events, eventType, prefix = 'L') {
  const re = new RegExp(`^${prefix}(\\d+)$`);
  let maxNum = 0;
  for (const ev of events) {
    if (eventType && ev.type !== eventType) continue;
    if (typeof ev.id === 'string') {
      const m = re.exec(ev.id);
      if (m) {
        const num = Number.parseInt(m[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }
  }
  return `${prefix}${String(maxNum + 1).padStart(4, '0')}`;
}

/**
 * Execute an append operation under lock, reading current events first so ID allocation
 * and validation see the latest state.
 */
export async function withEventsLock(eventsPath, lockPath, fn, lockOptions = {}) {
  return withLock(lockPath, async () => {
    const state = await readEvents(eventsPath);
    const folded = foldEvents(state.events);
    return fn({
      ...state,
      folded,
      append: (ev) => appendEventRaw(eventsPath, ev)
    });
  }, lockOptions);
}

/**
 * Fold an array of events into current state (entries, tags, lessons, glossary review).
 * Current status and current tags are never stored directly; always derived here.
 */
export function foldEvents(events) {
  const entries = new Map();
  const duplicateIds = [];
  const tags = new Map();
  const lessons = new Map();
  let lastGlossaryReview = null;
  let state = null;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    switch (ev.type) {
      case 'entry_added': {
        if (!ev.id) break;
        if (entries.has(ev.id)) {
          duplicateIds.push(ev.id);
          break;
        }
        const initialTags = Array.isArray(ev.tags) ? [...ev.tags] : [];
        entries.set(ev.id, {
          id: ev.id,
          kind: ev.kind,
          text: ev.text,
          source: ev.source,
          conditions: ev.conditions || '',
          evidence: Array.isArray(ev.evidence) ? [...ev.evidence] : [],
          refs: Array.isArray(ev.refs) ? [...ev.refs] : [],
          allowVoidRef: Boolean(ev.allowVoidRef),
          voidRefReason: ev.voidRefReason || '',
          initialTags,
          tags: [...initialTags],
          status: 'valid',
          statusReason: '',
          supersededBy: '',
          at: ev.at,
          history: []
        });
        break;
      }
      case 'status_changed': {
        const entry = entries.get(ev.target_id);
        if (!entry) break;
        entry.status = ev.status;
        entry.statusReason = ev.reason || '';
        entry.supersededBy = ev.superseded_by || '';
        entry.history.push({
          type: 'status_changed',
          status: ev.status,
          reason: ev.reason || '',
          superseded_by: ev.superseded_by || '',
          at: ev.at
        });
        break;
      }
      case 'tag_added': {
        if (!ev.name) break;
        tags.set(ev.name, {
          name: ev.name,
          zh: ev.zh || ev.name,
          desc: ev.desc || '',
          deprecated: false,
          reason: '',
          addedAt: ev.at,
          deprecatedAt: null
        });
        break;
      }
      case 'tag_deprecated': {
        const tag = tags.get(ev.name);
        if (tag) {
          tag.deprecated = true;
          tag.reason = ev.reason || '';
          tag.deprecatedAt = ev.at;
        }
        break;
      }
      case 'tags_changed': {
        const entry = entries.get(ev.target_id);
        if (!entry) break;
        const set = new Set(entry.tags);
        if (Array.isArray(ev.add)) {
          for (const tName of ev.add) set.add(tName);
        }
        if (Array.isArray(ev.remove)) {
          for (const tName of ev.remove) set.delete(tName);
        }
        entry.tags = [...set];
        entry.history.push({
          type: 'tags_changed',
          add: Array.isArray(ev.add) ? [...ev.add] : [],
          remove: Array.isArray(ev.remove) ? [...ev.remove] : [],
          at: ev.at
        });
        break;
      }
      case 'lesson_added': {
        if (!ev.id) break;
        lessons.set(ev.id, {
          id: ev.id,
          scope: ev.scope || 'workspace',
          lesson: ev.lesson || '',
          when: ev.when || '',
          evidence: Array.isArray(ev.evidence) ? [...ev.evidence] : [],
          source: ev.source || 'user',
          hits: 0,
          lastHitAt: null,
          addedAt: ev.at
        });
        break;
      }
      case 'lesson_hit': {
        const lesson = lessons.get(ev.lesson_id);
        if (lesson) {
          lesson.hits += 1;
          lesson.lastHitAt = ev.at;
        }
        break;
      }
      case 'glossary_reviewed': {
        lastGlossaryReview = {
          hash: ev.hash,
          count: ev.count,
          at: ev.at
        };
        break;
      }
      case 'state_set': {
        state = {
          title: typeof ev.title === 'string' ? ev.title : '',
          doing: typeof ev.doing === 'string' ? ev.doing : '',
          next: typeof ev.next === 'string' ? ev.next : '',
          warnings: Array.isArray(ev.warnings) ? ev.warnings.map((w) => String(w)) : [],
          updated: typeof ev.updated === 'string' ? ev.updated : '',
          at: ev.at
        };
        break;
      }
      default:
        break;
    }
  }

  return {
    entries,
    duplicateIds,
    tags,
    lessons,
    lastGlossaryReview,
    state
  };
}
