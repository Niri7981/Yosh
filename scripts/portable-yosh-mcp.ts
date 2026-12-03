import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openPortableServer } from '../src/modules/portable/server';

async function main() {
  if (process.argv.length !== 2) throw new Error('PORTABLE_ARGUMENTS_INVALID');
  const {server, close} = openPortableServer();
  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    try { await server.close(); } finally { close(); }
  };
  process.stdin.once('end', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try { await server.connect(new StdioServerTransport()); }
  catch (error) { await shutdown(); throw error; }
}
void main().catch(() => { process.stderr.write('PORTABLE_YOSH_START_FAILED\n'); process.exitCode = 1; });
