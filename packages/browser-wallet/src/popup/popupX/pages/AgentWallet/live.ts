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

const host = 'com.concordium.agent_wallet';
const credential = 'agentWalletControlV1';
/** The control credential stays in trusted Chrome session storage. It is never shown or given to the agent. */
export async function callCompanion(op: string, args: Record<string, unknown> = {}): Promise<LiveState> {
    const auth = (await chrome.storage.session.get(credential))[credential];
    if (!auth && op !== 'pair') throw new Error('Pair the local companion first.');
    const reply = await chrome.runtime.sendNativeMessage(host, { op, args, auth }).catch(() => undefined);
    if (!reply?.result)
        throw new Error(String(reply?.error || 'Companion unavailable. Start it again.').replace(/_/g, ' '));
    const { auth: key, ...snapshot } = reply.result;
    if (op === 'pair') await chrome.storage.session.set({ [credential]: key });
    if (op === 'revoke') await chrome.storage.session.remove(credential);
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
    fee: CcdAmount.Type
) {
    if (order.network !== genesisHash) throw new Error('This payment belongs to another network.');
    if (order.payer !== payer) throw new Error('This payment belongs to another account.');
    if (order.status !== 'pending' || order.expires <= Date.now()) throw new Error('This request has expired.');
    if (order.asset === 'CCD' && order.decimals !== 6) throw new Error('Unexpected token precision.');
    const sender = AccountAddress.fromBase58(payer);
    const recipient = AccountAddress.fromBase58(order.payTo);
    if (AccountAddress.isAlias(sender, recipient)) throw new Error('The payer and the recipient are the same account.');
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

export const liveInstructions = [
    'Connect to my Concordium wallet companion on this computer using MCP over stdio.',
    'Command: node   Arguments: ["<absolute path>/agent-companion/live.cjs", "mcp"]',
    'Confirm that get_budget, propose_payment, payment_status and cancel_proposal are available, then call get_budget.',
    'Payments are real. Propose a payment only when I ask for one. I approve each payment in my wallet.',
    'Poll payment_status after a proposal. Only "finalized" means paid. Never pay twice for the same order.',
    'Never ask for my seed phrase, passcode, private keys or pairing code.',
].join('\n');
