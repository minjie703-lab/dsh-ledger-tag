import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import {
  findProjectRoot,
  resolveProjectPaths,
  readProjectConfig,
  readProjectConfigSync,
  readEvents,
  readEventsSync,
  foldEvents,
  isTrusted,
  isTrustedSync,
  getSessionLessons,
  readGlobalLessons,
  readGlobalLessonsSync
} from '../store/index.js';
import { inspectGlossary, inspectGlossarySync } from '../validate/index.js';
import { t } from '../i18n/index.js';

function sanitizeLine(str, maxLen = 160) {
  const cleaned = String(str || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

const LESSON_CAPS = { session: 4, workspace: 3, global: 4 };
const LESSON_WIDTH = 110;

// Most important first: user-sourced > higher hit count > more recent.
function rankLessons(a, b) {
  const ua = a.source === 'user' ? 1 : 0;
  const ub = b.source === 'user' ? 1 : 0;
  if (ua !== ub) return ub - ua;
  if ((b.hits || 0) !== (a.hits || 0)) return (b.hits || 0) - (a.hits || 0);
  return String(b.lastHitAt || b.addedAt || '').localeCompare(String(a.lastHitAt || a.addedAt || ''));
}

/**
 * Render the project state card (title / doing / next / warnings).
 * Shared by session injection and the ledger_status tool.
 */
export function renderStateCard(state, config = {}, lang = 'zh-CN', opts = {}) {
  if (!state || typeof state !== 'object') return '';
  const title = String(state.title || config.title || '').trim() || 'ledger';
  const doing = sanitizeLine(state.doing, opts.maxLen || 100000);
  const next = sanitizeLine(state.next, opts.maxLen || 100000);
  const warnings = Array.isArray(state.warnings)
    ? state.warnings.map((w) => sanitizeLine(w, opts.maxLen || 100000)).filter(Boolean)
    : [];
  const updated = opts.showUpdated && state.updated ? String(state.updated) : '';
  if (!doing && !next && warnings.length === 0 && !updated) return '';

  const lines = [t(lang, 'inject.sec_state', { title })];
  if (doing) lines.push(`- ${t(lang, 'inject.state_doing')}${doing}`);
  if (next) lines.push(`- ${t(lang, 'inject.state_next')}${next}`);
  if (warnings.length) lines.push(`- ${t(lang, 'inject.state_warnings')}${warnings.join('；')}`);
  if (updated) lines.push(`- ${t(lang, 'inject.state_updated')}${updated}`);
  return lines.join('\n');
}

/**
 * Render the capped, ranked lessons block.
 * @param {{ session?: object[], workspace?: object[], global?: object[] }} groups
 */
export function renderLessonsBlock(groups, lang = 'zh-CN') {
  const lines = [];
  for (const scope of ['session', 'workspace', 'global']) {
    const rows = (groups?.[scope] || []).slice().sort(rankLessons).slice(0, LESSON_CAPS[scope]);
    if (rows.length === 0) continue;
    lines.push(`- ${t(lang, `inject.lessons_scope_${scope}`)}`);
    for (const r of rows) {
      const hits = (r.hits || 0) > 1 ? t(lang, 'inject.lessons_hits', { hits: r.hits }) : '';
      lines.push(`  - ${sanitizeLine(r.lesson, LESSON_WIDTH)}${hits}`);
    }
  }
  if (lines.length === 0) return '';
  return [t(lang, 'inject.sec_lessons'), ...lines].join('\n');
}

function formatGlossaryBlock(g, folded, lang) {
  if (!g.exists) return '';

  const total = g.terms.length;
  const missing = g.terms.filter((x) => !x.hasSource).map((x) => x.term);
  const seen = new Set();
  const dupes = [];
  for (const item of g.terms) {
    const key = item.term.toLowerCase();
    if (seen.has(key)) dupes.push(item.term);
    seen.add(key);
  }
  const review = folded.lastGlossaryReview;
  const changed = !review || review.hash !== g.hash;
  const when = review?.at ? String(review.at).slice(0, 10) : t(lang, 'inject.glossary_never');

  const lines = [t(lang, 'inject.sec_glossary')];
  let summary = `- ${t(lang, 'inject.glossary_summary', { count: total, ok: total - missing.length, when })}`;
  if (changed) summary += t(lang, 'inject.glossary_changed_suffix');
  lines.push(summary);
  if (missing.length) lines.push(`- ${t(lang, 'inject.glossary_missing', { terms: missing.slice(0, 8).join('、') })}`);
  if (dupes.length) lines.push(`- ${t(lang, 'inject.glossary_dupes', { terms: dupes.slice(0, 6).join('、') })}`);
  return lines.join('\n');
}

async function buildGlossaryBlock(projectRootReal, config, folded, lang) {
  if (!config.glossary?.enabled) return '';
  const g = await inspectGlossary(projectRootReal, config.glossary.path, folded.lastGlossaryReview, lang);
  return formatGlossaryBlock(g, folded, lang);
}

function buildGlossaryBlockSync(projectRootReal, config, folded, lang) {
  if (!config.glossary?.enabled) return '';
  const g = inspectGlossarySync(projectRootReal, config.glossary.path, folded.lastGlossaryReview, lang);
  return formatGlossaryBlock(g, folded, lang);
}

function assembleInjectionText(config, folded, glossaryBlock, lessonsBlock, lang) {
  const maxChars = Math.max(200, Number(config.injectMaxChars) || 1500);
  const instructions = t(lang, 'inject.instructions');
  const entries = [...folded.entries.values()];
  const stateCard = renderStateCard(folded.state, config, lang);

  // High-priority blocks first (the tail of the body is what gets truncated when over budget):
  // state card -> glossary one-liner -> lessons.
  const dataBlocks = [];
  if (stateCard) dataBlocks.push(stateCard);
  if (glossaryBlock) dataBlocks.push(glossaryBlock);
  if (lessonsBlock) dataBlocks.push(lessonsBlock);

  // Lower-priority detail blocks: warnings/unresolved errors, doubt entries, recent valid entries.
  const openErrors = entries.filter((e) => e.kind === 'error' && e.status !== 'void');
  if (openErrors.length > 0) {
    const lines = [t(lang, 'inject.sec_warnings')];
    for (const e of openErrors.slice(-10)) {
      lines.push(`- [${e.id}] (${e.status}) ${sanitizeLine(e.text)}`);
    }
    dataBlocks.push(lines.join('\n'));
  }

  const doubtEntries = entries.filter((e) => e.status === 'doubt' && e.kind !== 'error');
  if (doubtEntries.length > 0) {
    const lines = [t(lang, 'inject.sec_doubt')];
    for (const e of doubtEntries.slice(-10)) {
      lines.push(`- [${e.id}] ${sanitizeLine(e.text)}`);
    }
    dataBlocks.push(lines.join('\n'));
  }

  const validEntries = entries.filter((e) => e.status === 'valid' && e.kind !== 'error');
  if (validEntries.length > 0) {
    const lines = [t(lang, 'inject.sec_valid')];
    for (const e of validEntries.slice(-10).reverse()) {
      const cond = e.conditions ? ` (cond: ${sanitizeLine(e.conditions, 60)})` : '';
      lines.push(`- [${e.id}] (${e.kind}/${e.source}) ${sanitizeLine(e.text)}${cond}`);
    }
    dataBlocks.push(lines.join('\n'));
  }

  if (dataBlocks.length === 0) {
    return instructions;
  }

  const fenceOpen = `<ledger-data>\n${t(lang, 'inject.data_warning')}\n`;
  const fenceClose = '\n</ledger-data>';
  const prefix = `${instructions}\n\n${fenceOpen}`;
  const budgetForBody = maxChars - prefix.length - fenceClose.length;

  if (budgetForBody <= 0) {
    return instructions;
  }

  let body = dataBlocks.join('\n\n');
  if (body.length > budgetForBody) {
    body = `${body.slice(0, Math.max(0, budgetForBody - 3))}...`;
  }

  return `${prefix}${body}${fenceClose}`;
}

/**
 * Build the systemPrompt injection text for the given cwd (async version, e.g. for MCP).
 * Reads config and trust state fresh on every call.
 */
export async function buildInjectionText(cwd, globalConfig = {}, sessionId = 'default') {
  const dirName = globalConfig?.dirName || '.ledger';
  const projectRoot = findProjectRoot(cwd, dirName);
  if (!projectRoot) {
    return '';
  }

  const paths = resolveProjectPaths(projectRoot, dirName);
  const config = await readProjectConfig(paths.configPath, globalConfig);
  const lang = config.lang || 'zh-CN';

  const trusted = await isTrusted(projectRoot);
  if (!trusted) {
    return t(lang, 'inject.untrusted', { dirName });
  }

  const { events } = await readEvents(paths.eventsPath);
  const folded = foldEvents(events);

  const projectRootReal = await fs.realpath(projectRoot);
  const glossaryBlock = await buildGlossaryBlock(projectRootReal, config, folded, lang);

  let lessonsBlock = '';
  if (config.lessons?.enabled) {
    const groups = {
      session: getSessionLessons(sessionId),
      workspace: [...folded.lessons.values()],
      global: config.lessons.globalEnabled ? await readGlobalLessons() : []
    };
    lessonsBlock = renderLessonsBlock(groups, lang);
  }

  return assembleInjectionText(config, folded, glossaryBlock, lessonsBlock, lang);
}

/**
 * Synchronous version of buildInjectionText for DSH ctx.systemPrompt.context({ text }),
 * which invokes text(context) synchronously and expects a plain string.
 */
export function buildInjectionTextSync(cwd, globalConfig = {}, sessionId = 'default') {
  const dirName = globalConfig?.dirName || '.ledger';
  const projectRoot = findProjectRoot(cwd, dirName);
  if (!projectRoot) {
    return '';
  }

  const paths = resolveProjectPaths(projectRoot, dirName);
  const config = readProjectConfigSync(paths.configPath, globalConfig);
  const lang = config.lang || 'zh-CN';

  const trusted = isTrustedSync(projectRoot);
  if (!trusted) {
    return t(lang, 'inject.untrusted', { dirName });
  }

  const { events } = readEventsSync(paths.eventsPath);
  const folded = foldEvents(events);

  const projectRootReal = fsSync.realpathSync(projectRoot);
  const glossaryBlock = buildGlossaryBlockSync(projectRootReal, config, folded, lang);

  let lessonsBlock = '';
  if (config.lessons?.enabled) {
    const groups = {
      session: getSessionLessons(sessionId),
      workspace: [...folded.lessons.values()],
      global: config.lessons.globalEnabled ? readGlobalLessonsSync() : []
    };
    lessonsBlock = renderLessonsBlock(groups, lang);
  }

  return assembleInjectionText(config, folded, glossaryBlock, lessonsBlock, lang);
}
