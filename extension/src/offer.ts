// When to offer the setup: once on first install, once for someone updating
// to a version that has it, and after "Not Now" once more after the next
// update. No VS Code here, so it can be unit tested.

/** What was answered, kept in the global state. */
export interface OfferState {
    answer?: 'setUp' | 'notNow' | 'never';
    /** How many times "Not Now" was chosen. */
    notNow?: number;
    /** The extension's version when the offer was last answered. */
    version?: string;
}

export const OFFER_KEY = 'nandwright.setupOffer';

export function shouldOffer(state: OfferState | undefined, version: string): boolean {
    if (!state?.answer) {
        return true;
    }
    if (state.answer !== 'notNow') {
        return false;
    }
    return (state.notNow ?? 1) < 2 && state.version !== version;
}

export function afterAnswer(state: OfferState | undefined, answer: OfferState['answer'], version: string): OfferState {
    return {
        answer,
        notNow: (state?.notNow ?? 0) + (answer === 'notNow' ? 1 : 0),
        version,
    };
}

// When to ask for a star on GitHub: after a student has passed many tests on
// several days, a week after first use, at most twice, and never together
// with the setup offer.

/** What is known about the star prompt, kept in the global state. */
export interface StarState {
    /** When the extension was first activated, in ms. */
    firstSeen?: number;
    /** Passing test scripts so far. */
    passes?: number;
    /** Local dates (YYYY-MM-DD) of passes, kept only up to the days needed. */
    days?: string[];
    /** How many times it was asked. */
    asked?: number;
    /** When it was last asked, in ms. */
    lastAsked?: number;
    /** Starred or told not to ask: never again. */
    done?: boolean;
}

export type StarAnswer = 'starred' | 'later' | 'never';

export const STAR_KEY = 'nandwright.starPrompt';

const DAY_MS = 24 * 60 * 60 * 1000;
export const STAR_MIN_PASSES = 10;
export const STAR_MIN_DAYS = 3;
export const STAR_MIN_AGE_DAYS = 7;
export const STAR_RETRY_DAYS = 30;
export const STAR_MAX_ASKS = 2;

/** The local date of a time, as YYYY-MM-DD. */
export function localDay(now: number): string {
    const d = new Date(now);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Remembers the first activation. */
export function markFirstSeen(state: StarState | undefined, now: number): StarState {
    return state?.firstSeen === undefined ? { ...state, firstSeen: now } : state;
}

/** Counts one passing script. */
export function recordPass(state: StarState | undefined, now: number): StarState {
    const day = localDay(now);
    const days = state?.days ?? [];
    return {
        ...state,
        passes: (state?.passes ?? 0) + 1,
        days: days.includes(day) || days.length >= STAR_MIN_DAYS ? days : [...days, day],
    };
}

export function shouldAskStar(state: StarState | undefined, now: number): boolean {
    if (!state || state.done || state.firstSeen === undefined) {
        return false;
    }
    const asked = state.asked ?? 0;
    if (asked >= STAR_MAX_ASKS) {
        return false;
    }
    if ((state.passes ?? 0) < STAR_MIN_PASSES || (state.days?.length ?? 0) < STAR_MIN_DAYS) {
        return false;
    }
    if (now - state.firstSeen < STAR_MIN_AGE_DAYS * DAY_MS) {
        return false;
    }
    return asked === 0 || now - (state.lastAsked ?? 0) >= STAR_RETRY_DAYS * DAY_MS;
}

export function afterStarAnswer(state: StarState | undefined, answer: StarAnswer, now: number): StarState {
    const asked = (state?.asked ?? 0) + 1;
    return {
        ...state,
        asked,
        lastAsked: now,
        done: answer !== 'later' || asked >= STAR_MAX_ASKS,
    };
}
