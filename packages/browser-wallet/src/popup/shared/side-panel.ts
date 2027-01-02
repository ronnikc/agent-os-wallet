import { isSidePanel } from './window-helpers';

type Open = (options: { windowId: number }) => Promise<void>;
// The types of Chrome we use do not know it yet. Older versions of Chrome do not have it.
const panel = chrome.sidePanel as unknown as { open?: Open } | undefined;
export const openSidePanel: Open | undefined = panel?.open && ((options) => panel.open!(options));

/** Every window of Chrome can have a panel. Only the newest one stays, so that a request is shown once. */
export function keepNewestSidePanel() {
    if (!isSidePanel) return;
    const others = new BroadcastChannel('side-panel');
    others.onmessage = () => window.close();
    others.postMessage('opened');
}
