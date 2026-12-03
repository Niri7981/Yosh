// Exercise Yosh through the actual host with the private Devnet profile created by the install test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const host = spawn(process.argv[2], ['app-server', '--stdio'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true
});
const pending = new Map();
let nextId = 1;
function send(message) {
  host.stdin.write(JSON.stringify(message) + '\n');
}
function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}
function rejectPending(error) {
  for (const { reject } of pending.values()) reject(error);
  pending.clear();
}
host.on('error', rejectPending);
host.stdin.on('error', rejectPending);
host.once('exit', (code, signal) => rejectPending(new Error('Codex exited: ' + (code ?? signal))));
const timer = setTimeout(() => {
  rejectPending(new Error('Codex app-server timed out'));
  host.kill();
}, 90_000);
createInterface({ input: host.stdout }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method && message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: 'CI does not approve interactive requests' } });
    return;
  }
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(JSON.stringify(message.error)));
  else request.resolve(message.result);
});
try {
  await call('initialize', {
    clientInfo: { name: 'yosh-windows-test', version: '1' },
    capabilities: { experimentalApi: true }
  });
  send({ method: 'initialized', params: {} });
  const { thread } = await call('thread/start', {
    cwd: process.cwd(), sandbox: 'read-only', approvalPolicy: 'on-request', ephemeral: true
  });
  const threadId = thread.id;
  const server = 'yosh_portable';
  let tools;
  for (let attempt = 0; attempt < 30; attempt++) {
    const { data } = await call('mcpServerStatus/list', { threadId, serverName: server, detail: 'toolsAndAuthOnly' });
    tools = data.find(entry => entry.name === server)?.tools;
    if (tools && Object.keys(tools).length) break;
    await sleep(500);
  }
  assert.deepEqual(Object.keys(tools ?? {}).sort(), ['get_spending_status', 'list_account_purchases', 'read_account_result']);
  async function readTool(tool) {
    const response = await call('mcpServer/tool/call', { threadId, server, tool, arguments: {} });
    assert.ok(!response.isError, tool);
    return JSON.parse(response.content[0].text);
  }
  const status = await readTool('get_spending_status');
  assert.equal(status.paymentExecutionAvailable, false);
  assert.equal(status.environment, 'live_devnet');
  const statement = await readTool('list_account_purchases');
  assert.deepEqual(statement.entries, []);
  assert.equal(statement.totals.reservedAtomic, '0');
  console.log('Codex discovered the portable Yosh tools and returned the fresh Devnet status and statement.');
} finally {
  clearTimeout(timer);
  host.stdin.end();
  const stop = setTimeout(() => host.kill(), 3000);
  stop.unref();
}
