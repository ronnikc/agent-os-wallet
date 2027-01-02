/** An open wallet asks for the passcode again after this time without a click or a key. */
export const LOCK_AFTER = 15 * 60 * 1000;
/** How often an open wallet tells the background that it is in use. Chrome stops a background that hears nothing for 30 seconds. */
export const TELL_EVERY = 20 * 1000;
