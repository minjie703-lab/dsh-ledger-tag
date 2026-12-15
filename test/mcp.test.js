import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpScript = path.resolve(__dirname, '../src/mcp.js');

test('MCP stdio server handles initialize, tools/list, and tools/call', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ledger-mcp-'));
  const dshHome = path.join(base, 'dsh-home');
  const projectDir = path.join(base, 'project');
  await fs.mkdir(dshHome, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });

  const child = spawn(process.execPath, [mcpScript], {
    env: { ...process.env, DSH_HOME: dshHome },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  function send(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  async function waitForId(id, timeoutMs = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = responses.find((r) => r.id === id);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for MCP response id=${id}`);
  }

  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
    const initRes = await waitForId(1);
    assert.equal(initRes.result.serverInfo.name, 'agy-ledger');

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listRes = await waitForId(2);
    const names = listRes.result.tools.map((t) => t.name);
    assert.ok(names.includes('ledger_inject'));
    assert.ok(names.includes('ledger_init'));
    assert.ok(names.includes('ledger_lesson'));
    assert.ok(names.includes('ledger_glossary'));

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'ledger_init',
        arguments: { cwd: projectDir, confirmed: true, title: 'McpProj' }
      }
    });
    const callInit = await waitForId(3);
    assert.match(callInit.result.content[0].text, /账本已初始化/);

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'ledger_inject',
        arguments: { cwd: projectDir }
      }
    });
    const callInject = await waitForId(4);
    assert.match(callInject.result.content[0].text, /\[dsh-ledger-tag 使用指令\]/);
  } finally {
    child.kill();
    await fs.rm(base, { recursive: true, force: true });
  }
});
