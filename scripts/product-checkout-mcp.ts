// Commerce-only Dev transport for an existing Codex installation.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AgentConnection } from '../src/modules/mcp/connection';
import { checkoutPreviewDirectory, readCommerceConnection } from '../src/modules/commerce/owner-files';
import { handleProductCheckout } from '../src/modules/commerce/product-checkout-handler';
import { productPurchaseTools } from '../src/modules/commerce/product-purchase-contract';

const shuttingDown = 'PRODUCT_CHECKOUT_SHUTTING_DOWN';

async function main() {
  const directory = checkoutPreviewDirectory();
  const connection = readCommerceConnection(directory);
  const member = connection.cardMemberId;
  const server = new McpServer({name:'yosh-commerce-dev',version:'1.0.0'});
  const active = new Set<Promise<Response>>();
  let closing = false;
  function assertActive() {
    if (closing) throw Error(shuttingDown);
  }
  async function close() {
    if (closing) return;
    closing = true;
    try {
      // A write may already be claimed. Let its result persist while disabling any new calls.
      await Promise.allSettled(active);
      await server.close();
    } catch {
      process.exitCode = 1;
    }
  }
  for (const tool of productPurchaseTools) {
    const lookup = tool.name === 'get_product_purchase';
    server.registerTool(tool.name,{description:tool.description,inputSchema:tool.schema,
      annotations:{readOnlyHint:lookup,destructiveHint:false,openWorldHint:true}}, async (input: unknown) => {
      if (closing) return {isError:true,content:[{type:'text' as const,text:JSON.stringify({code:shuttingDown})}]};
      const request = new Request(new URL(tool.path,connection.origin),{method:'POST',
        headers:{authorization:'Bearer '+connection.token,'content-type':'application/json'},body:JSON.stringify(input)});
      const pending = handleProductCheckout(request,lookup ? 'status' : 'request',{
        directory:() => directory, online:true, stagingOwnerPage:true,
        paused:() => Boolean(lstatSync(join(directory,'paused'),{throwIfNoEntry:false})), assertActive,
        authenticate:req => new AgentConnection(directory,member,id => id === member).authenticate(req,'request_purchase'),
      });
      active.add(pending);
      try {
        const response = await pending;
        return {isError:!response.ok,content:[{type:'text' as const,text:await response.text()}]};
      } finally {
        active.delete(pending);
      }
    });
  }
  const transport = new StdioServerTransport();
  server.server.onclose = () => { void close(); };
  const stop = () => { void close(); };
  process.stdin.once('end',stop);
  process.stdin.once('close',stop);
  process.stdin.once('error',stop);
  process.stdout.once('error',stop);
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  await server.connect(transport);
}
main().catch(() => { process.stderr.write('PRODUCT_CHECKOUT_CONNECTION_REQUIRED\n'); process.exitCode=1; });
