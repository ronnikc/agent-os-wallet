import { ExtensionMessageHandler } from '@messaging';
import { parse } from '@shared/utils/payload-helpers';
import { BackgroundResponseStatus } from '@shared/utils/types';
import { LOCK_AFTER } from '@shared/constants/lock';
import { memoryStoreUpdate } from '@shared/storage/access';

export const MemoryStoreKeys = {
    Passcode: 'passcode',
};

type StoreValue = string;

function createStore(initialValue: StoreValue) {
    let value = initialValue;

    return {
        get() {
            return value;
        },
        set(newValue: StoreValue) {
            value = newValue;
            // Local storage is used to trigger update
            // In all components that are currently using this storage
            memoryStoreUpdate.set(Date.now());
            return newValue;
        },
    };
}

const MemoryStore = {
    [MemoryStoreKeys.Passcode]: createStore(''),
};

let lastUse = 0;
let lock: ReturnType<typeof setTimeout>;
/**
 * An open wallet tells how long ago its owner clicked or typed in it. That also keeps this worker alive, and the passcode with it.
 * The passcode is forgotten when nobody used any window of the wallet for a while, also if one is still open.
 */
export function walletUsed(idle: number) {
    lastUse = Math.max(lastUse, Date.now() - idle);
    clearTimeout(lock);
    lock = setTimeout(() => {
        const passcode = MemoryStore[MemoryStoreKeys.Passcode];
        if (passcode.get()) passcode.set('');
    }, lastUse + LOCK_AFTER - Date.now());
}

type MemoryStoreInput = { key: string; method: 'get' | 'set'; value: string };

export const createMemoryStoreHandler: ExtensionMessageHandler = (msg, _sender, respond) => {
    const { key, method, value }: MemoryStoreInput = parse(msg.payload);

    try {
        if (method === 'set') walletUsed(0);
        respond(MemoryStore[key][method](value));
    } catch (e) {
        respond({ status: BackgroundResponseStatus.Error, error: (e as Error).message });
    }

    return true;
};

export const memoryStoreAccess = (key: string) => MemoryStore[key];
