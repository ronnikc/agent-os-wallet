import React, { useMemo, useState } from 'react';
import { ConcordiumGRPCClient } from '@concordium/web-sdk';
import { accountIndex, BaseNetwork } from '@shared/evm/base';
import { deriveEvmAccount } from '@shared/evm/signing';
import { AgentId, endLink, registerKey, setReference } from './agentId';
import { short } from './model';
import { Row } from './parts';
import { Registry } from './registry';

type Props = {
    client: ConcordiumGRPCClient;
    registry: Registry;
    id: AgentId;
    network: BaseNetwork;
    seed: string;
    ownerKey?: string;
    owner: string;
    cost: string;
    busy: string;
    act: (working: string, task: () => Promise<unknown>) => void;
};
/** Link the account of the agent on Base to its Agent ID, in public and only if the owner wants it. */
export default function BaseLink({
    client,
    registry,
    id,
    network,
    seed,
    ownerKey,
    owner,
    cost,
    busy,
    act,
}: Props): JSX.Element {
    const account = useMemo(() => deriveEvmAccount(seed, accountIndex.agent), [seed]);
    const [review, setReview] = useState(false);
    const [ending, setEnding] = useState(false);
    const { base, open } = id;
    const linked = Boolean(base?.registered && base.referenced);
    const waiting = Boolean(busy) || Boolean(open) || !ownerKey;
    const working = registry.sponsor ? 'Asking the sponsor…' : 'Sending…';
    const send = (task: (key: string) => Promise<unknown>) =>
        act(working, async () => {
            if (!ownerKey) throw new Error('The owner account is not ready. Try again in a moment.');
            await task(ownerKey);
        });
    const step = (title: string, task: (key: string) => Promise<unknown>) => (
        <button type="button" className="aw-primary" disabled={waiting} onClick={() => send(task)}>
            {busy || title}
        </button>
    );
    const started = Boolean(base?.registered || open);
    const status = (linked && 'Linked in public') || (started && 'Not finished') || 'Not linked';

    return (
        <section className="aw-base-link">
            <Row title={network.name}>{status}</Row>
            <Row title="Agent’s account">{short(account.address)}</Row>
            {!started && !review && (
                <>
                    <small>
                        Link this account, and a shop that gets USDC from your agent can find this Agent ID. Payments
                        work without it.
                    </small>
                    <button
                        type="button"
                        disabled={waiting}
                        onClick={() => {
                            setEnding(false);
                            setReview(true);
                        }}
                    >
                        Link Base account
                    </button>
                </>
            )}
            {!started && review && (
                <>
                    <p>
                        <strong>This link is public for good.</strong> Everyone can see that {short(account.address)} on
                        Base and {owner} on Concordium belong together, with all their payments. You can end the link,
                        but it stays in the history. Your name and identity data are not shown.
                    </p>
                    <Row title="Network fee">{cost}, for each of 2 steps</Row>
                    {step('Step 1 of 2: Register the Base account', (key) =>
                        registerKey(client, registry, id, key, network, account)
                    )}
                    <button type="button" disabled={Boolean(busy)} onClick={() => setReview(false)}>
                        Not now
                    </button>
                </>
            )}
            {base?.registered && !base.referenced && !open && (
                <>
                    {!ending &&
                        step('Step 2 of 2: Add it to the Agent ID', (key) => setReference(client, registry, id, key))}
                    <button
                        type="button"
                        disabled={waiting}
                        onClick={() => send((key) => endLink(client, registry, id, key))}
                    >
                        {ending ? 'Step 2 of 2: Revoke the registration' : 'Revoke the registration'}
                    </button>
                </>
            )}
            {linked && !open && !ending && (
                <button type="button" disabled={waiting} onClick={() => setEnding(true)}>
                    End this link
                </button>
            )}
            {linked && !open && ending && (
                <>
                    <small>Shops can then no longer find this Agent ID from a payment. This takes 2 steps.</small>
                    {step('Step 1 of 2: Remove it from the Agent ID', (key) => endLink(client, registry, id, key))}
                    <button type="button" disabled={Boolean(busy)} onClick={() => setEnding(false)}>
                        Keep the link
                    </button>
                </>
            )}
        </section>
    );
}
