import { expect, it, vi } from 'vitest';
import { readPaymentHistory, transmitCrossmintPayment } from '../../src/modules/commerce/crossmint-payment-channel';

const account = {providerUserId:'buyer-test',serverKey:'sk_production_fixture'};
const message = {method:'POST' as const,path:'/api/unstable/agent-checkouts/run_1/messages',
  body:{id:'msg_test',parts:[{type:'input_response' as const,action:'submit' as const,requestId:'req_1',
    response:{kind:'payment' as const,orderIntentId:'5589fa24-80a5-4c26-8e80-faad91f70e2e'}}]}};

it('binds the acknowledgement to the original message and never retries an uncertain submission',async()=>{
  for (const ack of [{status:'accepted',messageId:'msg_test'},{status:'accepted',messageId:'msg_other'},{status:'queued',messageId:'msg_test'}]) {
    const send = vi.fn(async (req:Request)=>{
      expect(req.method).toBe('POST');
      expect(req.url).toBe('https://www.crossmint.com'+message.path);
      expect(req.redirect).toBe('error');
      expect(req.headers.get('x-crossmint-user-id')).toBe(account.providerUserId);
      expect(await req.json()).toEqual(message.body);
      return Response.json(ack,{status:202});
    });
    const attempt = transmitCrossmintPayment('run_1',account,message,send);
    if (ack.status==='accepted' && ack.messageId===message.body.id) await expect(attempt).resolves.toBe('accepted');
    else await expect(attempt).rejects.toThrow('ACK_UNKNOWN');
    expect(send).toHaveBeenCalledTimes(1);
  }
  const send = vi.fn();
  await expect(transmitCrossmintPayment('other_run',account,message,send)).rejects.toThrow('MISMATCH');
  expect(send).not.toHaveBeenCalled();
});

it('reads every page of the original run and uses only the most recent revision',async()=>{
  const request = {type:'input_request',requestId:'req_1'};
  const response = {type:'input_response',requestId:'req_1',action:'submit'};
  const pages = [{data:[{id:'msg_test',revision:1,parts:[response]},{id:'prompt',revision:1,parts:[request]}],nextCursor:'next'},
    {data:[{id:'msg_test',revision:2,parts:[{...response,action:'decline'}]},{id:'other',revision:3,parts:[response]}],nextCursor:null}];
  const read = vi.fn(async(req:RequestInfo|URL)=>{
    expect(req).toBeInstanceOf(Request);
    if (!(req instanceof Request)) throw Error();
    expect(req.method).toBe('GET');
    expect(new URL(req.url).pathname).toBe(message.path);
    return Response.json(pages[new URL(req.url).searchParams.has('cursor') ? 1 : 0]);
  });
  await expect(readPaymentHistory('run_1',account,'req_1','msg_test',read)).resolves.toEqual({requestObserved:true,submissionObserved:false});
  expect(read).toHaveBeenCalledTimes(2);
  await expect(readPaymentHistory('run_1',account,'req_1','msg_test',async()=>Response.json(pages[0]))).rejects.toThrow('INCOMPLETE');
});
