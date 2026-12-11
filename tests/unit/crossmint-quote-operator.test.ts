import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { operateCrossmintQuote, type CrossmintQuoteAction } from '../../src/modules/commerce/crossmint-quote-operator';
import { prepareCrossmintPriceCheck } from '../../src/modules/commerce/crossmint-requests';

const now = () => Date.parse('2028-01-01T00:00:00Z');
const expiresAt = '2028-01-01T00:10:00Z';
const config = {
  requestId:'65068355-d36d-4dc0-aeef-58742f48811e', providerProjectId:'project',providerUserId:'dedicated-guest',
  serverKey:'sk_production_fake', terms:{ productUrl:'https://stationer.example/pencil',quantity:1,maximumMinor:'200',buyerProfileId:'buyer-fixture' },
  reviewTerms: { merchantOrigin:'https://stationer.example',productLabel:'Pencil',quantity:'1',currency:'USD',maximumMinor:'200' },
  approval:{ purpose:'one_price_check_only', expiresAt, freshSubjectWithoutPaymentMethods:true,
    fee:'verified_unused_free_quota',feeCheckedAt:'2027-12-31T23:59:00Z' },
};
const targets = { targets:[{ exactProductUrl:config.terms.productUrl,verifiedUntil:expiresAt,evidenceRef:'guest-checkout-audit',
  enforcement:'guest_card_authorization_required_before_order' }] };
const input = prepareCrossmintPriceCheck(config.terms).body;
const runId = 'run_fixture';
const original = (status: string) => ({runId,status,input});
const json = (value: unknown, status = 200) => Response.json(value,{status});

it('refuses unverified merchant, wrong fee approval, unbound terms and payment capabilities before any fetch', async () => {
  const db = new DatabaseSync(':memory:');
  const transport = vi.fn(async () => json({}));
  try {
    for (const permit of [{targets:[]}, {targets:[{ ...targets.targets[0], verifiedUntil:new Date(now()).toISOString() }]},
      {targets:[{ ...targets.targets[0], exactProductUrl:'https://stationer.example/other' }]}])
      await expect(operateCrossmintQuote('start',config,db,permit,transport,now)).rejects.toThrow('MERCHANT_NOT_VERIFIED');
    for (const c of [{...config, approval:undefined}, {...config, approval:{...config.approval,fee:'unlimited'}},
      {...config, approval:{...config.approval,feeCheckedAt:'2027-12-30T00:00:00Z'}},
      {...config, approval:{...config.approval,freshSubjectWithoutPaymentMethods:false}},
      {...config,terms:{...config.terms,maximumMinor:'201'}}, {...config, browser:{profileId:'signed-in'}}])
      await expect(operateCrossmintQuote('start',c,db,targets,transport,now)).rejects.toThrow('CROSSMINT_');
    expect(await operateCrossmintQuote('prepare',{...config,serverKey:undefined},db,{},transport,now)).toMatchObject({status:'prepared'});
    expect(transport).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('holds an original claim across connections, retries, a lost 202, and restart; recovers only a verified original', async () => {
  const dir = mkdtempSync(join(tmpdir(),'yosh-price-'));
  const path = join(dir,'operator.sqlite');
  let writer = new DatabaseSync(path);
  const follower = new DatabaseSync(path);
  let release: (() => void) | undefined;
  const next = new Promise<void>(resolve => { release=resolve; });
  let originalBody: unknown;
  const lost = vi.fn(async (request: RequestInfo | URL) => {
    if (!(request instanceof Request)) throw Error();
    originalBody = await request.json();
    await next;
    throw Error('PRIVATE_TRANSPORT');
  });
  try {
    const first = operateCrossmintQuote('start',config,writer,targets,lost,now);
    expect(await operateCrossmintQuote('start',config,follower,targets,lost,now)).toMatchObject({status:'unknown_lookup_original',runId:null,correlation:expect.any(String)});
    release!();
    await expect(first).rejects.toThrow(/^CROSSMINT_QUOTE_OUTCOME_UNKNOWN$/);
    writer.close();
    writer = new DatabaseSync(path);
    expect(await operateCrossmintQuote('start',config,writer,targets,lost,now)).toMatchObject({status:'unknown_lookup_original'});
    await expect(operateCrossmintQuote('start',{...config,requestId:'b2ba8b69-2e3b-40a3-b6aa-b12db5fd1f93'},
      writer,targets,lost,now)).rejects.toThrow('ALREADY_CLAIMED');
    expect(lost).toHaveBeenCalledTimes(1);
    await expect(operateCrossmintQuote('read',config,writer,{},lost,now)).rejects.toThrow('ORIGINAL_REQUIRED');
    const retrieve = (value: unknown) => async (request: RequestInfo | URL) => {
      expect(request).toBeInstanceOf(Request);
      if (!(request instanceof Request)) throw Error();
      expect(request.method).toBe('GET');
      expect(request.url.endsWith('/'+runId)).toBe(true);
      return json(value);
    };
    const recover = (value: unknown) => operateCrossmintQuote('recover',{...config,originalRunId:runId},writer,{},retrieve(value),now);
    await expect(recover({...original('running'),input:{...input,buyerProfileId:'other'}})).rejects.toThrow('ORIGINAL_MISMATCH');
    await expect(recover(original('running'))).rejects.toThrow('ORIGINAL_MISMATCH');
    await expect(recover({ ...original('running'), input: prepareCrossmintPriceCheck(config.terms,'4366bd3f-0823-416f-b878-ef497abcabc1').body }))
      .rejects.toThrow('ORIGINAL_MISMATCH');
    await expect(recover({ ...original('running'),input:originalBody })).resolves.toMatchObject({runId,providerStatus:'running'});
    await expect(operateCrossmintQuote('recover',{...config,originalRunId:'another'},writer,{},lost,now)).rejects.toThrow('ORIGINAL_REQUIRED');
  } finally { follower.close(); writer.close(); rmSync(dir,{ recursive:true, force:true }); }
});

it('sends only start, read and explicit same-run cancellation with signed-out profile and price cap', async () => {
  const db = new DatabaseSync(':memory:');
  const seen: string[] = [];
  let status = 'running';
  let activeId = runId;
  let payload: unknown;
  const transport = vi.fn(async (r: RequestInfo | URL) => {
    if (!(r instanceof Request)) throw Error();
    expect(r.redirect).toBe('error');
    expect(r.credentials).toBe('omit');
    expect(r.headers.get('x-crossmint-user-id')).toBe(config.providerUserId);
    expect(r.headers.get('x-api-key')).toBe(config.serverKey);
    const path = new URL(r.url).pathname;
    seen.push(r.method + ' ' + path);
    if (r.method === 'GET') return json({ runId:activeId, status, input:payload });
    if (path.endsWith('/cancel')) return json({runId:activeId,status:'accepted'},202);
    payload = await r.json();
    expect(payload).toMatchObject({ ...input, request:{ startUrl:input.request.startUrl, task:expect.stringContaining('Yosh quote reference ') } });
    return json({ runId:activeId, status:'queued', input:payload },202);
  });
  try {
    const go = (action: CrossmintQuoteAction) => operateCrossmintQuote(action,config,db,targets,transport,now);
    const first = await go('start');
    expect(first).toMatchObject({status:'started',runId,correlation:expect.any(String)});
    expect(await go('start')).toMatchObject({status:'already_started',runId,correlation:first.correlation});
    expect(await go('read')).toMatchObject({providerStatus:'running'});
    expect(await go('cancel')).toMatchObject({status:'cancellation_requested_read_original',runId});
    expect(await go('cancel')).toMatchObject({status:'cancel_already_requested_read_original',runId});
    const secondary = { ...config,requestId:'ce1eccb0-f99f-446b-b2ce-f7e3e4b316e2' };
    await expect(operateCrossmintQuote('start',secondary,db,targets,transport,now)).rejects.toThrow('ALREADY_CLAIMED');
    status = 'cancelled';
    expect(await go('read')).toMatchObject({providerStatus:'cancelled'});
    expect(seen.filter(call => call.startsWith('POST'))).toEqual(['POST /api/unstable/agent-checkouts','POST /api/unstable/agent-checkouts/run_fixture/cancel']);
    expect(JSON.stringify(await go('read'))).not.toContain(config.serverKey);
    activeId = 'run_second';
    const second = await operateCrossmintQuote('start',secondary,db,targets,transport,now);
    expect(second).toMatchObject({status:'started',runId:activeId});
    expect(second.correlation).not.toBe(first.correlation);
    expect(await go('start')).toMatchObject({status:'already_started',runId,correlation:first.correlation});
  } finally { db.close(); }
});

it('runs the CLI from an owner-only descriptor, defaults to no approved merchant and rejects piped secrets', () => {
  const dir = mkdtempSync(join(tmpdir(),'yosh-operator-cli-'));
  const inputPath = join(dir,'input.json');
  const state = join(dir,'.yosh-commerce-quotes');
  mkdirSync(state,{mode:0o700});
  writeFileSync(join(state,'quote-targets.json'),'{"targets":[]}',{mode:0o600});
  writeFileSync(inputPath,JSON.stringify(config),{mode:0o600});
  const args = ['--import',resolve('node_modules/tsx/dist/loader.mjs'),resolve('scripts/crossmint-quote.ts')];
  const execute = (action: string,fd: number | 'pipe') => spawnSync(process.execPath,[...args,action],
    { env:{HOME:dir,PATH:process.env.PATH,NODE_ENV:'test'},stdio:[fd,'pipe','pipe'],encoding:'utf8',timeout:10_000 });
  try {
    for (const action of ['prepare','start']) {
      const fd = openSync(inputPath,'r');
      try {
        const result = execute(action,fd);
        if (action === 'prepare') {
          expect(result.status).toBe(0);
          expect(JSON.parse(result.stdout)).toMatchObject({status:'prepared',amountCapMinor:'200'});
        } else {
          expect(result.status).toBe(1);
          expect(result.stderr).toContain('CROSSMINT_QUOTE_MERCHANT_NOT_VERIFIED');
        }
        expect(result.stdout + result.stderr).not.toContain(config.serverKey);
      } finally { closeSync(fd); }
    }
    expect(execute('prepare','pipe').stderr).toContain('CROSSMINT_PRIVATE_INPUT_REQUIRED');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it('holds a buyer after ambiguous cancellation, an unknown failure or unexpected merchant success', async () => {
  const db = new DatabaseSync(':memory:');
  let payload: unknown;
  let status = 'running';
  const transport = vi.fn(async (request: RequestInfo | URL) => {
    if (!(request instanceof Request)) throw Error();
    if (request.method === 'GET') return json({ runId,status,input:payload, reason:'reconciliation_required' });
    if (request.url.endsWith('/cancel')) return json({status:'accepted',runId:'wrong_original'},202);
    payload = await request.json();
    return json({runId,status:'queued',input:payload},202);
  });
  try {
    await operateCrossmintQuote('start',config,db,targets,transport,now);
    await expect(operateCrossmintQuote('cancel',config,db,targets,transport,now)).rejects.toThrow('CANCEL_UNKNOWN_READ_ORIGINAL');
    const nextConfig = {...config,requestId:'ef90da21-243b-4053-bc96-f12780aaf1d2'};
    for (status of ['failed','succeeded']) {
      expect(await operateCrossmintQuote('read',config,db,targets,transport,now)).toMatchObject({attention:'verify_original_merchant_order_and_payment'});
      await expect(operateCrossmintQuote('start',nextConfig,db,targets,transport,now)).rejects.toThrow('ALREADY_CLAIMED');
    }
  } finally { db.close(); }
});
