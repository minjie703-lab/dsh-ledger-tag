import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_TAGS,
  DEFAULT_CONFIG,
  findProjectRoot,
  resolveProjectPaths,
  readProjectConfig,
  writeProjectConfig,
  updateProjectConfig,
  readEvents,
  foldEvents,
  withEventsLock,
  computeNextId,
  trustProject,
  untrustProject,
  isTrusted,
  addSessionLesson,
  addWorkspaceLesson,
  addGlobalLesson
} from '../store/index.js';
import {
  VALID_STATUSES,
  validateNewEntry,
  validateLessonInput,
  checkLedger,
  inspectGlossary
} from '../validate/index.js';
import { renderViews } from '../render/index.js';
import { renderStateCard } from '../inject/index.js';
import { t } from '../i18n/index.js';

function getCwd(exec, fallbackCwd) {
  return exec?.cwd || exec?.agent?.session?.header?.cwd || fallbackCwd || process.cwd();
}

function requireProjectRoot(cwd, globalConfig) {
  const dirName = globalConfig?.dirName || DEFAULT_CONFIG.dirName;
  const root = findProjectRoot(cwd, dirName);
  if (!root) {
    const lang = globalConfig?.lang || DEFAULT_CONFIG.lang;
    throw new Error(t(lang, 'err.no_project_root', { dirName }));
  }
  return root;
}

export function createToolDefinitions(globalConfig = {}, fallbackCwd = null) {
  const lang = globalConfig?.lang || DEFAULT_CONFIG.lang;
  const dirName = globalConfig?.dirName || DEFAULT_CONFIG.dirName;

  const tools = [
    {
      name: 'ledger_init',
      description: 'Initialize a new dsh-ledger-tag conclusion ledger in the current working directory (2-step confirmation flow).',
      parameters: {
        type: 'object',
        properties: {
          confirmed: { type: 'boolean', description: 'Must be true after user confirms the 5 setup questions.' },
          title: { type: 'string', description: 'Project title or type.' },
          tags: {
            type: 'array',
            description: 'Optional custom initial tags ({name, zh, desc}). Omit or leave empty to use the 7 default tags.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                zh: { type: 'string' },
                desc: { type: 'string' }
              },
              required: ['name']
            }
          },
          enableLessons: { type: 'boolean', description: 'Enable lessons feature (default false).' },
          enableGlossary: { type: 'boolean', description: 'Enable glossary feature (default false).' }
        }
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const existing = findProjectRoot(cwd, dirName);
        if (existing) {
          return t(lang, 'err.already_initialized', { existingRoot: existing });
        }

        if (args.confirmed !== true) {
          return t(lang, 'init.confirm_prompt');
        }

        const paths = resolveProjectPaths(cwd, dirName);
        await fs.mkdir(paths.ledgerDir, { recursive: true });

        const initialTags = Array.isArray(args.tags) && args.tags.length > 0
          ? args.tags.map((tg) => ({
            name: String(tg.name).trim(),
            zh: String(tg.zh || tg.name).trim(),
            desc: String(tg.desc || '').trim()
          })).filter((tg) => tg.name)
          : DEFAULT_TAGS;

        await withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ append }) => {
          for (const tg of initialTags) {
            await append({
              type: 'tag_added',
              name: tg.name,
              zh: tg.zh,
              desc: tg.desc
            });
          }
        });

        const projectCfg = {
          title: typeof args.title === 'string' ? args.title.trim() : '',
          lessons: {
            enabled: Boolean(args.enableLessons)
          },
          glossary: {
            enabled: Boolean(args.enableGlossary)
          }
        };
        await writeProjectConfig(paths.configPath, paths.configLockPath, projectCfg);
        const realRoot = await trustProject(cwd);

        return t(lang, 'init.success', {
          ledgerDir: paths.ledgerDir,
          title: projectCfg.title || path.basename(cwd),
          realRoot,
          tagCount: initialTags.length
        });
      }
    },

    {
      name: 'ledger_add',
      description: 'Append a new conclusion entry (claim, experiment, error, decision, event, or note) to the ledger.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['claim', 'experiment', 'error', 'decision', 'event', 'note'] },
          text: { type: 'string' },
          source: { type: 'string', enum: ['measured', 'synthetic', 'inferred', 'user', 'model'], description: 'measured=真实测量；model=模型/仿真实跑；synthetic=合成数据；inferred=推断；user=用户说的' },
          conditions: { type: 'string', description: 'Required when kind=claim.' },
          evidence: { type: 'array', items: { type: 'string' } },
          refs: { type: 'array', items: { type: 'string' } },
          allowVoidRef: { type: 'boolean' },
          voidRefReason: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } }
        },
        required: ['kind', 'text', 'source']
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;

        return withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ events, folded, append }) => {
          const v = validateNewEntry(args, folded, cfg, effLang);
          if (!v.ok) {
            return `Error: ${v.error}`;
          }
          const id = computeNextId(events, 'entry_added', 'L');
          await append({
            type: 'entry_added',
            id,
            ...v.entry
          });
          return t(effLang, 'add.success', {
            id,
            kind: v.entry.kind,
            source: v.entry.source,
            tags: v.entry.tags.join(', ') || '-'
          });
        });
      }
    },

    {
      name: 'ledger_update',
      description: 'Change the status of an existing entry (valid, doubt, or void) by appending a status_changed event.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['valid', 'doubt', 'void'] },
          reason: { type: 'string' },
          superseded_by: { type: 'string' }
        },
        required: ['id', 'status', 'reason']
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;

        const targetId = typeof args.id === 'string' ? args.id.trim() : '';
        const status = args.status;
        const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
        const supersededBy = typeof args.superseded_by === 'string' ? args.superseded_by.trim() : '';

        if (!VALID_STATUSES.has(status)) {
          return `Error: ${t(effLang, 'update.status_invalid')}`;
        }
        if (!reason) {
          return `Error: ${t(effLang, 'update.reason_required')}`;
        }

        return withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ folded, append }) => {
          if (!folded.entries.has(targetId)) {
            return `Error: ${t(effLang, 'err.entry_not_found', { id: targetId })}`;
          }
          await append({
            type: 'status_changed',
            target_id: targetId,
            status,
            reason,
            superseded_by: supersededBy
          });
          return t(effLang, 'update.success', { id: targetId, status });
        });
      }
    },

    {
      name: 'ledger_status',
      description: 'Update or view the project state card (doing / next / warnings). The card is injected into every session; call with fields to set them.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Project title shown on the state card.' },
          doing: { type: 'string', description: 'What is being worked on right now.' },
          next: { type: 'string', description: 'Next steps.' },
          warnings: { type: 'array', items: { type: 'string' }, description: 'Cautions to keep in mind (replaces the whole list when provided).' }
        }
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;
        const fields = ['title', 'doing', 'next', 'warnings'].filter((k) => args[k] !== undefined);

        if (fields.length === 0) {
          const { events } = await readEvents(paths.eventsPath);
          const folded = foldEvents(events);
          const card = renderStateCard(folded.state, cfg, effLang, { showUpdated: true });
          return card || t(effLang, 'status.empty');
        }

        let saved;
        await withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ folded, append }) => {
          const cur = folded.state || { title: '', doing: '', next: '', warnings: [] };
          const nextState = {
            title: args.title !== undefined ? String(args.title) : (cur.title || ''),
            doing: args.doing !== undefined ? String(args.doing) : (cur.doing || ''),
            next: args.next !== undefined ? String(args.next) : (cur.next || ''),
            warnings: args.warnings !== undefined
              ? (Array.isArray(args.warnings) ? args.warnings.map((w) => String(w)) : [])
              : (cur.warnings || [])
          };
          const now = new Date();
          const updated = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          saved = { ...nextState, updated };
          await append({ type: 'state_set', ...nextState, updated });
        });

        const card = renderStateCard(saved, cfg, effLang, { showUpdated: true });
        return `${t(effLang, 'status.updated', { fields: fields.join(', ') })}\n${card}`;
      }
    },

    {
      name: 'ledger_query',
      description: 'Query ledger entries by id, keyword, status, tag, source, untagged, or time range with pagination.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          keyword: { type: 'string' },
          status: { type: 'string', enum: ['valid', 'doubt', 'void'] },
          tag: { type: 'string' },
          untagged: { type: 'boolean' },
          source: { type: 'string', enum: ['measured', 'synthetic', 'inferred', 'user', 'model'] },
          from: { type: 'string', description: 'ISO timestamp lower bound (inclusive).' },
          to: { type: 'string', description: 'ISO timestamp upper bound (inclusive).' },
          page: { type: 'number', description: '1-based page number (default 1).' },
          pageSize: { type: 'number', description: 'Items per page (default 20, max 20).' }
        }
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;

        const { events } = await readEvents(paths.eventsPath);
        const folded = foldEvents(events);
        let list = [...folded.entries.values()];

        if (args.id) {
          list = list.filter((e) => e.id === args.id);
        }
        if (args.status) {
          list = list.filter((e) => e.status === args.status);
        }
        if (args.tag) {
          list = list.filter((e) => e.tags.includes(args.tag));
        }
        if (args.untagged) {
          list = list.filter((e) => e.tags.length === 0);
        }
        if (args.source) {
          list = list.filter((e) => e.source === args.source);
        }
        if (args.keyword) {
          const kw = String(args.keyword).toLowerCase();
          list = list.filter((e) =>
            e.text.toLowerCase().includes(kw) ||
            e.conditions.toLowerCase().includes(kw) ||
            e.tags.some((tg) => tg.toLowerCase().includes(kw))
          );
        }
        if (args.from) {
          const fromMs = Date.parse(args.from);
          if (!Number.isNaN(fromMs)) list = list.filter((e) => Date.parse(e.at) >= fromMs);
        }
        if (args.to) {
          const toMs = Date.parse(args.to);
          if (!Number.isNaN(toMs)) list = list.filter((e) => Date.parse(e.at) <= toMs);
        }

        if (list.length === 0) {
          return t(effLang, 'query.empty');
        }

        const pageSize = Math.min(20, Math.max(1, Number(args.pageSize) || 20));
        const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
        const page = Math.min(totalPages, Math.max(1, Number(args.page) || 1));
        const start = (page - 1) * pageSize;
        const slice = list.slice(start, start + pageSize);

        const lines = [t(effLang, 'query.summary', {
          total: list.length,
          page,
          totalPages,
          pageSize
        })];
        for (const e of slice) {
          lines.push(`- [${e.id}] (${e.kind} | ${e.status} | ${e.source}) ${e.text}` +
            (e.conditions ? ` | cond: ${e.conditions}` : '') +
            (e.tags.length ? ` | tags: [${e.tags.join(', ')}]` : '') +
            (e.evidence.length ? ` | evidence: [${e.evidence.join('; ')}]` : ''));
        }
        return lines.join('\n');
      }
    },

    {
      name: 'ledger_tag',
      description: 'Manage tag vocabulary (list, add, deprecate) and assign/remove tags on existing entries.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'deprecate', 'assign'] },
          name: { type: 'string' },
          zh: { type: 'string' },
          desc: { type: 'string' },
          reason: { type: 'string' },
          target_id: { type: 'string' },
          add: { type: 'array', items: { type: 'string' } },
          remove: { type: 'array', items: { type: 'string' } }
        },
        required: ['action']
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;
        const action = args.action;

        if (action === 'list') {
          const { events } = await readEvents(paths.eventsPath);
          const folded = foldEvents(events);
          if (folded.tags.size === 0) return t(effLang, 'tag.list_empty');
          return [...folded.tags.values()]
            .map((tg) => `- ${tg.name} (${tg.zh})${tg.deprecated ? ' [DEPRECATED]' : ''}: ${tg.desc}`)
            .join('\n');
        }

        if (action === 'add') {
          const name = typeof args.name === 'string' ? args.name.trim() : '';
          const zh = typeof args.zh === 'string' ? args.zh.trim() : name;
          const desc = typeof args.desc === 'string' ? args.desc.trim() : '';
          if (!name) return `Error: ${t(effLang, 'err.invalid_param', { name: 'name', reason: 'empty' })}`;

          return withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ folded, append }) => {
            if (folded.tags.has(name)) {
              return `Error: ${t(effLang, 'tag.exists', { name })}`;
            }
            await append({ type: 'tag_added', name, zh, desc });
            return t(effLang, 'tag.added_review_instructions', { name, zh, desc });
          });
        }

        if (action === 'deprecate') {
          const name = typeof args.name === 'string' ? args.name.trim() : '';
          const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
          if (!name) return `Error: ${t(effLang, 'err.invalid_param', { name: 'name', reason: 'empty' })}`;

          return withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ folded, append }) => {
            const existing = folded.tags.get(name);
            if (!existing) return `Error: ${t(effLang, 'tag.not_found', { name })}`;
            if (existing.deprecated) return `Error: ${t(effLang, 'tag.already_deprecated', { name })}`;
            await append({ type: 'tag_deprecated', name, reason });
            return t(effLang, 'tag.deprecated_ok', { name, reason });
          });
        }

        if (action === 'assign') {
          const targetId = typeof args.target_id === 'string' ? args.target_id.trim() : '';
          const addTags = Array.isArray(args.add) ? args.add.map((s) => String(s).trim()).filter(Boolean) : [];
          const removeTags = Array.isArray(args.remove) ? args.remove.map((s) => String(s).trim()).filter(Boolean) : [];
          const maxTags = Math.min(20, Math.max(1, Number(cfg.maxTags) || 5));

          return withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ folded, append }) => {
            const entry = folded.entries.get(targetId);
            if (!entry) return `Error: ${t(effLang, 'err.entry_not_found', { id: targetId })}`;

            for (const tg of addTags) {
              const def = folded.tags.get(tg);
              if (!def) return `Error: ${t(effLang, 'val.tag_unknown', { tag: tg })}`;
              if (def.deprecated) return `Error: ${t(effLang, 'val.tag_deprecated', { tag: tg })}`;
            }

            const nextSet = new Set(entry.tags);
            for (const tg of addTags) nextSet.add(tg);
            for (const tg of removeTags) nextSet.delete(tg);
            if (nextSet.size > maxTags) {
              return `Error: ${t(effLang, 'val.tag_too_many', { count: nextSet.size, maxTags })}`;
            }

            await append({
              type: 'tags_changed',
              target_id: targetId,
              add: addTags,
              remove: removeTags
            });
            return t(effLang, 'tag.assigned_ok', {
              targetId,
              tags: [...nextSet].join(', ')
            });
          });
        }

        return `Error: ${t(effLang, 'err.invalid_param', { name: 'action', reason: String(action) })}`;
      }
    },

    {
      name: 'ledger_check',
      description: 'Strictly read-only integrity check of the ledger (IDs, refs, claims, evidence, corrupt lines, views, glossary).',
      parameters: {
        type: 'object',
        properties: {}
      },
      async execute(_args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;

        const res = await checkLedger(root, globalConfig);
        if (res.errors.length === 0 && res.warns.length === 0) {
          return t(effLang, 'check.clean');
        }
        const lines = [t(effLang, 'check.summary', {
          errors: res.errors.length,
          warns: res.warns.length
        })];
        for (const e of res.errors) lines.push(`[ERROR] ${e}`);
        for (const w of res.warns) lines.push(`[WARN] ${w}`);
        return lines.join('\n');
      }
    },

    {
      name: 'ledger_render',
      description: 'Render derived views (handover card, paper-ready measured facts, error list, topic views) or export safely within project root.',
      parameters: {
        type: 'object',
        properties: {
          exportDir: { type: 'string', description: 'Optional relative directory inside project root to export markdown views.' }
        }
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;

        const exportDir = typeof args.exportDir === 'string' && args.exportDir.trim() ? args.exportDir.trim() : null;
        const res = await renderViews(root, globalConfig, exportDir);
        if (res.exported) {
          return t(effLang, 'render.export_success', {
            targetDir: res.targetDir,
            fileCount: res.fileCount,
            hash: res.hash
          });
        }
        return t(effLang, 'render.success', {
          viewsDir: res.viewsDir,
          fileCount: res.fileCount,
          hash: res.hash
        });
      }
    },

    {
      name: 'ledger_config',
      description: 'Get or set project ledger config, or trust/untrust the current project (trust requires prior user confirmation).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'trust', 'untrust'] },
          key: { type: 'string' },
          value: { description: 'New value for `key` (any JSON value; used with action=set).' }
        },
        required: ['action']
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;

        if (args.action === 'get') {
          const trusted = await isTrusted(root);
          return JSON.stringify({ trusted, config: cfg }, null, 2);
        }

        if (args.action === 'trust') {
          const realRoot = await trustProject(root);
          return `${t(effLang, 'config.trusted', { realRoot })} ${t(effLang, 'config.trust_confirm_hint')}`;
        }

        if (args.action === 'untrust') {
          const realRoot = await untrustProject(root);
          return t(effLang, 'config.untrusted', { realRoot });
        }

        if (args.action === 'set') {
          const key = typeof args.key === 'string' ? args.key.trim() : '';
          if (!key) return `Error: ${t(effLang, 'err.invalid_param', { name: 'key', reason: 'empty' })}`;
          const patch = {};
          const parts = key.split('.');
          if (parts.length === 2) {
            patch[parts[0]] = { [parts[1]]: args.value };
          } else {
            patch[key] = args.value;
          }
          await updateProjectConfig(paths.configPath, paths.configLockPath, patch);
          return t(effLang, 'config.updated', { key });
        }

        return `Error: ${t(effLang, 'err.invalid_param', { name: 'action', reason: String(args.action) })}`;
      }
    }
  ];

  // Registered by default; runtime behavior gated by live lessons.enabled toggle
  tools.push({
      name: 'ledger_lesson',
      description: 'Record an actionable lesson ("when A, do B") in session, workspace, or global scope.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['session', 'workspace', 'global'] },
          when: { type: 'string', description: 'Trigger condition A.' },
          lesson: { type: 'string', description: 'Concrete action B (do not start with "注意/小心/记得" without an action).' },
          evidence: { type: 'array', items: { type: 'string' } },
          source: { type: 'string', enum: ['measured', 'synthetic', 'inferred', 'user', 'model'] }
        },
        required: ['scope', 'when', 'lesson']
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const maybeRoot = findProjectRoot(cwd, dirName);
        const liveCfg = maybeRoot
          ? await readProjectConfig(resolveProjectPaths(maybeRoot, dirName).configPath, globalConfig)
          : { ...DEFAULT_CONFIG, ...globalConfig, lessons: { ...DEFAULT_CONFIG.lessons, ...(globalConfig?.lessons || {}) } };
        const effLang = liveCfg.lang || lang;

        if (!liveCfg.lessons?.enabled) {
          return `Error: ${t(effLang, 'lesson.disabled')}`;
        }

        const scope = args.scope;
        if (!['session', 'workspace', 'global'].includes(scope)) {
          return `Error: ${t(effLang, 'err.invalid_param', { name: 'scope', reason: String(scope) })}`;
        }

        const v = validateLessonInput(args, effLang);
        if (!v.ok) {
          return `Error: ${v.error}`;
        }

        const evidence = Array.isArray(args.evidence) ? args.evidence.map(String) : [];
        const source = args.source || 'user';

        if (scope === 'session') {
          const sessionId = exec?.agent?.session?.id || 'default';
          const res = addSessionLesson(sessionId, { lesson: v.lesson, when: v.when, evidence, source });
          if (res.kind === 'hit') {
            return t(effLang, 'lesson.hit', { id: res.lesson.id, hits: res.lesson.hits });
          }
          return t(effLang, 'lesson.added', { id: res.lesson.id, scope, when: v.when, lesson: v.lesson }) +
            (res.evicted ? ` ${t(effLang, 'lesson.session_evicted')}` : '');
        }

        if (scope === 'global') {
          if (!liveCfg.lessons?.globalEnabled) {
            return `Error: ${t(effLang, 'lesson.global_disabled')}`;
          }
          const res = await addGlobalLesson({ lesson: v.lesson, when: v.when, evidence, source });
          if (res.kind === 'hit') {
            return t(effLang, 'lesson.hit', { id: res.lesson.id, hits: res.lesson.hits });
          }
          return t(effLang, 'lesson.added', { id: res.lesson.id, scope, when: v.when, lesson: v.lesson });
        }

        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const res = await addWorkspaceLesson(paths.eventsPath, paths.eventsLockPath, {
          lesson: v.lesson,
          when: v.when,
          evidence,
          source
        });
        if (res.kind === 'hit') {
          return t(effLang, 'lesson.hit', { id: res.lesson.id, hits: res.lesson.hits });
        }
        return t(effLang, 'lesson.added', { id: res.lesson.id, scope, when: v.when, lesson: v.lesson });
      }
    });

  // Registered by default; runtime behavior gated by live glossary.enabled toggle
  tools.push({
      name: 'ledger_glossary',
      description: 'Inspect glossary status (read-only) or perform a formal review if no missing sources or duplicates exist.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'review'] }
        },
        required: ['action']
      },
      async execute(args = {}, exec = {}) {
        const cwd = getCwd(exec, fallbackCwd);
        const root = requireProjectRoot(cwd, globalConfig);
        const paths = resolveProjectPaths(root, dirName);
        const cfg = await readProjectConfig(paths.configPath, globalConfig);
        const effLang = cfg.lang || lang;

        if (!cfg.glossary?.enabled) {
          return `Error: ${t(effLang, 'glossary.disabled')}`;
        }

        const rootReal = await fs.realpath(root);

        if (args.action === 'status') {
          const { events } = await readEvents(paths.eventsPath);
          const folded = foldEvents(events);
          const gRes = await inspectGlossary(rootReal, cfg.glossary?.path, folded.lastGlossaryReview, effLang);
          if (gRes.errors.length === 0 && gRes.warns.length === 0) {
            return t(effLang, 'glossary.status_clean', {
              count: gRes.terms.length,
              hash: gRes.hash,
              lastAt: folded.lastGlossaryReview?.at || '-'
            });
          }
          return [
            t(effLang, 'glossary.status_dirty', { issues: gRes.errors.length + gRes.warns.length }),
            ...gRes.errors.map((e) => `[ERROR] ${e}`),
            ...gRes.warns.map((w) => `[WARN] ${w}`)
          ].join('\n');
        }

        if (args.action === 'review') {
          return withEventsLock(paths.eventsPath, paths.eventsLockPath, async ({ folded, append }) => {
            const gRes = await inspectGlossary(rootReal, cfg.glossary?.path, folded.lastGlossaryReview, effLang);
            if (gRes.errors.length > 0) {
              return t(effLang, 'glossary.review_rejected', {
                issues: gRes.errors.map((e) => `- ${e}`).join('\n')
              });
            }
            await append({
              type: 'glossary_reviewed',
              hash: gRes.hash,
              count: gRes.terms.length
            });
            return t(effLang, 'glossary.review_passed', {
              count: gRes.terms.length,
              hash: gRes.hash
            });
          });
        }

        return `Error: ${t(effLang, 'err.invalid_param', { name: 'action', reason: String(args.action) })}`;
      }
    });

  return tools;
}
