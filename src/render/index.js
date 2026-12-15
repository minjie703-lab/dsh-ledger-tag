import fs from 'node:fs/promises';
import path from 'node:path';
import {
  readEvents,
  foldEvents,
  readProjectConfig,
  readGlobalLessons,
  resolveProjectPaths,
  writeTextAtomic,
  writeJsonAtomic
} from '../store/index.js';
import { renderStateCard } from '../inject/index.js';
import { t } from '../i18n/index.js';

const GENERATED_MARKER = '<!-- dsh-ledger:generated';

export function hasGeneratedMarker(content) {
  return typeof content === 'string' && content.slice(0, 400).includes(GENERATED_MARKER);
}

function makeHeader(hash, lang) {
  return `${GENERATED_MARKER} hash=${hash} -->\n<!-- ${t(lang, 'render.generated_notice')} -->\n\n`;
}

function formatEntryMd(entry) {
  const lines = [`- **[${entry.id}]** (${entry.kind}, status=${entry.status}, source=${entry.source}) ${entry.text}`];
  if (entry.conditions) lines.push(`  - conditions: ${entry.conditions}`);
  if (entry.tags.length > 0) lines.push(`  - tags: ${entry.tags.join(', ')}`);
  if (entry.evidence.length > 0) lines.push(`  - evidence: ${entry.evidence.join('; ')}`);
  if (entry.statusReason) lines.push(`  - reason: ${entry.statusReason}`);
  return lines.join('\n');
}

function safeTagFileName(tagName) {
  return `tag-${tagName.replace(/[^a-zA-Z0-9._-]+/g, '_')}.md`;
}

export function buildViewsData(folded, eventsHash, config, lang, extra = {}) {
  const entries = [...folded.entries.values()];
  const header = makeHeader(eventsHash, lang);
  const files = {};

  // 1. Handover card
  const openErrors = entries.filter((e) => e.kind === 'error' && e.status !== 'void');
  const doubts = entries.filter((e) => e.status === 'doubt');
  const valids = entries.filter((e) => e.status === 'valid');
  const stateCard = renderStateCard(folded.state, config, lang);
  const handover = [
    header,
    `# ${t(lang, 'render.title_handover')}${config.title ? `: ${config.title}` : ''}`,
    '',
    `- Total entries: ${entries.length} (valid=${valids.length}, doubt=${doubts.length}, openErrors=${openErrors.length})`,
    ''
  ];
  if (stateCard) {
    handover.push(stateCard, '');
  }
  handover.push(
    `## ${t(lang, 'inject.sec_warnings').replace(/^##\s*/, '')}`,
    ...(openErrors.length ? openErrors.map(formatEntryMd) : ['_None_']),
    '',
    `## ${t(lang, 'inject.sec_doubt').replace(/^##\s*/, '')}`,
    ...(doubts.length ? doubts.map(formatEntryMd) : ['_None_']),
    '',
    `## ${t(lang, 'inject.sec_valid').replace(/^##\s*/, '')}`,
    ...(valids.length ? valids.slice(-20).map(formatEntryMd) : ['_None_']),
    ''
  );

  // Full lessons list (injection only shows a ranked subset)
  const wsLessons = [...folded.lessons.values()];
  const globalLessons = Array.isArray(extra.globalLessons) ? extra.globalLessons : [];
  if (wsLessons.length > 0 || globalLessons.length > 0) {
    handover.push(`## ${t(lang, 'render.title_learnings')}`, '');
    const pushLessons = (scope, rows) => {
      if (!rows.length) return;
      handover.push(`- ${t(lang, `inject.lessons_scope_${scope}`)}`);
      for (const l of rows) {
        const hits = (l.hits || 0) > 1 ? t(lang, 'inject.lessons_hits', { hits: l.hits }) : '';
        handover.push(`  - ${l.lesson}${hits}${l.when ? `  [when: ${l.when}]` : ''}`);
      }
    };
    pushLessons('workspace', wsLessons);
    pushLessons('global', globalLessons);
    handover.push('');
  }
  files['handover.md'] = handover.join('\n');

  // 2. Paper-ready measured facts
  const measuredFacts = entries.filter((e) => e.status === 'valid' && e.source === 'measured');
  files['paper-facts.md'] = [
    header,
    `# ${t(lang, 'render.title_paper')}`,
    '',
    ...(measuredFacts.length ? measuredFacts.map(formatEntryMd) : ['_None_']),
    ''
  ].join('\n');

  // 3. Errors list
  const errorEntries = entries.filter((e) => e.kind === 'error');
  files['errors.md'] = [
    header,
    `# ${t(lang, 'render.title_errors')}`,
    '',
    ...(errorEntries.length ? errorEntries.map(formatEntryMd) : ['_None_']),
    ''
  ].join('\n');

  // 4. Topic views by tag
  for (const tag of folded.tags.values()) {
    const tagged = entries.filter((e) => e.tags.includes(tag.name));
    if (tagged.length === 0 && tag.deprecated) continue;
    const fname = safeTagFileName(tag.name);
    files[fname] = [
      header,
      `# ${t(lang, 'render.title_topic', { tag: `${tag.name} (${tag.zh})` })}`,
      '',
      ...(tagged.length ? tagged.map(formatEntryMd) : ['_None_']),
      ''
    ].join('\n');
  }

  const viewsJson = {
    v: 1,
    generatedAt: new Date().toISOString(),
    eventsHash,
    fileNames: Object.keys(files),
    counts: {
      total: entries.length,
      valid: valids.length,
      doubt: doubts.length,
      openErrors: openErrors.length,
      measuredValid: measuredFacts.length
    }
  };

  return { files, viewsJson };
}

async function writeViewFileSafely(targetPath, content, lang) {
  try {
    const existing = await fs.readFile(targetPath, 'utf8');
    if (!hasGeneratedMarker(existing)) {
      throw new Error(t(lang, 'render.export_conflict', { filePath: targetPath }));
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  await writeTextAtomic(targetPath, content);
}

export async function renderViews(projectRoot, globalConfig = {}, exportDir = null) {
  const dirName = globalConfig?.dirName || '.ledger';
  const paths = resolveProjectPaths(projectRoot, dirName);
  const config = await readProjectConfig(paths.configPath, globalConfig);
  const lang = config.lang || 'zh-CN';
  const projectRootReal = await fs.realpath(projectRoot);

  const { events, hash: eventsHash } = await readEvents(paths.eventsPath);
  const folded = foldEvents(events);
  const globalLessons = config.lessons?.globalEnabled ? await readGlobalLessons() : [];
  const { files, viewsJson } = buildViewsData(folded, eventsHash, config, lang, { globalLessons });

  if (exportDir) {
    const resolvedTarget = path.resolve(projectRootReal, exportDir);
    if (resolvedTarget !== projectRootReal && !resolvedTarget.startsWith(projectRootReal + path.sep)) {
      throw new Error(t(lang, 'render.export_outside_root', { targetDir: exportDir }));
    }
    await fs.mkdir(resolvedTarget, { recursive: true });
    const realTarget = await fs.realpath(resolvedTarget);
    if (realTarget !== projectRootReal && !realTarget.startsWith(projectRootReal + path.sep)) {
      throw new Error(t(lang, 'render.export_outside_root', { targetDir: exportDir }));
    }

    for (const [name, content] of Object.entries(files)) {
      await writeViewFileSafely(path.join(realTarget, name), content, lang);
    }
    return {
      exported: true,
      targetDir: realTarget,
      fileCount: Object.keys(files).length,
      hash: eventsHash,
      files: Object.keys(files)
    };
  }

  await fs.mkdir(paths.viewsDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeViewFileSafely(path.join(paths.viewsDir, name), content, lang);
  }
  await writeJsonAtomic(paths.viewsJsonPath, viewsJson);

  return {
    exported: false,
    viewsDir: paths.viewsDir,
    fileCount: Object.keys(files).length,
    hash: eventsHash,
    files: Object.keys(files)
  };
}
