import { InternalMessageType } from '@messaging';
import { LOCK_AFTER, TELL_EVERY } from '@shared/constants/lock';
import { noOp } from 'wallet-common-helpers';
import { popupMessageHandler } from './message-handler';

/** Chrome stops an idle background, and the passcode is gone with it. So a wallet that stays open says that it is in use. */
export function stayUnlocked() {
    let lastUse = Date.now();
    const use = () => {
        lastUse = Date.now();
    };
    ['pointerdown', 'keydown', 'wheel'].forEach((name) =>
        window.addEventListener(name, use, { capture: true, passive: true })
    );
    setInterval(() => {
        const idle = Date.now() - lastUse;
        if (idle < LOCK_AFTER)
            popupMessageHandler.sendInternalMessage(InternalMessageType.WalletInUse, idle).catch(noOp);
    }, TELL_EVERY);
}
