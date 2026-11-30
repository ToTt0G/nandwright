// When the setup and the star prompt are offered.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StarState, afterAnswer, afterStarAnswer, localDay, markFirstSeen, recordPass, shouldAskStar, shouldOffer } from '../../offer';

test('offered once to someone who never answered, on install or update', () => {
    assert.equal(shouldOffer(undefined, '0.4.0'), true);
    assert.equal(shouldOffer({}, '0.4.0'), true);
});

test('never again after Set Up or Don\'t Ask Again', () => {
    assert.equal(shouldOffer(afterAnswer(undefined, 'setUp', '0.4.0'), '0.5.0'), false);
    assert.equal(shouldOffer(afterAnswer(undefined, 'never', '0.4.0'), '0.5.0'), false);
});

test('Not Now: once more after the next update, then never', () => {
    const first = afterAnswer(undefined, 'notNow', '0.4.0');
    assert.equal(shouldOffer(first, '0.4.0'), false);
    assert.equal(shouldOffer(first, '0.4.1'), true);
    const second = afterAnswer(first, 'notNow', '0.4.1');
    assert.equal(shouldOffer(second, '0.4.1'), false);
    assert.equal(shouldOffer(second, '0.5.0'), false);
});

// When a star on GitHub is asked for.

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date(2026, 0, 1, 12).getTime();

/** A state that has passed `passes` scripts on `days` different days, first seen at T0. */
function enjoyed(passes: number, days: number): StarState {
    let state: StarState = markFirstSeen(undefined, T0);
    for (let i = 0; i < passes; i++) {
        state = recordPass(state, T0 + (i % days) * DAY);
    }
    return state;
}

test('star: needs 10 passes, 3 days and a week', () => {
    const week = T0 + 8 * DAY;
    assert.equal(shouldAskStar(undefined, week), false);
    assert.equal(shouldAskStar(enjoyed(10, 3), week), true);
    assert.equal(shouldAskStar(enjoyed(9, 3), week), false);
    assert.equal(shouldAskStar(enjoyed(30, 2), week), false);
    assert.equal(shouldAskStar(enjoyed(10, 3), T0 + 6 * DAY), false);
    assert.equal(shouldAskStar({ passes: 10, days: ['a', 'b', 'c'] }, week), false);
});

test('star: passes on one day count once as a day', () => {
    const state = recordPass(recordPass(markFirstSeen(undefined, T0), T0), T0 + 1000);
    assert.equal(state.passes, 2);
    assert.equal(state.days?.length, 1);
    assert.equal(localDay(T0), '2026-01-01');
});

test('star: the first activation is only remembered once', () => {
    const state = markFirstSeen(undefined, T0);
    assert.equal(markFirstSeen(state, T0 + DAY).firstSeen, T0);
});

test('star: Star and Don\'t Ask Again end it', () => {
    const ready = enjoyed(10, 3);
    const later = T0 + 100 * DAY;
    assert.equal(shouldAskStar(afterStarAnswer(ready, 'starred', later), later + 365 * DAY), false);
    assert.equal(shouldAskStar(afterStarAnswer(ready, 'never', later), later + 365 * DAY), false);
});

test('star: Maybe Later asks once more, after 30 days, then never', () => {
    const ready = enjoyed(10, 3);
    const first = T0 + 8 * DAY;
    const after = afterStarAnswer(ready, 'later', first);
    assert.equal(shouldAskStar(after, first + 29 * DAY), false);
    assert.equal(shouldAskStar(after, first + 30 * DAY), true);
    const second = afterStarAnswer(after, 'later', first + 30 * DAY);
    assert.equal(second.asked, 2);
    assert.equal(shouldAskStar(second, first + 400 * DAY), false);
});
