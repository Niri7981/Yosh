import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('keeps the same checkout across owner-tool rotation and rejects the old MCP session', async () => {
  const directory = mkdtempSync(join(tmpdir(),'yosh-commerce-rotation-'));
  const entry = join(directory,'product-checkout-mcp.js');
  const owner = join(directory,'product-checkout-owner.js');
  const env = {HOME:directory,NODE_ENV:'test' as const};
  const clients: Client[] = [];
  async function client() {
    const connection = new Client({name:'checkout-rotation-test',version:'1'});
    clients.push(connection);
    await connection.connect(new StdioClientTransport({command:process.execPath,args:[entry],env,stderr:'pipe'}));
    return connection;
  }
  function ownerCommand(...args: string[]) {
    return JSON.parse(execFileSync(process.execPath,[owner,...args],{env,encoding:'utf8'}));
  }
  async function checkoutTool(connection: Client, name: string, args: Record<string,unknown>) {
    const result = CallToolResultSchema.parse(await connection.callTool({name,arguments:args}));
    const content = result.content[0];
    if (content?.type !== 'text') throw Error('Expected a textual checkout result.');
    return {isError:result.isError,body:JSON.parse(content.text)};
  }
  try {
    await build({entryPoints:[resolve('scripts/product-checkout-mcp.ts'),resolve('scripts/product-checkout-owner.ts')],
      outdir:directory,bundle:true,platform:'node',format:'cjs'});
    expect(ownerCommand('pair')).toEqual({status:'paired_for_checkout_review'});
    const original = await client();
    const input = {requestId:randomUUID(),productUrl:'https://goods.example/products/art',productLabel:'Art',
      quantity:1,provider:'crossmint',currency:'USD',maximumMinor:'100',fulfillment:'digital'};
    const created = await checkoutTool(original,'request_product_purchase',input);
    expect(created).toMatchObject({isError:false,body:{status:'awaiting_checkout_setup'}});
    const {checkoutId,binding} = created.body;
    expect(ownerCommand('show',checkoutId)).toMatchObject({checkoutId,binding});
    expect(ownerCommand('rotate')).toEqual({status:'rotated_reconnect_required'});
    expect(await checkoutTool(original,'get_product_purchase',{requestId:input.requestId}))
      .toMatchObject({isError:true,body:{code:'AGENT_UNAUTHORIZED'}});
    const rotated = await client();
    expect(await checkoutTool(rotated,'get_product_purchase',{requestId:input.requestId}))
      .toMatchObject({isError:false,body:{checkoutId,binding}});
    expect(await checkoutTool(rotated,'request_product_purchase',input))
      .toMatchObject({isError:false,body:{checkoutId,binding}});
  } finally {
    await Promise.all(clients.map(connection => connection.close()));
    rmSync(directory,{recursive:true,force:true});
  }
},15_000);

it('drains an already dispatched quote on shutdown and never posts it again', async () => {
  const directory = mkdtempSync(join(tmpdir(),'yosh-commerce-exit-'));
  const env = {HOME:directory,NODE_ENV:'test' as const};
  const entry = join(directory,'product-checkout-mcp.js');
  const owner = join(directory,'product-checkout-owner.js');
  const gate = join(directory,'provider-response');
  const dispatched = join(directory,'provider-dispatched');
  const signaled = join(directory,'mcp-signaled');
  const hook = join(directory,'provider.cjs');
  const clients: Client[] = [];
  try {
    await build({entryPoints:[resolve('scripts/product-checkout-mcp.ts'),resolve('scripts/product-checkout-owner.ts')],
      outdir:directory,bundle:true,platform:'node',format:'cjs'});
    writeFileSync(hook, `
      const { existsSync, writeFileSync, readFileSync } = require('node:fs');
      const path = ${JSON.stringify(dispatched)};
      process.once('SIGTERM', () => writeFileSync(${JSON.stringify(signaled)}, 'stopping'));
      global.fetch = async (request) => {
        if (request.method === 'POST' && request.url === 'https://www.crossmint.com/api/unstable/agent-checkouts') {
          const input = await request.json();
          writeFileSync(path, JSON.stringify(input), {flag:'wx'});
          while (!existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 5));
          return Response.json({runId:'run_exit',status:'queued',input},{status:202});
        }
        if (request.method === 'GET' && request.url.endsWith('/run_exit')) {
          return Response.json({runId:'run_exit',status:'cancelled',input:JSON.parse(readFileSync(path,'utf8'))});
        }
        throw Error('Unexpected provider request');
      };
    `);
    async function connect() {
      const connection = new Client({name:'checkout-exit-test',version:'1'});
      clients.push(connection);
      const transport = new StdioClientTransport({command:process.execPath,args:['--require',hook,entry],env,stderr:'pipe'});
      await connection.connect(transport);
      return {connection,transport};
    }
    function cli(action: string, data?: unknown) {
      const input = join(directory, action + '.json');
      if (data !== undefined) writeFileSync(input, JSON.stringify(data), {mode:0o600});
      const fd = data === undefined ? 'ignore' : openSync(input, 'r');
      try {
        return JSON.parse(execFileSync(process.execPath,[owner,action],{env,encoding:'utf8',stdio:[fd,'pipe','pipe']}));
      } finally { if (typeof fd === 'number') closeSync(fd); }
    }
    function call(connection: Client, name: string, args: Record<string, unknown>) {
      return connection.callTool({name,arguments:args});
    }
    cli('pair');
    cli('connect',{serverKey:'sk_production_fixture',providerProjectId:'fixture-project',providerUserId:'fixture-unused-account'});
    const {connection,transport} = await connect();
    const terms = {requestId:randomUUID(),productUrl:'https://goods.example/products/art',productLabel:'Art',
      quantity:1,provider:'crossmint',currency:'USD',maximumMinor:'100',fulfillment:'digital'};
    const draft = CallToolResultSchema.parse(await call(connection,'request_product_purchase',terms)).content[0];
    if (draft?.type !== 'text') throw Error('Expected draft');
    const {checkoutId,binding} = JSON.parse(draft.text);
    const expiresAt = new Date(Date.now()+60_000).toISOString();
    cli('enable',{checkoutId,binding,fee:'verified_unused_free_quota',feeCheckedAt:new Date().toISOString(),expiresAt,
      target:{exactProductUrl:terms.productUrl,verifiedUntil:expiresAt,
        enforcement:'guest_card_authorization_required_before_order',evidenceRef:'fixture'}});
    const pending = call(connection,'request_product_purchase',terms).catch(() => null);
    await expect.poll(() => existsSync(dispatched)).toBe(true);
    const pid = transport.pid;
    if (!pid) throw Error('Expected a running MCP');
    process.kill(pid,'SIGTERM');
    await expect.poll(() => existsSync(signaled)).toBe(true);
    const rejected = await call(connection,'request_product_purchase',{...terms,requestId:randomUUID()});
    expect(JSON.stringify(rejected)).toContain('PRODUCT_CHECKOUT_SHUTTING_DOWN');
    writeFileSync(gate,'continue');
    const first = await pending;
    if (first) expect(JSON.stringify(first)).toContain('started');
    const restarted = await connect();
    const result = await call(restarted.connection,'request_product_purchase',terms);
    expect(JSON.stringify(result)).toContain('cancelled');
  } finally {
    writeFileSync(gate,'continue');
    await Promise.all(clients.map(connection => connection.close()));
    rmSync(directory,{recursive:true,force:true});
  }
},15_000);
