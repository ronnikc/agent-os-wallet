import React, { CSSProperties } from 'react';
import clsx from 'clsx';
import Button from '@popup/popupX/shared/Button';
import Text from '@popup/popupX/shared/Text';
import { Payment } from '@popup/popupX/pages/Base/payments';
import { chainLink } from '@shared/usdc';
import { onlyTime } from './util';
import { TRANSACTION_ELEMENT_HEIGHT, SPACING } from './TransactionElement';

/** A payment in USDC in a TransactionList. It opens on the explorer of its network. */
export default function UsdcElement({ payment, style }: { payment: Payment; style?: CSSProperties }) {
    const { network, hash, title, time, other, amount, out } = payment;
    return (
        <Button.Base
            className="transaction-log__transaction"
            style={{ ...style, height: TRANSACTION_ELEMENT_HEIGHT - SPACING }}
            onClick={() => window.open(chainLink(network, 'tx', hash), '_blank')}
        >
            <div className="transaction value">
                <Text.Label className="type">{title}</Text.Label>
                <Text.Label className={clsx(!out && 'income')}>{amount}</Text.Label>
            </div>
            <div className="transaction info">
                <Text.Capture>{onlyTime(new Date(time))}</Text.Capture>
                <Text.Capture>{`${network.name} · ${other}`}</Text.Capture>
            </div>
        </Button.Base>
    );
}
