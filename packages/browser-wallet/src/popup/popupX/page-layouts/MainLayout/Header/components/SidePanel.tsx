import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Columns from '@assets/svgX/text-columns.svg';
import { isFullscreenWindow, isSidePanel, isSpawnedWindow } from '@popup/shared/window-helpers';
import { openSidePanel } from '@popup/shared/side-panel';
import Text from '@popup/popupX/shared/Text';

/** Opens the wallet in the panel next to the page. A window of Chrome from the icon is never higher than 600 pixels. */
export default function SidePanel() {
    const { t } = useTranslation('x', { keyPrefix: 'header.fullscreen' });
    const [windowId, setWindowId] = useState<number>();
    const offered = !!openSidePanel && !isSidePanel && !isFullscreenWindow && !isSpawnedWindow;
    useEffect(() => {
        // Chrome opens the panel only as a direct answer to a click, so the number of the window has to be here before.
        if (offered) chrome.windows.getCurrent().then(({ id }) => setWindowId(id));
    }, [offered]);
    if (!offered || windowId === undefined) return null;
    return (
        <div className="main-header__fullscreen">
            <button
                type="button"
                className="main-header__fullscreen_button"
                title={t('sidePanelTitle')}
                onClick={() => openSidePanel?.({ windowId }).then(() => window.close())}
            >
                <Text.UiKit>{t('sidePanel')}</Text.UiKit>
                <Columns />
            </button>
        </div>
    );
}
