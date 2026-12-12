import { existsSync } from "node:fs";
import { join } from "node:path";
import { CROSSMINT_API_KEY, CROSSMINT_ENVIRONMENT } from "@/lib/crossmint-env";
import { checkoutPreviewDirectory, openCrossmintOperatorDatabase, stagingOwnerAction } from "./owner.mjs";

export const runtime = "nodejs";

export async function POST(request) {
  if (process.env.NODE_ENV !== "development" || CROSSMINT_ENVIRONMENT !== "staging" ||
      request.headers.get("host") !== "localhost:3000" || request.headers.get("origin") !== "http://localhost:3000" ||
      request.headers.get("content-type") !== "application/json") return new Response(null, { status: 403 });
  const directory = checkoutPreviewDirectory();
  let db;
  try {
    const reader = request.body?.getReader();
    if (!reader) return new Response(null, {status: 400});
    let size = 0;
    const chunks = [];
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 24000) { await reader.cancel(); return new Response(null,{status:413}); }
      chunks.push(value);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    db = openCrossmintOperatorDatabase(directory);
    const result = await stagingOwnerAction(db,data,{clientKey:CROSSMINT_API_KEY,paused:() => existsSync(join(directory,"paused"))});
    return Response.json(result,{headers:{"cache-control":"no-store"}});
  } catch (error) {
    const code = /^(PRODUCT_STAGING_|PRODUCT_CHECKOUT_|CROSSMINT_STAGING_)[A-Z_]+$/.test(error?.message) ?
      error.message : "PRODUCT_STAGING_READ_FAILED";
    return Response.json({error:code},{status:422,headers:{"cache-control":"no-store"}});
  } finally { db?.close(); }
}
