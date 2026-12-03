import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { accountTools, ResultInput, StatementInput } from '../mcp/account-read-contract';
import { readWindowsDevnetPublicWallet } from '../platform/windows-wallet-public';
import { PurchaseLedger } from '../purchases/purchase-ledger';
import { ensurePortableProfile, portableLedgerFile } from './profile';

declare const __YOSH_PORTABLE_VERSION__: string | undefined;
const version = typeof __YOSH_PORTABLE_VERSION__ === 'string' ? __YOSH_PORTABLE_VERSION__ : 'dev';
const readOnly = {readOnlyHint: true, destructiveHint: false, openWorldHint: false};
const text = (value: unknown) => ({content: [{type: 'text' as const, text: JSON.stringify(value)}]});
function readError(error: unknown) {
  const code = error instanceof Error && ['ACCOUNT_READ_INPUT_INVALID', 'ACCOUNT_RESULT_NOT_AVAILABLE', 'CARD_MEMBER_REVOKED'].includes(error.message)
    ? error.message : 'PORTABLE_ACCOUNT_READ_UNAVAILABLE';
  return {...text({code}), isError: true};
}

export function openPortableServer() {
  const profile = ensurePortableProfile();
  const mode = 'live_devnet';
  const ledger = new PurchaseLedger(portableLedgerFile(profile.directory), {
    managed: true, requireSpendGrant: true, requireRegisteredResource: true, mode,
    walletIdentity: 'portable:' + profile.accountId, defaultCardMemberId: profile.memberId,
    timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const memberId = profile.memberId;
  try {
    if (ledger.defaultCardMember().id !== memberId) throw Error('PORTABLE_AGENT_IDENTITY_MISMATCH');
    ledger.assertCardMemberActive(memberId);
    const server = new McpServer({name: 'yosh', version});
    server.registerTool('get_spending_status', {
      description: 'Read this OS user’s Yosh portable Devnet account, bound Codex member, saved public wallet address, daily spending controls and all-time paid and reserved statement totals. Amounts are atomic decimal strings. This entry supports reads only.',
      inputSchema: z.object({}).strict(), annotations: readOnly,
    }, async () => {
      try {
        const member = ledger.cardMember(memberId);
        if (member?.status !== 'ACTIVE') throw Error('CARD_MEMBER_REVOKED');
        const controls = ledger.controls(mode);
        const statement = ledger.readAccountStatement(memberId, mode, {limit: 1});
        const walletAddress = process.platform === 'win32' ? await readWindowsDevnetPublicWallet(profile.directory) : null;
        return text({accountId: profile.accountId, agent: {id: memberId, label: member.label},
          environment: statement.environment, asset: statement.asset, walletAddress, paymentExecutionAvailable: false,
          dailyLimitAtomic: controls.dailyBudget, paused: controls.paused, statementTotals: statement.totals});
      } catch (error) { return readError(error); }
    });
    server.registerTool(accountTools[0].name, {description: accountTools[0].description,
      inputSchema: StatementInput, annotations: readOnly}, async input => {
      try { return text(ledger.readAccountStatement(memberId, mode, input)); }
      catch (error) { return readError(error); }
    });
    server.registerTool(accountTools[1].name, {description: accountTools[1].description,
      inputSchema: ResultInput, annotations: readOnly}, async input => {
      try {
        const result = ledger.readAccountResult(memberId, mode, input);
        if (!result) throw Error('ACCOUNT_RESULT_NOT_AVAILABLE');
        return text(result);
      } catch (error) { return readError(error); }
    });
    return {server, close: () => ledger.close()};
  } catch (error) { ledger.close(); throw error; }
}
