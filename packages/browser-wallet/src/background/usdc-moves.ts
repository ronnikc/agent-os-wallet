import { followMoves, moveAlarm } from '@shared/usdc';
import { logError } from '@shared/utils/log-helpers';

/** Finish moves of USDC while the wallet is closed. Everything is signed already, so this needs no key. */
chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name !== moveAlarm) return;
    followMoves()
        .then((open) => (open ? undefined : chrome.alarms.clear(moveAlarm)))
        .catch(logError);
});
