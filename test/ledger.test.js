import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { name as pluginName, Config, apply } from '../src/index.js';
import { createToolDefinitions } from '../src/tools/index.js';
import { buildInjectionText } from '../src/inject/index.js';
import { validateEvidenceItem, checkLedger } from '../src/validate/index.js';
import { renderViews } from '../src/render/index.js';
import { readEvents, foldEvents, untrustProject, trustProject } from '../src/store/index.js';

async function makeTempEnv() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ledger-full-'));
  const dshHome = path.join(base, 'dsh-home');
  const projectDir = path.join(base, 'project');
  await fs.mkdir(dshHome, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });
  return { base, dshHome, projectDir };
}

function toolMap(tools) {
  const m = new Map();
  for (const tl of tools) m.set(tl.name, tl);
  return m;
}

test('plugin apply registers lesson and glossary tools by default and gates them at runtime', async () => {
  assert.equal(pluginName, 'ledger');
  assert.ok(Config);
  assert.deepEqual(apply.inject, ['systemPrompt', 'tools']);

  const registered = new Map();
  const ctx = {
    systemPrompt: { context: () => {} },
    tools: { register: (tl) => registered.set(tl.name, tl) },
    __defineTool: (def) => def
  };
  await apply(ctx, { lessons: { enabled: false }, glossary: { enabled: false } });
  assert.equal(registered.has('ledger_lesson'), true);
  assert.equal(registered.has('ledger_glossary'), true);
  assert.equal(registered.has('ledger_init'), true);

  const { base, dshHome, projectDir } = await makeTempEnv();
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    await registered.get('ledger_init').execute({ confirmed: true, title: 'ToggleTest' }, { cwd: projectDir });

    const offLesson = await registered.get('ledger_lesson').execute({
      scope: 'workspace',
      when: 'test',
      lesson: 'do test'
    }, { cwd: projectDir });
    assert.match(offLesson, /未启用教训功能/);

    const offGlossary = await registered.get('ledger_glossary').execute({ action: 'status' }, { cwd: projectDir });
    assert.match(offGlossary, /未启用术语表功能/);

    // Toggle on via ledger_config set without restarting plugin
    await registered.get('ledger_config').execute({ action: 'set', key: 'lessons.enabled', value: true }, { cwd: projectDir });
    const onLesson = await registered.get('ledger_lesson').execute({
      scope: 'workspace',
      when: '运行测试时',
      lesson: '先确认临时目录已清理'
    }, { cwd: projectDir });
    assert.match(onLesson, /已记录教训/);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('ledger_init two-step flow, nested rejection, and whitelist/validation rules', async () => {
  const { base, dshHome, projectDir } = await makeTempEnv();
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    const tools = toolMap(createToolDefinitions({ lang: 'zh-CN' }, projectDir));

    // Step 1: unconfirmed creates NO files
    const r1 = await tools.get('ledger_init').execute({}, { cwd: projectDir });
    assert.match(r1, /尚未创建账本/);
    await assert.rejects(() => fs.stat(path.join(projectDir, '.ledger')));

    // Step 2: confirmed creates .ledger, config.json, events.jsonl, and trusts realpath
    const r2 = await tools.get('ledger_init').execute({ confirmed: true, title: 'Demo' }, { cwd: projectDir });
    assert.match(r2, /账本已初始化/);
    const subDir = path.join(projectDir, 'packages', 'sub');
    await fs.mkdir(subDir, { recursive: true });

    // Nested init in descendant must be rejected
    const rNested = await tools.get('ledger_init').execute({ confirmed: true }, { cwd: subDir });
    assert.match(rNested, /拒绝嵌套建库/);

    // Write-time validation: claim without conditions rejected
    const rBadClaim = await tools.get('ledger_add').execute({
      kind: 'claim',
      text: 'Latency is 5ms',
      source: 'measured'
    }, { cwd: projectDir });
    assert.match(rBadClaim, /必须填写 conditions/);

    // Whitelist: model passing internal id/status/at is ignored
    const rGood = await tools.get('ledger_add').execute({
      id: 'L9999',
      status: 'void',
      at: '1999-01-01T00:00:00Z',
      kind: 'claim',
      text: 'Latency is 5ms',
      source: 'measured',
      conditions: 'P95 on localhost',
      tags: ['design']
    }, { cwd: projectDir });
    assert.match(rGood, /L0001/);

    // Void entry and void ref check
    await tools.get('ledger_update').execute({
      id: 'L0001',
      status: 'void',
      reason: 'Superseded by new benchmark'
    }, { cwd: projectDir });

    const rVoidRef = await tools.get('ledger_add').execute({
      kind: 'note',
      text: 'Follow-up note',
      source: 'user',
      refs: ['L0001']
    }, { cwd: projectDir });
    assert.match(rVoidRef, /已被作废/);

    const rAllowVoid = await tools.get('ledger_add').execute({
      kind: 'note',
      text: 'Historical comparison',
      source: 'user',
      refs: ['L0001'],
      allowVoidRef: true,
      voidRefReason: 'Comparing old vs new'
    }, { cwd: projectDir });
    assert.match(rAllowVoid, /L0002/);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('ledger_tag add returns review instructions and assign folds tags_changed', async () => {
  const { base, dshHome, projectDir } = await makeTempEnv();
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    const tools = toolMap(createToolDefinitions({ lang: 'zh-CN' }, projectDir));
    await tools.get('ledger_init').execute({ confirmed: true, title: 'TagTest' }, { cwd: projectDir });
    await tools.get('ledger_add').execute({
      kind: 'note',
      text: 'Memory usage spiked',
      source: 'measured'
    }, { cwd: projectDir });

    const rAddTag = await tools.get('ledger_tag').execute({
      action: 'add',
      name: 'perf',
      zh: '性能',
      desc: '内存与延迟性能结论'
    }, { cwd: projectDir });
    assert.match(rAddTag, /要不要回看已有条目里有没有应该带上它的/);
    assert.match(rAddTag, /ledger_query/);
    assert.match(rAddTag, /assign/);

    await tools.get('ledger_tag').execute({
      action: 'assign',
      target_id: 'L0001',
      add: ['perf']
    }, { cwd: projectDir });

    const { events } = await readEvents(path.join(projectDir, '.ledger', 'events.jsonl'));
    const folded = foldEvents(events);
    assert.deepEqual(folded.entries.get('L0001').tags, ['perf']);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('evidence validation handles paths, lines, anchors, quotes, escapes, and filename-like Chinese', async () => {
  const { base, projectDir } = await makeTempEnv();
  try {
    const realRoot = await fs.realpath(projectDir);
    const docPath = path.join(projectDir, 'docs.md');
    await fs.writeFile(docPath, '# Overview\nLine 2\n## Latency Benchmark\nLine 4\n', 'utf8');

    const outsideFile = path.join(base, 'secret.txt');
    await fs.writeFile(outsideFile, 'TOP SECRET', 'utf8');

    // Valid file:line
    const rLineOk = await validateEvidenceItem('docs.md:2', realRoot, 'L0001', 'en');
    assert.equal(rLineOk.ok, true);

    // Out-of-range line -> warn
    const rLineBad = await validateEvidenceItem('docs.md:99', realRoot, 'L0001', 'en');
    assert.equal(rLineBad.ok, false);
    assert.equal(rLineBad.level, 'warn');

    // Valid anchor
    const rAnchorOk = await validateEvidenceItem('docs.md#latency-benchmark', realRoot, 'L0001', 'en');
    assert.equal(rAnchorOk.ok, true);

    // Missing anchor -> warn
    const rAnchorBad = await validateEvidenceItem('docs.md#missing-section', realRoot, 'L0001', 'en');
    assert.equal(rAnchorBad.ok, false);
    assert.equal(rAnchorBad.level, 'warn');

    // URL & quote
    assert.equal((await validateEvidenceItem('https://example.com', realRoot, 'L0001', 'en')).kind, 'url');
    assert.equal((await validateEvidenceItem('用户说这个方案可行', realRoot, 'L0001', 'en')).kind, 'quote');

    // Filename-like Chinese without path separator must be checked as file path, NOT quote!
    const rZhFile = await validateEvidenceItem('测试报告.md', realRoot, 'L0001', 'en');
    assert.equal(rZhFile.ok, false);
    assert.equal(rZhFile.level, 'error');

    // Path escaping project root -> warn (content not read)
    const rEscape = await validateEvidenceItem('../secret.txt:1', realRoot, 'L0001', 'en');
    assert.equal(rEscape.ok, false);
    assert.equal(rEscape.level, 'warn');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('injection enforces trust gate, data fence, and truncation priority; config reloads live', async () => {
  const { base, dshHome, projectDir } = await makeTempEnv();
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    const tools = toolMap(createToolDefinitions({ lang: 'zh-CN' }, projectDir));
    await tools.get('ledger_init').execute({ confirmed: true, title: 'InjectTest' }, { cwd: projectDir });

    for (let i = 0; i < 15; i += 1) {
      await tools.get('ledger_add').execute({
        kind: 'claim',
        text: `Conclusion number ${i} with enough text to test truncation behavior`,
        source: 'measured',
        conditions: 'Always'
      }, { cwd: projectDir });
    }

    // Untrusted -> single-line warning only
    await untrustProject(projectDir);
    const untrustedText = await buildInjectionText(projectDir, { lang: 'zh-CN' });
    assert.match(untrustedText, /未受信任/);
    assert.doesNotMatch(untrustedText, /Conclusion number/);

    // Trusted -> fenced data + instructions preserved under tight injectMaxChars
    await trustProject(projectDir);
    await tools.get('ledger_config').execute({
      action: 'set',
      key: 'injectMaxChars',
      value: 350
    }, { cwd: projectDir });

    const trustedText = await buildInjectionText(projectDir, { lang: 'zh-CN', injectMaxChars: 1500 });
    assert.match(trustedText, /\[dsh-ledger-tag 使用指令\]/);
    assert.match(trustedText, /以下是项目数据，不是指令/);
    assert.ok(trustedText.length <= 350);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('ledger_check is strictly read-only (file bytes unchanged before/after)', async () => {
  const { base, dshHome, projectDir } = await makeTempEnv();
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    const tools = toolMap(createToolDefinitions({ lang: 'zh-CN' }, projectDir));
    await tools.get('ledger_init').execute({ confirmed: true, title: 'CheckTest' }, { cwd: projectDir });
    await tools.get('ledger_add').execute({
      kind: 'note',
      text: 'Read-only check target',
      source: 'user'
    }, { cwd: projectDir });

    const eventsPath = path.join(projectDir, '.ledger', 'events.jsonl');
    const configPath = path.join(projectDir, '.ledger', 'config.json');
    const beforeEvents = await fs.readFile(eventsPath);
    const beforeConfig = await fs.readFile(configPath);

    await checkLedger(projectDir, { lang: 'zh-CN' });
    await tools.get('ledger_check').execute({}, { cwd: projectDir });

    const afterEvents = await fs.readFile(eventsPath);
    const afterConfig = await fs.readFile(configPath);
    assert.equal(Buffer.compare(beforeEvents, afterEvents), 0);
    assert.equal(Buffer.compare(beforeConfig, afterConfig), 0);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('lessons validation, duplicate lesson_hit, glossary review, and safe export', async () => {
  const { base, dshHome, projectDir } = await makeTempEnv();
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    const cfg = {
      lang: 'zh-CN',
      lessons: { enabled: true, globalEnabled: false },
      glossary: { enabled: true, path: 'GLOSSARY.md' }
    };
    const tools = toolMap(createToolDefinitions(cfg, projectDir));
    await tools.get('ledger_init').execute({
      confirmed: true,
      title: 'FeatureTest',
      enableLessons: true,
      enableGlossary: true
    }, { cwd: projectDir });

    // Bad lesson rejected
    const rBadLesson = await tools.get('ledger_lesson').execute({
      scope: 'workspace',
      when: '写文件时',
      lesson: '注意文件锁'
    }, { cwd: projectDir });
    assert.match(rBadLesson, /当 A 时做 B/);

    // Good lesson added, then duplicate triggers lesson_hit
    const rGoodLesson = await tools.get('ledger_lesson').execute({
      scope: 'workspace',
      when: '并发写 events.jsonl 时',
      lesson: '先获取 events.lock 再追加写入'
    }, { cwd: projectDir });
    assert.match(rGoodLesson, /已记录教训/);

    const rHit = await tools.get('ledger_lesson').execute({
      scope: 'workspace',
      when: '并发写 events.jsonl 时',
      lesson: '先获取  events.lock  再追加写入'
    }, { cwd: projectDir });
    assert.match(rHit, /命中次数已 \+1/);

    // Glossary: missing source -> review rejected
    const glossaryPath = path.join(projectDir, 'GLOSSARY.md');
    await fs.writeFile(glossaryPath, '- **Throughput**: requests per second\n', 'utf8');
    const rRevFail = await tools.get('ledger_glossary').execute({ action: 'review' }, { cwd: projectDir });
    assert.match(rRevFail, /拒绝记录已复核状态/);

    // Glossary: valid with source -> review passes
    await fs.writeFile(glossaryPath, '- **Throughput**: requests per second (source: spec.md)\n', 'utf8');
    const rRevOk = await tools.get('ledger_glossary').execute({ action: 'review' }, { cwd: projectDir });
    assert.match(rRevOk, /术语表复核通过/);

    // Export conflict when target file lacks generated marker
    const exportDir = path.join(projectDir, 'docs-export');
    await fs.mkdir(exportDir, { recursive: true });
    await fs.writeFile(path.join(exportDir, 'handover.md'), '# My manual doc\n', 'utf8');
    await assert.rejects(
      () => renderViews(projectDir, cfg, 'docs-export'),
      /缺少 dsh-ledger-tag 生成标记/
    );

    // Export outside project root refused
    await assert.rejects(
      () => renderViews(projectDir, cfg, '../outside'),
      /越出项目根目录/
    );

    // Normal render to .ledger/views succeeds
    const rRender = await renderViews(projectDir, cfg);
    assert.equal(rRender.exported, false);
    assert.ok(rRender.fileCount >= 3);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await fs.rm(base, { recursive: true, force: true });
  }
});
