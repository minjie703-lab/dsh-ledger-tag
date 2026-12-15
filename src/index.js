import { buildInjectionTextSync } from './inject/index.js';
import { createToolDefinitions } from './tools/index.js';
import { jsonSchemaToParameterSpec } from './tools/params.js';

export const name = 'ledger';

let hostDefineTool = null;
try {
  ({ defineTool: hostDefineTool } = await import('@deepseek-ai/dsh-tools'));
} catch {
  // Standalone test environments may inject ctx.__defineTool instead
}

let Schema;
try {
  ({ default: Schema } = await import('@deepseek-ai/schemastery'));
} catch {
  // Fallback builder for standalone test environments without host peerDependencies
  const makeNode = (def) => ({
    default: () => makeNode(def),
    description: () => makeNode(def),
    min: () => makeNode(def),
    max: () => makeNode(def)
  });
  Schema = {
    object: (s) => makeNode(s),
    string: () => makeNode('string'),
    number: () => makeNode('number'),
    boolean: () => makeNode('boolean')
  };
}

export const Config = Schema.object({
  dirName: Schema.string().default('.ledger').description('项目内账本目录名 / Ledger directory name'),
  injectMaxChars: Schema.number().min(200).max(10000).default(1500).description('会话注入最大字符数 / Max chars for session injection'),
  maxTags: Schema.number().min(1).max(20).default(5).description('单条目的最大 tag 数量 / Max tags per entry'),
  lang: Schema.string().default('zh-CN').description('界面语言 (zh-CN / en) / UI language'),
  lessons: Schema.object({
    enabled: Schema.boolean().default(false).description('是否启用教训功能 / Enable lessons'),
    globalEnabled: Schema.boolean().default(false).description('是否启用跨项目全局教训 / Enable global lessons')
  }),
  glossary: Schema.object({
    enabled: Schema.boolean().default(false).description('是否启用术语表检查 / Enable glossary checks'),
    path: Schema.string().default('GLOSSARY.md').description('术语表相对路径 / Glossary file path')
  })
});

export function apply(ctx, config = {}) {
  ctx.systemPrompt.context({
    name: 'ledger',
    order: 50,
    text: (context) => {
      try {
        const session = context?.agent?.session;
        const cwd = session?.header?.cwd || process.cwd();
        const sessionId = session?.header?.id || session?.id || 'default';
        return buildInjectionTextSync(cwd, config, sessionId);
      } catch (err) {
        ctx.logger?.warn?.('dsh-ledger-tag: injection failed', err);
        return '';
      }
    }
  });

  const defineTool = typeof ctx.__defineTool === 'function' ? ctx.__defineTool : hostDefineTool;
  if (typeof defineTool !== 'function') return;

  const tools = createToolDefinitions(config);
  for (const toolDef of tools) {
    try {
      ctx.tools.register(defineTool({
        name: toolDef.name,
        description: toolDef.description,
        parameters: jsonSchemaToParameterSpec(toolDef.parameters),
        output: {
          schema: { type: 'string' },
          render: (_a, v) => [{ type: 'text', text: String(v) }]
        },
        execute: toolDef.execute
      }));
    } catch (err) {
      // One bad tool definition must not take down the others; report clearly.
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(`dsh-ledger-tag: tool ${toolDef.name} failed to register`, err);
      else console.error(`[dsh-ledger-tag] tool ${toolDef.name} failed to register:`, err);
    }
  }
}

apply.inject = ['systemPrompt', 'tools'];
