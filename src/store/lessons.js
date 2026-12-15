import {
  readEvents,
  readEventsSync,
  foldEvents,
  withEventsLock,
  computeNextId
} from './events.js';
import { getGlobalLessonsPath } from './paths.js';

const SESSION_MAX_LESSONS = 40;
const sessionLessons = new Map(); // sessionId -> array of lesson objects

export function normalizeLessonText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function getSessionLessons(sessionId = 'default') {
  return sessionLessons.get(sessionId) || [];
}

export function clearSessionLessons(sessionId) {
  if (sessionId) {
    sessionLessons.delete(sessionId);
  } else {
    sessionLessons.clear();
  }
}

export function addSessionLesson(sessionId = 'default', { lesson, when, evidence = [], source = 'user' }) {
  let list = sessionLessons.get(sessionId);
  if (!list) {
    list = [];
    sessionLessons.set(sessionId, list);
  }

  const norm = normalizeLessonText(lesson);
  const existing = list.find((item) => normalizeLessonText(item.lesson) === norm);
  const now = new Date().toISOString();

  if (existing) {
    existing.hits += 1;
    existing.lastHitAt = now;
    return { kind: 'hit', lesson: existing, evicted: false };
  }

  let evicted = false;
  if (list.length >= SESSION_MAX_LESSONS) {
    list.shift();
    evicted = true;
  }

  const id = `SL${String(list.length + 1).padStart(4, '0')}`;
  const entry = {
    id,
    scope: 'session',
    lesson,
    when,
    evidence,
    source,
    hits: 0,
    lastHitAt: null,
    addedAt: now
  };
  list.push(entry);
  return { kind: 'added', lesson: entry, evicted };
}

export async function addWorkspaceLesson(eventsPath, lockPath, { lesson, when, evidence = [], source = 'user' }, lockOptions = {}) {
  const norm = normalizeLessonText(lesson);
  return withEventsLock(eventsPath, lockPath, async ({ events, folded, append }) => {
    for (const existing of folded.lessons.values()) {
      if (normalizeLessonText(existing.lesson) === norm) {
        await append({
          type: 'lesson_hit',
          lesson_id: existing.id
        });
        return {
          kind: 'hit',
          lesson: { ...existing, hits: existing.hits + 1 }
        };
      }
    }

    const id = computeNextId(events, 'lesson_added', 'LS');
    const ev = await append({
      type: 'lesson_added',
      id,
      scope: 'workspace',
      lesson,
      when,
      evidence,
      source
    });
    return {
      kind: 'added',
      lesson: { ...ev, hits: 0 }
    };
  }, lockOptions);
}

export async function addGlobalLesson({ lesson, when, evidence = [], source = 'user' }, lockOptions = {}) {
  const { lessonsPath, lessonsLockPath } = getGlobalLessonsPath();
  const norm = normalizeLessonText(lesson);
  return withEventsLock(lessonsPath, lessonsLockPath, async ({ events, folded, append }) => {
    for (const existing of folded.lessons.values()) {
      if (normalizeLessonText(existing.lesson) === norm) {
        await append({
          type: 'lesson_hit',
          lesson_id: existing.id
        });
        return {
          kind: 'hit',
          lesson: { ...existing, hits: existing.hits + 1 }
        };
      }
    }

    const id = computeNextId(events, 'lesson_added', 'GL');
    const ev = await append({
      type: 'lesson_added',
      id,
      scope: 'global',
      lesson,
      when,
      evidence,
      source
    });
    return {
      kind: 'added',
      lesson: { ...ev, hits: 0 }
    };
  }, lockOptions);
}

export async function readGlobalLessons() {
  const { lessonsPath } = getGlobalLessonsPath();
  const { events } = await readEvents(lessonsPath);
  const folded = foldEvents(events);
  return [...folded.lessons.values()];
}

export function readGlobalLessonsSync() {
  const { lessonsPath } = getGlobalLessonsPath();
  const { events } = readEventsSync(lessonsPath);
  const folded = foldEvents(events);
  return [...folded.lessons.values()];
}
