import { LOCK_AFTER } from '@shared/constants/lock';

const passcode = () => {
    let store: { get: () => string; set: (value: string) => string };
    let used: (idle: number) => void;
    jest.isolateModules(() => {
        // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
        const memory = require('@background/memory-store');
        store = memory.memoryStoreAccess(memory.MemoryStoreKeys.Passcode);
        used = memory.walletUsed;
        memory.createMemoryStoreHandler(
            { payload: JSON.stringify({ key: 'passcode', method: 'set', value: 'secret' }) },
            {},
            () => undefined
        );
    });
    return { get: () => store.get(), used: (idle: number) => used(idle) };
};

beforeEach(() => {
    jest.useFakeTimers();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).chrome = { storage: { session: { set: async () => undefined } } };
});
afterEach(() => jest.useRealTimers());

test('the passcode is forgotten a while after the last click, also if the wallet stays open', () => {
    const p = passcode();
    jest.advanceTimersByTime(LOCK_AFTER - 1000);
    expect(p.get()).toBe('secret');
    p.used(0);
    jest.advanceTimersByTime(LOCK_AFTER - 1000);
    expect(p.get()).toBe('secret');
    // The window is still open and says so, but nobody touched it.
    p.used(LOCK_AFTER - 1000);
    jest.advanceTimersByTime(1000);
    expect(p.get()).toBe('');
});

test('a forgotten window does not lock the one that is in use', () => {
    const p = passcode();
    jest.advanceTimersByTime(LOCK_AFTER - 1000);
    p.used(5000);
    p.used(LOCK_AFTER - 500);
    jest.advanceTimersByTime(LOCK_AFTER - 6000);
    expect(p.get()).toBe('secret');
    jest.advanceTimersByTime(1001);
    expect(p.get()).toBe('');
});
