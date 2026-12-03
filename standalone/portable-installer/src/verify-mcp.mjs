import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export async function verifyMcp(command, args, profileParent, version) {
  const client = new Client({ name: 'yosh-install-check', version });
  const transport = new StdioClientTransport({
    command, args, cwd: profileParent, env: { YOSH_PORTABLE_DATA_PARENT: profileParent }, stderr: 'ignore'
  });
  const options = { signal: AbortSignal.timeout(15_000), timeout: 15_000 };
  try {
    await client.connect(transport, options);
    const server = client.getServerVersion();
    if (server?.name !== 'yosh' || server.version !== version) throw new Error('identity');
    const list = await client.listTools({}, options);
    const names = list.tools.map(tool => tool.name).sort();
    if (names.join(',') !== 'get_spending_status,list_account_purchases,read_account_result') throw new Error('tools');
    const result = await client.callTool({ name: 'get_spending_status', arguments: {} }, undefined, options);
    if (result.isError || result.content?.[0]?.type !== 'text') throw new Error('status');
    const row = JSON.parse(result.content[0].text);
    if (row.environment !== 'live_devnet' || row.walletAddress !== null || row.paymentExecutionAvailable !== false ||
        row.statementTotals?.paidAtomic !== '0' || row.statementTotals.reservedAtomic !== '0') throw new Error('profile');
  } catch {
    throw new Error('The installed MCP server failed its isolated Devnet startup or spending status check.');
  } finally {
    // A failed initialize may detach the transport from Client before cleanup.
    try { await client.close(); } finally { await transport.close(); }
  }
}
