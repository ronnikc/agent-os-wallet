import React, { useState } from 'react';
import { useAsyncMemo } from 'wallet-common-helpers';
import { ConcordiumGRPCClient } from '@concordium/web-sdk';
import { agentIndex, deriveAccount, UsdcNetwork } from '@shared/usdc';
import { AgentId, endLink, linkOn, registerKey, setReference } from './agentId';
import { short } from './model';
import { Row } from './parts';
import { Registry } from './registry';

type Props = {
    client: ConcordiumGRPCClient;
    registry: Registry;
    id: AgentId;
    network: UsdcNetwork;
    seed: string;
    ownerKey?: string;
    owner: string;
    cost: string;
    busy: string;
    act: (working: string, task: () => Promise<unknown>) => void;
};
/** Link the account of the agent on one network to its Agent ID, in public and only if the owner wants it. */
export default function UsdcLink({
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
}: Props): JSX.Element | null {
    const account = useAsyncMemo(async () => deriveAccount(network, seed, await agentIndex(id.payer)), undefined, [
        network,
        seed,
        id.payer,
    ]);
    const [review, setReview] = useState(false);
    const [ending, setEnding] = useState(false);
    const { links, open } = id;
    const on = linkOn(id, network.id);
    const sent = open?.namespace === network.id;
    // The Agent ID refers to one account. An account on a second network only needs its own registration.
    const second = Boolean(links?.some((l) => l.referenced && l !== on));
    const linked = Boolean(on?.registered && (on.referenced || second));
    const ends = on?.referenced ? 2 : 1;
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
    const started = Boolean(on?.registered || sent);
    const status = (linked && 'Linked in public') || (started && 'Not finished') || 'Not linked';
    if (!account) return null;

    return (
        <section className="aw-usdc-link">
            <Row title={network.name}>{status}</Row>
            <Row title="Agent’s account">{short(account.address)}</Row>
            {!started && !review && (
                <>
                    <small>
                        Shops that get USDC from this account can then find your Agent ID. Payments work without it.
                    </small>
                    <button
                        type="button"
                        disabled={waiting}
                        onClick={() => {
                            setEnding(false);
                            setReview(true);
                        }}
                    >
                        Link this account
                    </button>
                </>
            )}
            {!started && review && (
                <>
                    <p>
                        <strong>This link is public for good.</strong> Everyone can see that {short(account.address)} on{' '}
                        {network.name} and {owner} on Concordium belong together, with all their payments. You can end
                        the link, but it stays in the history. Your name and identity data are not shown.
                    </p>
                    <Row title="Network fee">{second ? cost : `${cost}, for each of 2 steps`}</Row>
                    {step(second ? 'Register the account' : 'Step 1 of 2: Register the account', (key) =>
                        registerKey(client, registry, id, key, network, account)
                    )}
                    <button type="button" disabled={Boolean(busy)} onClick={() => setReview(false)}>
                        Not now
                    </button>
                </>
            )}
            {on?.registered && !linked && !open && (
                <>
                    {!ending &&
                        step('Step 2 of 2: Add it to the Agent ID', (key) =>
                            setReference(client, registry, id, key, network.id)
                        )}
                    <button
                        type="button"
                        disabled={waiting}
                        onClick={() => send((key) => endLink(client, registry, id, key, network.id))}
                    >
                        {ending ? 'Step 2 of 2: Revoke the registration' : 'Revoke the registration'}
                    </button>
                </>
            )}
            {linked && !open && !ending && (
                <button
                    type="button"
                    disabled={waiting}
                    onClick={() => {
                        setReview(false);
                        setEnding(true);
                    }}
                >
                    End this link
                </button>
            )}
            {linked && !open && ending && (
                <>
                    <small>
                        Shops can then no longer find this Agent ID from a payment.
                        {ends === 2 && ' This takes 2 steps.'}
                    </small>
                    {step(ends === 2 ? 'Step 1 of 2: Remove it from the Agent ID' : 'Revoke the registration', (key) =>
                        endLink(client, registry, id, key, network.id)
                    )}
                    <button type="button" disabled={Boolean(busy)} onClick={() => setEnding(false)}>
                        Keep the link
                    </button>
                </>
            )}
        </section>
    );
}
