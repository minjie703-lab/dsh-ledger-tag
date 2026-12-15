import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { apply, Config } from '../src/index.js';
import { createToolDefinitions } from '../src/tools/index.js';
import { jsonSchemaToParameterSpec } from '../src/tools/params.js';
import { buildInjectionText, buildInjectionTextSync, renderStateCard, renderLessonsBlock } from '../src/inject/index.js';
import { readEvents, foldEvents } from '../src/store/index.js';
import { validateNewEntry, validateEvidenceItem } from '../src/validate/index.js';

async function makeEnv() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ledger-upgrade-'));
  const dshHome = path.join(base, 'dsh-home');
  const projectDir = path.join(base, 'project');
  await fs.mkdir(dshHome, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });
  process.env.DSH_HOME = dshHome;
  return { base, dshHome, projectDir };
}

function toolMap(tools) {
  const m = new Map();
  for (const tl of tools) m.set(tl.name, tl);
  return m;
}

test('jsonSchemaToParameterSpec converts JSON-schema parameters into DSH value-schema map', () => {
  const spec = jsonSchemaToParameterSpec({
    type: 'object',
    properties: {
      a: { type: 'string', description: 'A' },
      b: {
        type: 'array',
        items: {
          type: 'object',
          properties: { n: { type: 'string' }, m: { type: 'integer' } },
          required: ['n']
        }
      },
      c: {},
      d: { type: 'string', enum: ['x', 'y'] }
    },
    required: ['a', 'b']
  });
  assert.deepEqual(spec, {
    a: { type: 'string', description: 'A', required: true },
    b: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { n: { type: 'string', required: true }, m: { type: 'integer' } }
      }
    },
    c: { type: 'json' },
    d: { type: 'string', enum: ['x', 'y'] }
  });
  // Already a property map passes through unchanged.
  const map = { x: { type: 'string' } };
  assert.equal(jsonSchemaToParameterSpec(map), map);
});

test('plugin apply registers all 11 tools with DSH property-map parameters', async () => {
  const registered = new Map();
  const ctx = {
    systemPrompt: { context: () => {} },
    tools: { register: (tl) => registered.set(tl.name, tl) },
    __defineTool: (def) => def
  };
  await apply(ctx, {});
  assert.equal(registered.size, 11);
  assert.equal(registered.has('ledger_status'), true);
  for (const [name, def] of registered) {
    assert.equal(def.parameters && typeof def.parameters, 'object', name);
    assert.equal(Array.isArray(def.parameters), false, `${name}: parameters must be a property map`);
    assert.equal('type' in def.parameters, false, `${name}: parameters must not be a raw JSON schema`);
  }
  const add = registered.get('ledger_add');
  assert.equal(add.parameters.kind.required, true);
  assert.equal(add.parameters.source.required, true);
  assert.equal(add.parameters.conditions.required, undefined);
  assert.equal(add.parameters.kind.enum.includes('event'), true);
  assert.equal(add.parameters.source.enum.includes('model'), true);
});

test('ledger_status creates, partially updates, and renders the state card', async () => {
  const { projectDir } = await makeEnv();
  const tools = toolMap(createToolDefinitions({ dirName: '.ledger' }));
  await tools.get('ledger_init').execute({ confirmed: true, title: 'StatusProj' }, { cwd: projectDir });

  // Empty state
  const empty = await tools.get('ledger_status').execute({}, { cwd: projectDir });
  assert.match(empty, /项目状态为空/);

  // Create
  const r1 = await tools.get('ledger_status').execute({
    doing: '做实验 A',
    next: '跑 B',
    warnings: ['注意 W1', '注意 W2']
  }, { cwd: projectDir });
  assert.match(r1, /已更新项目状态（doing, next, warnings）/);
  assert.match(r1, /## 项目档案（StatusProj）/);
  assert.match(r1, /正在做：做实验 A/);
  assert.match(r1, /下一步：跑 B/);
  assert.match(r1, /注意：注意 W1；注意 W2/);

  // Partial update keeps other fields
  await tools.get('ledger_status').execute({ doing: '做实验 B' }, { cwd: projectDir });
  const { events } = await readEvents(path.join(projectDir, '.ledger', 'events.jsonl'));
  const state = foldEvents(events).state;
  assert.equal(state.doing, '做实验 B');
  assert.equal(state.next, '跑 B');
  assert.deepEqual(state.warnings, ['注意 W1', '注意 W2']);
  assert.match(state.updated, /^\d{4}-\d{2}-\d{2}$/);

  // Read-only view includes updated date
  const r2 = await tools.get('ledger_status').execute({}, { cwd: projectDir });
  assert.match(r2, /做实验 B/);
  assert.match(r2, /状态更新：\d{4}-\d{2}-\d{2}/);

  // warnings: [] clears the list
  await tools.get('ledger_status').execute({ warnings: [] }, { cwd: projectDir });
  const after = foldEvents((await readEvents(path.join(projectDir, '.ledger', 'events.jsonl'))).events).state;
  assert.deepEqual(after.warnings, []);

  // ledger_add accepts kind=event and source=model
  const add = await tools.get('ledger_add').execute({
    kind: 'event', text: '2026-12-15 迁移演练', source: 'model'
  }, { cwd: projectDir });
  assert.match(add, /已追加条目/);
  const all = foldEvents((await readEvents(path.join(projectDir, '.ledger', 'events.jsonl'))).events);
  const added = [...all.entries.values()].find((e) => e.text === '2026-12-15 迁移演练');
  assert.equal(added.kind, 'event');
  assert.equal(added.source, 'model');
});

test('validation accepts event/model and rejects unknown values with updated messages', () => {
  const folded = { entries: new Map(), tags: new Map([['data', { name: 'data', deprecated: false }]]) };
  const ok = validateNewEntry({ kind: 'event', text: 'x', source: 'model' }, folded, { maxTags: 5 });
  assert.equal(ok.ok, true);
  const badKind = validateNewEntry({ kind: 'nope', text: 'x', source: 'user' }, folded, { maxTags: 5 });
  assert.match(badKind.error, /event/);
  const badSource = validateNewEntry({ kind: 'note', text: 'x', source: 'nope' }, folded, { maxTags: 5 });
  assert.match(badSource.error, /model/);
});

test('evidence validator treats note: prefix as a quote, not a path', async () => {
  const r = await validateEvidenceItem('note: S-Function 端口/源码核对', 'C:\\proj', 'L0001', 'zh-CN');
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'quote');
  const r2 = await validateEvidenceItem('note: plain note no slash', 'C:\\proj', 'L0001', 'zh-CN');
  assert.equal(r2.ok, true);
  assert.equal(r2.kind, 'quote');
});

test('injection renders state card, ranked/capped lessons, and glossary summary', async () => {
  const { projectDir } = await makeEnv();
  const tools = toolMap(createToolDefinitions({ dirName: '.ledger' }));
  await tools.get('ledger_init').execute({
    confirmed: true,
    title: 'InjectProj',
    enableLessons: true,
    enableGlossary: true
  }, { cwd: projectDir });
  await tools.get('ledger_config').execute({ action: 'set', key: 'lessons.globalEnabled', value: true }, { cwd: projectDir });
  await tools.get('ledger_config').execute({ action: 'set', key: 'glossary.path', value: 'docs/术语表.md' }, { cwd: projectDir });

  // State card (state title wins over config title)
  await tools.get('ledger_status').execute({
    title: '标题二',
    doing: '状态D',
    next: '状态N',
    warnings: ['警告1', '警告2']
  }, { cwd: projectDir });

  // Entries: one valid claim (cond), one open error, one doubt
  await tools.get('ledger_add').execute({
    kind: 'claim', text: '结论甲', source: 'model', conditions: '在闭环模型上', tags: ['data']
  }, { cwd: projectDir });
  await tools.get('ledger_add').execute({
    kind: 'error', text: '坑乙', source: 'inferred'
  }, { cwd: projectDir });
  await tools.get('ledger_add').execute({
    kind: 'note', text: '疑丙', source: 'user'
  }, { cwd: projectDir });
  await tools.get('ledger_update').execute({ id: 'L0003', status: 'doubt', reason: '待确认' }, { cwd: projectDir });

  // Lessons: 5 workspace (one user-sourced), 1 global, 1 session
  const addLesson = (args) => tools.get('ledger_lesson').execute(args, { cwd: projectDir });
  await addLesson({ scope: 'workspace', when: 'A1', lesson: '当运行构建时，先清理缓存', source: 'model' });
  await addLesson({ scope: 'workspace', when: 'A2', lesson: '当改配置前，先备份文件', source: 'user' });
  await addLesson({ scope: 'workspace', when: 'A3', lesson: '当合并前，先跑测试', source: 'model' });
  await addLesson({ scope: 'workspace', when: 'A4', lesson: '当发布前，先看变更记录', source: 'inferred' });
  await addLesson({ scope: 'workspace', when: 'A5', lesson: '当改文档时，先对术语表', source: 'model' });
  // hit the first workspace lesson twice (hits count = 2)
  await addLesson({ scope: 'workspace', when: 'A1', lesson: '当运行构建时，先清理缓存', source: 'model' });
  await addLesson({ scope: 'workspace', when: 'A1', lesson: '当运行构建时，先清理缓存', source: 'model' });
  await addLesson({ scope: 'global', when: 'G1', lesson: '当跨项目运行时，先查记忆库', source: 'user' });
  await tools.get('ledger_lesson').execute({
    scope: 'session', when: 'S1', lesson: '当本对话收尾时，先做沉淀', source: 'user'
  }, { cwd: projectDir, agent: { session: { id: 'sess-1' } } });

  // Glossary file: one sourced term, one missing-source term
  await fs.mkdir(path.join(projectDir, 'docs'), { recursive: true });
  const gpath = path.join(projectDir, 'docs', '术语表.md');
  await fs.writeFile(gpath,
    '| 叫法 | 说明 | 出处 | 废弃的叫法 |\n|---|---|---|---|\n| 双滤波 | 两个滤波器 | docs/a.md | — |\n| 坏词 | 缺出处 | — | — |\n',
    'utf8');

  const text = await buildInjectionText(projectDir, { dirName: '.ledger' }, 'sess-1');
  assert.match(text, /## 项目档案（标题二）/);
  // Priority order: state -> glossary -> lessons -> detail blocks.
  assert.ok(text.indexOf('## 项目档案') < text.indexOf('## 术语表'));
  assert.ok(text.indexOf('## 术语表') < text.indexOf('## 学到的东西'));
  assert.ok(text.indexOf('## 学到的东西') < text.indexOf('## 警告与未决错误'));
  assert.ok(text.indexOf('## 警告与未决错误') < text.indexOf('## 最近有效（valid）结论'));
  assert.match(text, /正在做：状态D/);
  assert.match(text, /下一步：状态N/);
  assert.match(text, /注意：警告1；警告2/);
  assert.match(text, /## 警告与未决错误/);
  assert.match(text, /\[L0002\] \(valid\) 坑乙/);
  assert.match(text, /## 待核实（doubt）条目/);
  assert.match(text, /\[L0003\] 疑丙/);
  assert.match(text, /## 最近有效（valid）结论/);
  assert.match(text, /\[L0001\] \(claim\/model\) 结论甲/);

  // Lessons: heading + scopes + caps (workspace 3, global 1, session 1); user lesson ranked first.
  assert.match(text, /## 学到的东西（下次别再犯）/);
  const lessonsPart = text.slice(text.indexOf('## 学到的东西（下次别再犯）'), text.indexOf('## 警告与未决错误'));
  const wsStart = lessonsPart.indexOf('本工作区：');
  const wsEnd = lessonsPart.indexOf('跨工作区：');
  const wsLines = lessonsPart.slice(wsStart, wsEnd).split('\n').filter((l) => l.trim().startsWith('- '));
  assert.equal(wsLines.length, 3);
  assert.match(wsLines[0], /当改配置前，先备份文件/); // user-sourced first
  assert.match(wsLines.join('\n'), /当运行构建时，先清理缓存（×2）/); // hits marker
  assert.doesNotMatch(wsLines.join('\n'), /当合并前/); // 4th lesson cut by cap
  assert.match(lessonsPart, /跨工作区：\n\s+- 当跨项目运行时，先查记忆库/);
  assert.match(lessonsPart, /本对话：\n\s+- 当本对话收尾时，先做沉淀/);

  // Glossary: 2 terms, 1 sourced, missing listed, never reviewed suffix
  assert.match(text, /## 术语表（登记闸）/);
  assert.match(text, /共 2 条，出处齐全 1\/2；上次复核 未复核，\*\*未复核或有改动——用词前先读一遍\*\*/);
  assert.match(text, /缺出处（未登记）：坏词/);
  assert.doesNotMatch(text, /坏词.*坏词/);

  // Formal review impossible with missing source
  const rejected = await tools.get('ledger_glossary').execute({ action: 'review' }, { cwd: projectDir });
  assert.match(rejected, /复核未通过/);

  // Fix glossary and review → summary shows date, no change suffix
  await fs.writeFile(gpath,
    '| 叫法 | 说明 | 出处 | 废弃的叫法 |\n|---|---|---|---|\n| 双滤波 | 两个滤波器 | docs/a.md | — |\n',
    'utf8');
  const passed = await tools.get('ledger_glossary').execute({ action: 'review' }, { cwd: projectDir });
  assert.match(passed, /复核通过/);
  const text2 = await buildInjectionText(projectDir, { dirName: '.ledger' }, 'sess-1');
  assert.match(text2, /共 1 条，出处齐全 1\/1；上次复核 \d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(text2, /未复核或有改动/);

  // Budget truncation still applies
  const small = await buildInjectionText(projectDir, { dirName: '.ledger', injectMaxChars: 400 }, 'sess-1');
  assert.ok(small.length <= 400, `injection length ${small.length} exceeds 400`);
});

test('renderViews handover includes state card and full lessons list', async () => {
  const { projectDir } = await makeEnv();
  const tools = toolMap(createToolDefinitions({ dirName: '.ledger' }));
  await tools.get('ledger_init').execute({
    confirmed: true, title: 'ViewProj', enableLessons: true
  }, { cwd: projectDir });
  await tools.get('ledger_status').execute({ doing: '视图D', next: '视图N', warnings: ['视图W'] }, { cwd: projectDir });
  for (let i = 1; i <= 5; i += 1) {
    await tools.get('ledger_lesson').execute({
      scope: 'workspace', when: `W${i}`, lesson: `当条件${i}满足时，执行动作${i}`
    }, { cwd: projectDir });
  }
  await tools.get('ledger_render').execute({}, { cwd: projectDir });
  const handover = await fs.readFile(path.join(projectDir, '.ledger', 'views', 'handover.md'), 'utf8');
  assert.match(handover, /## 项目档案（ViewProj）/);
  assert.match(handover, /正在做：视图D/);
  assert.match(handover, /注意：视图W/);
  assert.match(handover, /## 学到的（全部）/);
  for (let i = 1; i <= 5; i += 1) assert.match(handover, new RegExp(`当条件${i}满足时，执行动作${i}`));
});

test('renderStateCard/renderLessonsBlock handle empty inputs', () => {
  assert.equal(renderStateCard(null), '');
  assert.equal(renderStateCard({ doing: '', next: '', warnings: [] }, { title: 'X' }), '');
  assert.equal(renderLessonsBlock({ session: [], workspace: [], global: [] }), '');
});

test('systemPrompt.context text() returns a synchronous string matching buildInjectionText', async () => {
  const { projectDir } = await makeEnv();
  const contexts = [];
  const ctx = {
    systemPrompt: { context: (def) => contexts.push(def) },
    tools: { register: () => {} },
    __defineTool: (def) => def
  };
  apply(ctx, { dirName: '.ledger' });
  assert.equal(contexts.length, 1);

  // Without .ledger: must synchronously return empty string (not a Promise)
  const emptyOut = contexts[0].text({ agent: { session: { header: { cwd: projectDir, id: 's1' } } } });
  assert.equal(typeof emptyOut, 'string');
  assert.equal(emptyOut, '');
  assert.equal(emptyOut.indexOf('x'), -1);

  // With initialized + trusted .ledger: sync text() must equal async buildInjectionText()
  const tools = toolMap(createToolDefinitions({ dirName: '.ledger' }));
  await tools.get('ledger_init').execute({
    confirmed: true, title: 'SyncProj', enableLessons: true, enableGlossary: true
  }, { cwd: projectDir });
  await tools.get('ledger_status').execute({ doing: '同步注入测试', next: '验证 DSH' }, { cwd: projectDir });

  const syncOut = contexts[0].text({ agent: { session: { header: { cwd: projectDir, id: 's1' } } } });
  const asyncOut = await buildInjectionText(projectDir, { dirName: '.ledger' }, 's1');
  assert.equal(typeof syncOut, 'string');
  assert.equal(syncOut, asyncOut);
  assert.equal(buildInjectionTextSync(projectDir, { dirName: '.ledger' }, 's1'), asyncOut);
  assert.ok(syncOut.indexOf('同步注入测试') >= 0);
});
