// Owner terminal only. Secrets are supplied on a private file descriptor, never in arguments or agent tools.
import { closeSync, constants, fsyncSync, lstatSync, linkSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { submitProductTestPayment } from '../src/modules/commerce/product-test-payment';
import { issueStagingTicket } from '../src/modules/commerce/product-staging';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AgentConnection, connectionFile } from '../src/modules/mcp/connection';
import { CheckoutAccount, originalProductPaymentHistory, manageOriginalCheckout, enableCheckoutReview, migrateProductRequestOwner, productPurchaseTables, revokeCheckoutReview, setProductCheckoutPaused } from '../src/modules/commerce/product-purchase';
import { openCrossmintOperatorDatabase, checkoutPreviewDirectory, readCheckoutAccount, readCommerceConnection, readPrivateOwnerJson } from '../src/modules/commerce/owner-files';

async function main() {
  const [action,arg,...rest] = process.argv.slice(2);
  if ((action === 'recover' ? rest.length !== 1 || !/^[a-zA-Z0-9_-]{1,128}$/.test(rest[0]) : rest.length !== 0) ||
      (['show','cancel','recover','revoke','open-staging','submit-test','payment-history'].includes(action) ? !z.uuid().safeParse(arg).success : arg !== undefined) ||
      !['pair','rotate','account','connect','show','enable','cancel','recover','revoke','pause','resume','open-staging','submit-test','payment-history'].includes(action)) throw Error('PRODUCT_OWNER_INPUT_INVALID');
  const directory = checkoutPreviewDirectory();
  if (action === 'pair') {
    if (lstatSync(connectionFile(directory),{throwIfNoEntry:false})) {
      readCommerceConnection(directory);
      return {status:'already_paired'};
    }
    const member = randomUUID();
    new AgentConnection(directory,member,id => id === member).setEnabled(true,'http://127.0.0.1');
    return {status:'paired_for_checkout_review'};
  }
  if (action === 'account') {
    const account = CheckoutAccount.safeParse(readCheckoutAccount(directory));
    if (!account.success) return {status:'setup_required'};
    const {providerProjectId,providerUserId,buyerProfileId} = account.data;
    return {status:'connected',providerProjectId,providerUserId,buyerProfileId};
  }
  if (action === 'connect') {
    const account = CheckoutAccount.parse(readPrivateOwnerJson(0,4096));
    const path = join(directory,'crossmint-account.json');
    if (lstatSync(path,{throwIfNoEntry:false})) throw Error('PRODUCT_ACCOUNT_ALREADY_CONNECTED');
    if (account.buyerProfileId) throw Error('PRODUCT_PROVIDER_CONFIG_INVALID');
    const temp = join(directory,randomUUID()+'.tmp');
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,0o600);
    try {
      writeFileSync(fd,JSON.stringify(account)); fsyncSync(fd);
      linkSync(temp,path);
    } finally { unlinkSync(temp); closeSync(fd); }
    return {status:'connected'};
  }
  const db = openCrossmintOperatorDatabase(directory);
  try {
    productPurchaseTables(db);
    if (action === 'pause' || action === 'resume') {
      const marker = join(directory,'paused');
      // The Staging tools and existing installs also respect this owner-only pause marker.
      if (action === 'pause') {
        const fd = openSync(marker,constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,0o600);
        closeSync(fd);
      }
      setProductCheckoutPaused(db,action === 'pause');
      if (action === 'resume' && lstatSync(marker,{throwIfNoEntry:false})) unlinkSync(marker);
      return {status:action === 'pause' ? 'paused' : 'resumed'};
    }
    if (action === 'rotate') {
      const current = readCommerceConnection(directory);
      const {cardMemberId} = current;
      // Adopt old rows durably before replacing their only verified legacy connection.
      migrateProductRequestOwner(db,{cardMemberId,connectionId:current.connectionId,connectionGeneration:current.generation});
      db.exec('BEGIN IMMEDIATE');
      try {
        // Serialize rotation against the checkout claim's credential recheck.
        const latest = readCommerceConnection(directory);
        if (latest.token !== current.token) throw Error('PRODUCT_CHECKOUT_CONNECTION_CHANGED');
        const connection = new AgentConnection(directory,cardMemberId,id => id === cardMemberId);
        if (!connection.rotateCredential()) throw Error('PRODUCT_CHECKOUT_CONNECTION_REQUIRED');
        db.exec('COMMIT');
        return {status:'rotated_reconnect_required'};
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    if (action === 'revoke') {
      revokeCheckoutReview(db,arg!);
      return {status:'checkout_review_revoked'};
    }
    if (action === 'payment-history') return await originalProductPaymentHistory(db,arg!,readCheckoutAccount(directory));
    if (action === 'submit-test') {
      return await submitProductTestPayment(db,arg!,() => Boolean(lstatSync(join(directory,'paused'),{throwIfNoEntry:false})));
    }
    if (action === 'open-staging') {
      const ticket = issueStagingTicket(db,arg!);
      execFileSync('/usr/bin/open',['http://localhost:3000/yosh-order/' + arg + '#' + ticket],{stdio:'ignore'});
      return {status:'staging_owner_review_opened',checkoutId:arg};
    }
    if (action === 'cancel' || action === 'recover')
      return await manageOriginalCheckout(db,arg!,action,readCheckoutAccount(directory),rest[0]);
    if (action === 'enable') {
      enableCheckoutReview(db, readPrivateOwnerJson(0,8192),readCheckoutAccount(directory));
      return {status:'enabled_for_one_checkout_review'};
    }
    const row = db.prepare('SELECT checkout_id,binding,terms FROM product_requests WHERE checkout_id=?').get(arg!);
    if (!row) throw Error('PRODUCT_REQUEST_NOT_FOUND');
    const quote = db.prepare('SELECT quote FROM product_review_quotes WHERE checkout_id=?').get(arg!);
    return { checkoutId:row.checkout_id,binding:row.binding,terms:JSON.parse(String(row.terms)),
      firstObservedQuote:quote ? JSON.parse(String(quote.quote)) : null };
  } finally { db.close(); }
}

main().then(result => { process.stdout.write(JSON.stringify(result,null,2)+'\n'); }).catch(error => {
  const code = error instanceof Error && /^(?:PRODUCT|CROSSMINT)_[A-Z_]+$/.test(error.message) ? error.message : 'PRODUCT_OWNER_INPUT_OR_STATE_INVALID';
  process.stderr.write(code+'\n'); process.exitCode=1;
});
