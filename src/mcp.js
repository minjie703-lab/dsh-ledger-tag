import readline from 'node:readline';
import { createToolDefinitions } from './tools/index.js';
import { buildInjectionText } from './inject/index.js';

const SERVER_INFO = {
  name: 'agy-ledger',
  version: '0.1.0'
};

function buildMcpTools(globalConfig = {}) {
  const baseTools = createToolDefinitions(globalConfig);
  const allTools = [
    {
      name: 'ledger_inject',
      description: 'Read the trusted, fenced conclusion-ledger index for a project directory (call at session start if .ledger/ exists).',
      parameters: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Project working directory path.' }
        }
      },
      async execute(args = {}) {
        const cwd = args.cwd || process.cwd();
        const text = await buildInjectionText(cwd, globalConfig, 'mcp');
        return text || 'No .ledger/ directory found for this workspace.';
      }
    },
    ...baseTools
  ];

  return allTools.map((tl) => {
    const props = { ...(tl.parameters?.properties || {}) };
    if (!props.cwd) {
      props.cwd = { type: 'string', description: 'Optional project working directory path (defaults to server cwd).' };
    }
    return {
      name: tl.name,
      description: tl.description,
      inputSchema: {
        type: 'object',
        properties: props,
        ...(tl.parameters?.required ? { required: tl.parameters.required } : {})
      },
      execute: tl.execute
    };
  });
}

export function startMcpServer(globalConfig = {}) {
  const tools = buildMcpTools(globalConfig);
  const toolByName = new Map(tools.map((tl) => [tl.name, tl]));

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  function send(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }

    const { id, method, params } = req;
    if (id === undefined || id === null) {
      // Notification (e.g. notifications/initialized) -> no response
      return;
    }

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO
          }
        });
        return;
      }

      if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema
            }))
          }
        });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const tool = toolByName.get(toolName);
        if (!tool) {
          send({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` }
          });
          return;
        }
        const cwd = typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim() ? toolArgs.cwd.trim() : process.cwd();
        const resultText = await tool.execute(toolArgs, { cwd });
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(resultText) }]
          }
        });
        return;
      }

      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }]
        }
      });
    }
  });
}

// Run when executed directly as CLI
if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('mcp.js')) {
  startMcpServer();
}
