import {
    AccountAddress,
    AccountInfo,
    AccountTransactionInput,
    AccountTransactionType,
    CcdAmount,
    ConcordiumGRPCClient,
    isRejectTransaction,
    TransactionHash,
    TransactionStatusEnum,
} from '@concordium/web-sdk';
import { Cbor, CborAccountAddress, TokenAmount, TokenId, TokenOperationType } from '@concordium/web-sdk/plt';

export type LiveCaps = { decimals: number; per: string; daily: string; total: string; count: number };
export type LiveRules = { assets: Record<string, LiveCaps>; recipients: string[] | null; expires: number };
export type LiveGrant = {
    name: string;
    payer: string;
    network: string;
    client: string;
    rules: LiveRules;
    paused?: boolean;
};
export type LiveOrder = {
    id: string;
    order: string;
    origin: string;
    payTo: string;
    payer: string;
    network: string;
    asset: string;
    decimals: number;
    amount: string;
    status: 'pending' | 'approved' | 'submitted' | 'finalized' | 'failed' | 'declined' | 'cancelled' | 'expired';
    created: number;
    expires: number;
    hash?: string;
    expiry?: number;
    block?: string;
    reason?: string;
};
export type LiveState = {
    client: string;
    epoch: number;
    grant: LiveGrant | null;
    books: Record<string, { spent: string; today: string; count: number; date: string }>;
    orders: LiveOrder[];
};

/** What the companion tells a wallet that is not connected yet. The agent chose the name itself. */
export type LiveRequest = { requested: string | null; connected: boolean };

const host = 'com.concordium.agent_wallet';
const connection = 'agentWalletConnectionV1';
type Connection = { auth: string; grant?: LiveGrant };
const readConnection = async (): Promise<Connection | undefined> =>
    (await chrome.storage.local.get(connection))[connection];

/** Chrome storage returns the keys of an object in another order, so compare them sorted. */
const terms = ({ paused, ...grant }: LiveGrant) =>
    JSON.stringify(grant, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
            : value
    );
/** The companion runs outside the browser. Never act on permissions that differ from what the owner approved here. */
export const isApproved = (reported: LiveGrant, approved?: LiveGrant) =>
    Boolean(approved) && terms(reported) === terms(approved as LiveGrant);

async function native(op: string, args: Record<string, unknown>, auth?: string) {
    const reply = await chrome.runtime.sendNativeMessage(host, { op, args, auth }).catch(() => undefined);
    if (!reply?.result)
        throw new Error(String(reply?.error || 'The agent is not reachable on this computer.').replace(/_/g, ' '));
    return reply.result;
}
export const findRequest = (): Promise<LiveRequest> => native('hello', {});

/** The control credential stays in the extension. It is never shown or given to the agent. */
export async function callCompanion(op: string, args: Record<string, unknown> = {}): Promise<LiveState> {
    const saved = await readConnection();
    if (!saved && op !== 'pair') throw new Error('Connect your agent first.');
    const { auth, ...snapshot } = await native(op, args, saved?.auth);
    if (op === 'pair') await chrome.storage.local.set({ [connection]: { auth } });
    else if (op === 'revoke') await chrome.storage.local.remove(connection);
    else if (op === 'configure') {
        const { paused, ...grant } = args.profile as LiveGrant;
        await chrome.storage.local.set({ [connection]: { ...saved, grant } });
    } else if (snapshot.grant && !isApproved(snapshot.grant, saved?.grant))
        throw new Error('The permissions were changed outside this wallet. Approve the connection again.');
    return snapshot;
}

export function parseRecipients(text: string) {
    const list = text
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((value) => {
            try {
                return AccountAddress.fromBase58(value).address;
            } catch {
                throw new Error(`This is not a Concordium address: ${value}`);
            }
        });
    if (!list.length) throw new Error('Add at least one recipient or allow any recipient.');
    return list;
}

/** Build the transfer only from the order on screen. The agent cannot supply a payload, a memo or a contract call. */
export function paymentTransaction(order: LiveOrder): {
    type: AccountTransactionType;
    payload: AccountTransactionInput;
} {
    const recipient = AccountAddress.fromBase58(order.payTo);
    if (order.asset === 'CCD')
        return {
            type: AccountTransactionType.Transfer,
            payload: { amount: CcdAmount.fromMicroCcd(BigInt(order.amount)), toAddress: recipient },
        };
    return {
        type: AccountTransactionType.TokenUpdate,
        payload: {
            tokenId: TokenId.fromString(order.asset),
            operations: Cbor.encode([
                {
                    [TokenOperationType.Transfer]: {
                        amount: TokenAmount.create(BigInt(order.amount), order.decimals),
                        recipient: CborAccountAddress.fromAccountAddress(recipient),
                    },
                },
            ]),
        },
    };
}

export const tokenBalance = (info: AccountInfo, asset: string) =>
    info.accountTokens.find(({ id }) => id.toString() === asset)?.state.balance;

/** Checks that the wallet makes itself, right before it signs. Do not rely on the companion for these. */
export async function preflight(
    client: ConcordiumGRPCClient,
    genesisHash: string,
    payer: string,
    order: LiveOrder,
    fee: CcdAmount.Type,
    { rules }: LiveGrant
) {
    if (order.network !== genesisHash) throw new Error('This payment belongs to another network.');
    if (order.payer !== payer) throw new Error('This payment belongs to another account.');
    if (order.status !== 'pending' || order.expires <= Date.now()) throw new Error('This request has expired.');
    if (order.asset === 'CCD' && order.decimals !== 6) throw new Error('Unexpected token precision.');
    const caps = Object.entries(rules.assets).find(([asset]) => asset === order.asset)?.[1];
    if (!caps || caps.decimals !== order.decimals || BigInt(order.amount) > BigInt(caps.per))
        throw new Error('This payment is above the limit you approved.');
    if (rules.expires && rules.expires <= Date.now()) throw new Error('The access you approved has ended.');
    const sender = AccountAddress.fromBase58(payer);
    const recipient = AccountAddress.fromBase58(order.payTo);
    if (AccountAddress.isAlias(sender, recipient)) throw new Error('The payer and the recipient are the same account.');
    if (
        rules.recipients &&
        !rules.recipients.some((r) => AccountAddress.isAlias(AccountAddress.fromBase58(r), recipient))
    )
        throw new Error('You have not allowed this recipient.');
    const { genesisBlock } = await client.getConsensusStatus();
    if (genesisBlock.toString() !== genesisHash) throw new Error('The node is on another network.');
    try {
        await client.getAccountInfo(recipient);
    } catch {
        throw new Error('The recipient account could not be found on this network.');
    }
    const account = await client.getAccountInfo(sender);
    const ccd = fee.microCcdAmount + (order.asset === 'CCD' ? BigInt(order.amount) : BigInt(0));
    if (account.accountAvailableBalance.microCcdAmount < ccd)
        throw new Error('Insufficient CCD for the payment and the network fee.');
    if (order.asset === 'CCD') return;
    const balance = tokenBalance(account, order.asset);
    if (!balance || balance.decimals !== order.decimals) throw new Error('The payer does not hold this token.');
    if (balance.value < BigInt(order.amount)) throw new Error('Insufficient token balance.');
}

export type Outcome = { outcome: 'finalized' | 'rejected'; block: string } | { outcome: 'not_included'; block: null };
// Public endpoints balance requests over several nodes. Wait well past the expiry so that a
// node that lags behind cannot make a finalized payment look absent.
const absenceMargin = 300000;

async function lookup(client: ConcordiumGRPCClient, hash: string): Promise<Outcome | 'waiting' | 'absent'> {
    try {
        const status = await client.getBlockItemStatus(TransactionHash.fromHexString(hash));
        if (status.status !== TransactionStatusEnum.Finalized) return 'waiting';
        const { blockHash, summary } = status.outcome;
        // A newer protocol may add a kind this SDK cannot read. Never report that as paid.
        if (!summary) return 'waiting';
        return { outcome: isRejectTransaction(summary) ? 'rejected' : 'finalized', block: blockHash.toString() };
    } catch (e) {
        if ((e as { code?: string }).code === 'NOT_FOUND') return 'absent';
        throw e;
    }
}

/** Read the final result of a submitted payment, or undefined while it is still open. */
export async function readOutcome(
    client: ConcordiumGRPCClient,
    order: Pick<LiveOrder, 'hash' | 'expiry' | 'network'>
): Promise<Outcome | undefined> {
    if (!order.hash || !order.expiry) return undefined;
    const { genesisBlock, lastFinalizedBlock } = await client.getConsensusStatus();
    if (genesisBlock.toString() !== order.network) return undefined;
    const first = await lookup(client, order.hash);
    if (first === 'waiting') return undefined;
    if (first !== 'absent') return first;
    // An expired transaction can never be included. Only finalized chain time proves the expiry.
    const { blockSlotTime } = await client.getBlockInfo(lastFinalizedBlock);
    if (blockSlotTime.getTime() <= order.expiry + absenceMargin) return undefined;
    const second = await lookup(client, order.hash);
    if (second === 'waiting') return undefined;
    return second === 'absent' ? { outcome: 'not_included', block: null } : second;
}

const site = 'https://agent-os-protocol.com/concordium-agent-wallet';
/** Everything an agent needs to install the companion. The checksum pins the exact file built with this wallet. */
export const agentInstructions = (
    extension: string,
    sha256: string
) => `Set up my Concordium Agent Wallet on this computer. Do the steps yourself. Stop only when I have to act.

1. You need to run commands on this computer itself, not in a cloud sandbox. If you cannot, tell me and stop.
2. Check for Node.js 22.16 or newer with "node --version". If it is missing, install the current LTS version from nodejs.org.
3. Download the companion, a small program that runs only on this computer. The source is open.
   ${site}/agent-companion-${sha256.slice(0, 12)}.cjs
   If that fails, use agent-companion.cjs from the "extension" folder of the wallet I downloaded.
4. Check that its SHA-256 is ${sha256}
   Never run a file with another checksum.
5. Run: node <downloaded file> setup --agent NAME --extension ${extension}
   Use your own name: claude-desktop, claude-code, chatgpt, codex, antigravity, cursor or other. This installs the companion in .concordium-agent-wallet in my home folder, connects it to my browser and adds it to your MCP settings. If it prints MCP settings, add them yourself.
6. Tell me to open the Concordium Agent Wallet in my browser, select the robot icon and select "Approve connection". Then run the "wait" command that setup printed. Repeat it until it says "Connected".
7. Tell me in plain words what you may spend. If I must restart you before you see the MCP tools, say so. Until then use: node <installed file> call TOOL JSON

Rules from now on: payments are real. Propose one only when I ask, and I approve each one in my wallet. Then check payment_status. Only "finalized" means paid. Never pay twice for the same order. Never ask for my seed phrase, passcode or private keys.`;

export async function liveInstructions() {
    const file = await (await fetch(chrome.runtime.getURL('agent-companion.cjs'))).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', file));
    return agentInstructions(
        chrome.runtime.id,
        Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
    );
}
