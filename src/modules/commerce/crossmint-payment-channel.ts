import { z } from 'zod';
import { readBoundedResourceDelivery } from '../resources/read-market-snapshot';
import { crossmintRunPath, type prepareCrossmintPaymentResponse } from './crossmint-requests';

const account = z.object({
  providerUserId:z.string().regex(/^[a-zA-Z0-9_.:@|+-]{1,200}$/),
  serverKey:z.string().regex(/^sk_production_[a-zA-Z0-9_-]{1,512}$/),
});
type ChannelAccount = z.infer<typeof account>;
function originalRequest(runId:string, path:string, binding:ChannelAccount, body?:object) {
  const {providerUserId,serverKey} = account.parse(binding);
  return new Request('https://www.crossmint.com'+crossmintRunPath(runId)+'/messages'+path,{
    method:body ? 'POST' : 'GET', redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(10_000),
    headers:{'x-api-key':serverKey,'x-crossmint-user-id':providerUserId,accept:'application/json',
      ...(body ? {'content-type':'application/json'} : {})},body:body ? JSON.stringify(body) : undefined,
  });
}

type PaymentMessage = ReturnType<typeof prepareCrossmintPaymentResponse>;
/** Single dispatch from an already claimed execution. No network default or retries. */
export async function transmitCrossmintPayment(runId:string, binding:ChannelAccount, message:PaymentMessage,
  transport:(request:Request)=>Promise<Response>) {
  if (message.path !== crossmintRunPath(runId)+'/messages' || message.method !== 'POST')
    throw Error('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
  const request = originalRequest(runId,'',binding,message.body);
  try {
    const res = await transport(request);
    if (res.status !== 202) { await res.body?.cancel(); throw Error(); }
    const ack = z.object({messageId:z.literal(message.body.id),status:z.literal('accepted')});
    ack.parse(await readBoundedResourceDelivery(res,{format:'json',mimeTypes:['application/json'],maxBytes:8192}));
    return 'accepted' as const;
  } catch { throw Error('CROSSMINT_PAYMENT_ACK_UNKNOWN'); }
}

const part = z.object({type:z.string(),requestId:z.string().nullish(),status:z.string().nullish(),action:z.string().nullish()});
const messagePage = z.object({
  data:z.array(z.object({id:z.string(),revision:z.number().int().nonnegative(),parts:z.array(part)})).max(100),
  nextCursor:z.string().min(1).max(4096).nullable(),
});

/** Return only the matching request/response events. History can contain private customer data. */
export async function readPaymentHistory(runId:string, binding:ChannelAccount, requestId:string, messageId:string,
  transport:typeof fetch = fetch) {
  const latest = new Map<string,z.infer<typeof messagePage>['data'][number]>();
  const seen = new Set<string>();
  const query = new URLSearchParams({limit:'25'});
  for (let page=0;page<32;page++) {
    const res = await transport(originalRequest(runId,'?'+query,binding));
    if (!res.ok) {await res.body?.cancel();throw Error('CROSSMINT_PAYMENT_HISTORY_UNAVAILABLE');}
    const parsed = messagePage.safeParse(await readBoundedResourceDelivery(res,{format:'json',mimeTypes:['application/json'],maxBytes:262144}));
    if (!parsed.success) throw Error('CROSSMINT_PAYMENT_HISTORY_INVALID');
    for (const msg of parsed.data.data) {
      if (!latest.has(msg.id) || latest.get(msg.id)!.revision < msg.revision) latest.set(msg.id,msg);
    }
    const cursor = parsed.data.nextCursor;
    if (cursor === null) {
      const messages = Array.from(latest.values());
      return {requestObserved:messages.some(m=>m.parts.some(p=>p.type==='input_request' && p.requestId===requestId)),
        submissionObserved:messages.some(m=>m.id===messageId && m.parts.some(p=>p.type==='input_response' && p.action==='submit' && p.requestId===requestId))};
    }
    if (seen.has(cursor)) break;
    seen.add(cursor);query.set('cursor',cursor);
  }
  throw Error('CROSSMINT_PAYMENT_HISTORY_INCOMPLETE');
}
