import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  readEvents,
  foldEvents,
  readProjectConfig,
  resolveProjectPaths,
  computeContentHash
} from '../store/index.js';
import { t } from '../i18n/index.js';

export const VALID_KINDS = new Set(['claim', 'experiment', 'error', 'decision', 'event', 'note']);
export const VALID_SOURCES = new Set(['measured', 'synthetic', 'inferred', 'user', 'model']);
export const VALID_STATUSES = new Set(['valid', 'doubt', 'void']);

const BAD_LESSON_PREFIX_RE = /^(注意|小心|记得|切记|务必|be careful|remember to|remember that|note that|watch out)/i;
const ACTION_HINT_RE = /(时|则|就|应|必须|不要|禁止|先|再|改用|使用|检查|调用|避免|when\b|then\b|must\b|should\b|do\b|use\b|avoid\b|check\b|run\b|[,，;；:])/i;
const FILE_EXT_RE = /\.[a-zA-Z0-9]{1,10}$/;

/**
 * Whitelist and validate input for adding a new entry.
 */
export function validateNewEntry(rawArgs, folded, config, lang = 'zh-CN') {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const kind = args.kind;
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  const source = args.source;
  const conditions = typeof args.conditions === 'string' ? args.conditions.trim() : '';
  const evidence = Array.isArray(args.evidence) ? args.evidence.map((e) => String(e).trim()).filter(Boolean) : [];
  const refs = Array.isArray(args.refs) ? args.refs.map((r) => String(r).trim()).filter(Boolean) : [];
  const allowVoidRef = Boolean(args.allowVoidRef);
  const voidRefReason = typeof args.voidRefReason === 'string' ? args.voidRefReason.trim() : '';
  const tags = Array.isArray(args.tags) ? [...new Set(args.tags.map((tg) => String(tg).trim()).filter(Boolean))] : [];

  if (!VALID_KINDS.has(kind)) {
    return { ok: false, error: t(lang, 'val.kind_invalid') };
  }
  if (!text) {
    return { ok: false, error: t(lang, 'val.text_required') };
  }
  if (!VALID_SOURCES.has(source)) {
    return { ok: false, error: t(lang, 'val.source_required') };
  }
  if (kind === 'claim' && !conditions) {
    return { ok: false, error: t(lang, 'val.claim_needs_conditions') };
  }

  for (const refId of refs) {
    const target = folded.entries.get(refId);
    if (!target) {
      return { ok: false, error: t(lang, 'val.ref_not_found', { refId }) };
    }
    if (target.status === 'void') {
      if (!allowVoidRef) {
        return { ok: false, error: t(lang, 'val.ref_is_void', { refId }) };
      }
      if (!voidRefReason) {
        return { ok: false, error: t(lang, 'val.ref_void_needs_reason') };
      }
    }
  }

  const maxTags = Math.min(20, Math.max(1, Number(config?.maxTags) || 5));
  if (tags.length > maxTags) {
    return { ok: false, error: t(lang, 'val.tag_too_many', { count: tags.length, maxTags }) };
  }
  for (const tagName of tags) {
    const tagDef = folded.tags.get(tagName);
    if (!tagDef) {
      return { ok: false, error: t(lang, 'val.tag_unknown', { tag: tagName }) };
    }
    if (tagDef.deprecated) {
      return { ok: false, error: t(lang, 'val.tag_deprecated', { tag: tagName }) };
    }
  }

  return {
    ok: true,
    entry: {
      kind,
      text,
      source,
      conditions,
      evidence,
      refs,
      allowVoidRef,
      voidRefReason,
      tags
    }
  };
}

/**
 * Validate lesson input ("when A, do B").
 */
export function validateLessonInput({ lesson, when }, lang = 'zh-CN') {
  const lessonText = typeof lesson === 'string' ? lesson.trim() : '';
  const whenText = typeof when === 'string' ? when.trim() : '';

  if (!whenText) {
    return { ok: false, error: t(lang, 'val.lesson_when_required') };
  }
  if (!lessonText) {
    return { ok: false, error: t(lang, 'val.invalid_param', { name: 'lesson', reason: 'empty' }) };
  }

  const prefixMatch = BAD_LESSON_PREFIX_RE.exec(lessonText);
  if (prefixMatch && !ACTION_HINT_RE.test(lessonText.slice(prefixMatch[0].length))) {
    return { ok: false, error: t(lang, 'val.lesson_bad_format', { prefix: prefixMatch[1] }) };
  }

  return { ok: true, lesson: lessonText, when: whenText };
}

function isInsideRoot(candidatePath, rootReal) {
  return candidatePath === rootReal || candidatePath.startsWith(rootReal + path.sep);
}

function looksLikeFilePath(str) {
  if (str.includes('/') || str.includes('\\')) return true;
  if (str.startsWith('./') || str.startsWith('../') || str.startsWith('.\\') || str.startsWith('..\\')) return true;
  return FILE_EXT_RE.test(str);
}

function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function hasAnchor(content, anchor) {
  const target = anchor.toLowerCase();
  const lines = content.split('\n');
  for (const line of lines) {
    const headingMatch = /^\s{0,3}#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      const headingText = headingMatch[1].trim();
      if (headingText.toLowerCase() === target || slugifyHeading(headingText) === target) {
        return true;
      }
    }
    if (
      line.includes(`id="${anchor}"`) ||
      line.includes(`id='${anchor}'`) ||
      line.includes(`name="${anchor}"`) ||
      line.includes(`name='${anchor}'`) ||
      line.includes(`{#${anchor}}`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a single evidence item:
 * - URL (http/https)
 * - Quote (no path separator and no file extension, or explicit quote prefix)
 * - File path (:line or #anchor supported)
 */
export async function validateEvidenceItem(rawItem, projectRootReal, entryId, lang = 'zh-CN') {
  const item = String(rawItem || '').trim();
  if (!item) return null;

  if (/^https?:\/\//i.test(item)) {
    return { ok: true, kind: 'url' };
  }

  if (/^(["'“]|user:|quote:|note:|用户原话[:：])/i.test(item)) {
    return { ok: true, kind: 'quote' };
  }

  let basePath = item;
  let lineNum = null;
  let anchor = null;

  const anchorIdx = item.indexOf('#');
  if (anchorIdx > 0) {
    basePath = item.slice(0, anchorIdx);
    anchor = item.slice(anchorIdx + 1).trim();
  } else {
    const lineMatch = /^(.*?):(\d+)(?:-\d+)?$/.exec(item);
    if (lineMatch && lineMatch[1]) {
      basePath = lineMatch[1];
      lineNum = Number.parseInt(lineMatch[2], 10);
    }
  }

  if (!looksLikeFilePath(basePath)) {
    return { ok: true, kind: 'quote' };
  }

  const resolvedLexical = path.resolve(projectRootReal, basePath);
  if (!isInsideRoot(resolvedLexical, projectRootReal)) {
    return {
      ok: false,
      level: 'warn',
      message: t(lang, 'check.evidence_outside_root', { id: entryId, evidence: item })
    };
  }

  let realTarget;
  try {
    realTarget = await fs.realpath(resolvedLexical);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        ok: false,
        level: 'error',
        message: t(lang, 'check.evidence_missing_file', { id: entryId, evidence: item })
      };
    }
    return {
      ok: false,
      level: 'error',
      message: t(lang, 'check.evidence_missing_file', { id: entryId, evidence: item })
    };
  }

  // Symlink escape check BEFORE reading content
  if (!isInsideRoot(realTarget, projectRootReal)) {
    return {
      ok: false,
      level: 'warn',
      message: t(lang, 'check.evidence_outside_root', { id: entryId, evidence: item })
    };
  }

  if (lineNum !== null || anchor !== null) {
    const content = await fs.readFile(realTarget, 'utf8');
    if (lineNum !== null) {
      const totalLines = content.split('\n').length;
      if (lineNum < 1 || lineNum > totalLines) {
        return {
          ok: false,
          level: 'warn',
          message: t(lang, 'check.evidence_bad_line', { id: entryId, evidence: item, totalLines })
        };
      }
    }
    if (anchor !== null && !hasAnchor(content, anchor)) {
      return {
        ok: false,
        level: 'warn',
        message: t(lang, 'check.evidence_bad_anchor', { id: entryId, evidence: item })
      };
    }
  }

  return { ok: true, kind: 'file' };
}

/**
 * Parse a markdown glossary file into term entries with line numbers and source presence.
 * Supports:
 * - `- **Term** (source: ...): def` or `- Term: def [source: ...]`
 * - `| Term | Definition | Source |`
 */
export function parseGlossaryContent(content) {
  const lines = content.split('\n');
  const terms = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const lineNumber = i + 1;
    if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;

    // Markdown table row
    if (line.startsWith('|') && line.endsWith('|')) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length >= 2) {
        const first = cells[0].replace(/^\*\*|\*\*$/g, '').trim();
        if (!first || /^-+$/.test(first) || /^(term|术语|叫法|词)$/i.test(first)) continue;
        const sourceCell = cells[2] ? cells[2].trim() : '';
        terms.push({
          term: first,
          line: lineNumber,
          hasSource: Boolean(sourceCell && !/^[—–-]$/.test(sourceCell))
        });
      }
      continue;
    }

    // Bullet item: `- **Term**: desc` or `- Term: desc`
    const bullet = /^[-*]\s+(?:\*\*(.+?)\*\*|([^:：]+?))\s*[:：]\s*(.+)$/.exec(line);
    if (bullet) {
      const term = (bullet[1] || bullet[2] || '').trim();
      const rest = bullet[3] || '';
      const hasSource = /(source|出处|来源|ref)\s*[:：]/i.test(rest) || /\[[^\]]+\]\([^)]+\)/.test(rest);
      terms.push({ term, line: lineNumber, hasSource });
    }
  }
  return {
    terms,
    hash: computeContentHash(content)
  };
}

function analyzeGlossaryContent(content, lastReview, lang = 'zh-CN') {
  const errors = [];
  const warns = [];
  const parsed = parseGlossaryContent(content);
  const seen = new Set();
  for (const item of parsed.terms) {
    const key = item.term.toLowerCase();
    if (seen.has(key)) {
      errors.push(t(lang, 'check.glossary_duplicate', { term: item.term, line: item.line }));
    }
    seen.add(key);
    if (!item.hasSource) {
      errors.push(t(lang, 'check.glossary_no_source', { term: item.term, line: item.line }));
    }
  }

  if (!lastReview) {
    warns.push(t(lang, 'check.glossary_never_reviewed'));
  } else if (lastReview.hash !== parsed.hash) {
    warns.push(t(lang, 'check.glossary_changed', { lastAt: lastReview.at }));
  }

  return {
    exists: true,
    terms: parsed.terms,
    hash: parsed.hash,
    errors,
    warns
  };
}

export async function inspectGlossary(projectRootReal, glossaryPathRel, lastReview, lang = 'zh-CN') {
  const errors = [];
  const warns = [];
  const fullPath = path.resolve(projectRootReal, glossaryPathRel || 'GLOSSARY.md');

  if (!isInsideRoot(fullPath, projectRootReal)) {
    errors.push(t(lang, 'check.glossary_missing', { path: glossaryPathRel }));
    return { exists: false, terms: [], hash: '', errors, warns };
  }

  let content;
  try {
    const realPath = await fs.realpath(fullPath);
    if (!isInsideRoot(realPath, projectRootReal)) {
      errors.push(t(lang, 'check.glossary_missing', { path: glossaryPathRel }));
      return { exists: false, terms: [], hash: '', errors, warns };
    }
    content = await fs.readFile(realPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      errors.push(t(lang, 'check.glossary_missing', { path: glossaryPathRel }));
      return { exists: false, terms: [], hash: '', errors, warns };
    }
    throw err;
  }

  return analyzeGlossaryContent(content, lastReview, lang);
}

export function inspectGlossarySync(projectRootReal, glossaryPathRel, lastReview, lang = 'zh-CN') {
  const errors = [];
  const warns = [];
  const fullPath = path.resolve(projectRootReal, glossaryPathRel || 'GLOSSARY.md');

  if (!isInsideRoot(fullPath, projectRootReal)) {
    errors.push(t(lang, 'check.glossary_missing', { path: glossaryPathRel }));
    return { exists: false, terms: [], hash: '', errors, warns };
  }

  let content;
  try {
    const realPath = fsSync.realpathSync(fullPath);
    if (!isInsideRoot(realPath, projectRootReal)) {
      errors.push(t(lang, 'check.glossary_missing', { path: glossaryPathRel }));
      return { exists: false, terms: [], hash: '', errors, warns };
    }
    content = fsSync.readFileSync(realPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      errors.push(t(lang, 'check.glossary_missing', { path: glossaryPathRel }));
      return { exists: false, terms: [], hash: '', errors, warns };
    }
    throw err;
  }

  return analyzeGlossaryContent(content, lastReview, lang);
}

/**
 * Strictly read-only ledger check. Never writes files or acquires write locks.
 */
export async function checkLedger(projectRoot, globalConfig = {}) {
  const dirName = globalConfig?.dirName || '.ledger';
  const paths = resolveProjectPaths(projectRoot, dirName);
  const config = await readProjectConfig(paths.configPath, globalConfig);
  const lang = config.lang || 'zh-CN';
  const projectRootReal = await fs.realpath(projectRoot);

  const { events, corruptLines, hash: eventsHash } = await readEvents(paths.eventsPath);
  const folded = foldEvents(events);

  const errors = [];
  const warns = [];

  for (const cl of corruptLines) {
    errors.push(t(lang, 'check.corrupt_line', {
      line: cl.lineNumber,
      snippet: cl.raw.slice(0, 80)
    }));
  }

  for (const dupId of folded.duplicateIds) {
    errors.push(t(lang, 'check.dup_id', { id: dupId }));
  }

  const maxTags = Math.min(20, Math.max(1, Number(config.maxTags) || 5));

  for (const entry of folded.entries.values()) {
    if (entry.kind === 'claim' && !entry.conditions) {
      errors.push(t(lang, 'check.claim_no_cond', { id: entry.id }));
    }

    for (const refId of entry.refs) {
      const target = folded.entries.get(refId);
      if (!target) {
        errors.push(t(lang, 'check.missing_ref', { id: entry.id, refId }));
      } else if (target.status === 'void' && !entry.allowVoidRef) {
        errors.push(t(lang, 'check.void_ref', { id: entry.id, refId }));
      }
    }

    if (entry.tags.length > maxTags) {
      warns.push(t(lang, 'check.tag_over_limit', {
        id: entry.id,
        count: entry.tags.length,
        maxTags
      }));
    }

    for (const evItem of entry.evidence) {
      const res = await validateEvidenceItem(evItem, projectRootReal, entry.id, lang);
      if (res && !res.ok) {
        if (res.level === 'error') errors.push(res.message);
        else warns.push(res.message);
      }
    }
  }

  // Check views.json staleness
  try {
    const viewsRaw = await fs.readFile(paths.viewsJsonPath, 'utf8');
    const viewsMeta = JSON.parse(viewsRaw);
    if (!viewsMeta || viewsMeta.eventsHash !== eventsHash) {
      warns.push(t(lang, 'check.views_stale'));
    }
  } catch {
    warns.push(t(lang, 'check.views_stale'));
  }

  // Glossary check if enabled
  if (config.glossary?.enabled) {
    const gRes = await inspectGlossary(projectRootReal, config.glossary.path, folded.lastGlossaryReview, lang);
    errors.push(...gRes.errors);
    warns.push(...gRes.warns);
  }

  return {
    errors,
    warns,
    eventsHash,
    entryCount: folded.entries.size
  };
}
