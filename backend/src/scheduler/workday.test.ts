import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activityCheckAction,
  sessionCheckAction,
  checkDue,
  checkExpired,
  closeMinutes,
  confirmationSecondsLeft,
  isOffHours,
  promptMinutes,
  parseWeekdaySchedule,
  resolveWorkday,
  zonedNow,
  type WorkdayConfig,
} from "./workday";

/**
 * The working-day arithmetic.
 *
 * These are here because the whole feature turns on date maths in a timezone
 * that is not the server's. Render runs in UTC; getting this wrong does not
 * throw, it just fires the end of the day three hours late, or on the wrong
 * date, and nothing in a type check or a build would notice.
 */

const BA = "America/Argentina/Buenos_Aires";

const config: WorkdayConfig = {
  workingWeekdays: [1, 2, 3, 4, 5],
  startTime: "09:00",
  endTime: "17:30",
  weekdaySchedule: {},
  timezone: BA,
  confirmationDelayMinutes: 0,
  confirmationTimeoutSeconds: 120,
  recheckIntervalMinutes: 30,
  enabled: true,
  lateToleranceFirstHalfMinutes: 25,
  lateToleranceSecondHalfMinutes: 25,
};

describe("zonedNow", () => {
  it("reports the configured zone's wall clock, not UTC", () => {
    // 20:35 UTC is 17:35 in Buenos Aires (-03). Reading the UTC hour here is the
    // bug this whole module exists to avoid.
    const now = zonedNow(BA, new Date("2026-03-10T20:35:00Z"));
    assert.equal(now.minutes, 17 * 60 + 35);
    assert.equal(now.day, "2026-03-10");
  });

  it("keeps the local calendar date when UTC has already rolled over", () => {
    // 01:30 UTC on the 11th is still 22:30 on the 10th in Buenos Aires. Using the
    // UTC date as the job's per-day key would let a day be claimed twice.
    const now = zonedNow(BA, new Date("2026-03-11T01:30:00Z"));
    assert.equal(now.day, "2026-03-10");
    assert.equal(now.minutes, 22 * 60 + 30);
  });

  it("counts local midnight as minute 0, not 1440", () => {
    // The reason for hourCycle: "h23". Some runtimes report midnight as hour 24
    // under hour12: false, which would put every job past the end of its day.
    const now = zonedNow(BA, new Date("2026-03-11T03:00:00Z"));
    assert.equal(now.minutes, 0);
    assert.equal(now.day, "2026-03-11");
  });

  it("reports the weekday in the configured zone", () => {
    // Sunday 22:30 local, already Monday in UTC.
    const now = zonedNow(BA, new Date("2026-03-09T01:30:00Z"));
    assert.equal(now.weekday, 0);
  });
});

describe("resolveWorkday", () => {
  it("opens a weekday that is in the pattern", () => {
    const day = resolveWorkday(config, 3, null);
    assert.equal(day.working, true);
    assert.equal(day.startMinutes, 9 * 60);
    assert.equal(day.endMinutes, 17 * 60 + 30);
  });

  it("closes a weekday that is not", () => {
    assert.equal(resolveWorkday(config, 6, null).working, false);
    assert.equal(resolveWorkday(config, 0, null).working, false);
  });

  it("follows a pattern that is not Monday to Friday", () => {
    const sixDays = { ...config, workingWeekdays: [1, 2, 3, 4, 5, 6] };
    assert.equal(resolveWorkday(sixDays, 6, null).working, true);
  });

  it("lets a holiday close a working weekday", () => {
    const day = resolveWorkday(config, 3, {
      working: false,
      startTime: null,
      endTime: null,
    });
    assert.equal(day.working, false);
  });

  it("lets an exception open a weekend", () => {
    const day = resolveWorkday(config, 6, {
      working: true,
      startTime: null,
      endTime: null,
    });
    assert.equal(day.working, true);
    // Inherits the default hours when the exception does not give its own.
    assert.equal(day.endMinutes, 17 * 60 + 30);
  });

  it("lets an exception override the hours for a half day", () => {
    const day = resolveWorkday(config, 4, {
      working: true,
      startTime: "09:00",
      endTime: "13:00",
    });
    assert.equal(day.endMinutes, 13 * 60);
  });

  it("uses a weekday's own hours over the global ones", () => {
    const short = { ...config, weekdaySchedule: { "2": { start: "09:00", end: "15:00" } } };
    const tuesday = resolveWorkday(short, 2, null);
    assert.equal(tuesday.startMinutes, 9 * 60);
    assert.equal(tuesday.endMinutes, 15 * 60);
    // Monday has no entry and keeps the global hours.
    assert.equal(resolveWorkday(short, 1, null).endMinutes, 17 * 60 + 30);
  });

  it("lets a date exception beat the weekday's own hours", () => {
    const short = { ...config, weekdaySchedule: { "2": { start: "10:00", end: "15:00" } } };
    const day = resolveWorkday(short, 2, { working: true, startTime: null, endTime: "12:00" });
    assert.equal(day.startMinutes, 10 * 60);
    assert.equal(day.endMinutes, 12 * 60);
  });

  it("drops malformed weekday entries", () => {
    assert.deepEqual(
      parseWeekdaySchedule({ "2": { start: "9", end: "15:00" }, "7": { start: "09:00", end: "10:00" }, "3": { start: "08:00", end: "14:00" } }),
      { "3": { start: "08:00", end: "14:00" } }
    );
    assert.deepEqual(parseWeekdaySchedule(null), {});
  });

  it("returns null minutes for a malformed time instead of throwing", () => {
    const broken = { ...config, endTime: "25:99" };
    assert.equal(resolveWorkday(broken, 3, null).endMinutes, null);
  });
});

describe("derived prompt and close times", () => {
  it("puts the prompt at the end of the day plus the grace period", () => {
    const day = resolveWorkday({ ...config, confirmationDelayMinutes: 15 }, 3, null);
    const withDelay = { ...config, confirmationDelayMinutes: 15 };
    assert.equal(promptMinutes(day, withDelay), 17 * 60 + 45);
  });

  it("puts the close a whole number of minutes after the prompt", () => {
    // 90 seconds still has to occupy a minute slot: the scheduler only has
    // minute resolution, so a rounded-down timeout would close before the
    // answer window had actually elapsed.
    const withTimeout = { ...config, confirmationTimeoutSeconds: 90 };
    const day = resolveWorkday(withTimeout, 3, null);
    assert.equal(closeMinutes(day, withTimeout), 17 * 60 + 30 + 2);
  });

  it("clamps to 23:59 rather than running past midnight", () => {
    // A derived time of 24:10 would never be reached inside the same local day,
    // so the day would never close: everyone stays marked as working and every
    // task stays in progress. Late is wrong by minutes; never is wrong by a day.
    const late = {
      ...config,
      endTime: "23:50",
      confirmationDelayMinutes: 20,
      confirmationTimeoutSeconds: 600,
    };
    const day = resolveWorkday(late, 3, null);
    assert.equal(promptMinutes(day, late), 23 * 60 + 59);
    assert.equal(closeMinutes(day, late), 23 * 60 + 59);
  });

  it("returns null when the day's end time is unusable", () => {
    const broken = { ...config, endTime: "nope" };
    const day = resolveWorkday(broken, 3, null);
    assert.equal(promptMinutes(day, broken), null);
    assert.equal(closeMinutes(day, broken), null);
  });
});

describe("isOffHours", () => {
  it("covers a closed day end to end", () => {
    const weekend = resolveWorkday(config, 6, null);
    assert.equal(isOffHours(weekend, config, 0), true);
    assert.equal(isOffHours(weekend, config, 12 * 60), true);
    assert.equal(isOffHours(weekend, config, 23 * 60 + 59), true);
  });

  it("is false inside a working day's own hours", () => {
    const day = resolveWorkday(config, 3, null);
    assert.equal(isOffHours(day, config, 9 * 60), false);
    assert.equal(isOffHours(day, config, 13 * 60), false);
    // 17:29 is still inside; the prompt goes out at 17:30.
    assert.equal(isOffHours(day, config, 17 * 60 + 29), false);
  });

  it("starts at the prompt time, grace period included", () => {
    const withDelay = { ...config, confirmationDelayMinutes: 15 };
    const day = resolveWorkday(withDelay, 3, null);
    assert.equal(isOffHours(day, withDelay, 17 * 60 + 40), false);
    assert.equal(isOffHours(day, withDelay, 17 * 60 + 45), true);
  });

  it("still reports off-hours after midnight on a working day", () => {
    // The case the whole recurring check turns on: 02:00 on a Tuesday is a
    // working day by the calendar, but nobody's hours have started, so someone
    // who has been "working" since Monday evening still gets asked.
    const day = resolveWorkday(config, 2, null);
    assert.equal(isOffHours(day, config, 2 * 60), true);
    assert.equal(isOffHours(day, config, 8 * 60 + 59), true);
    assert.equal(isOffHours(day, config, 9 * 60), false);
  });

  it("reports false for malformed hours instead of prompting everybody", () => {
    // An unusable configuration must not read as "out of hours for the whole
    // roster", which would ask everyone at once and disconnect whoever missed it.
    const broken = { ...config, endTime: "nope" };
    assert.equal(isOffHours(resolveWorkday(broken, 3, null), broken, 3 * 60), false);
  });
});

describe("checkDue", () => {
  const now = new Date("2026-03-10T23:00:00Z");

  it("is due when nobody has ever been asked", () => {
    assert.equal(checkDue(null, 30, now), true);
  });

  it("is not due before the interval has elapsed", () => {
    const asked = new Date(now.getTime() - 29 * 60_000);
    assert.equal(checkDue(asked, 30, now), false);
  });

  it("is due exactly on the interval", () => {
    const asked = new Date(now.getTime() - 30 * 60_000);
    assert.equal(checkDue(asked, 30, now), true);
  });

  it("fires immediately on a stamp from a previous stretch", () => {
    // This is what makes the first prompt of an evening need no special case:
    // yesterday's stamp is older than any interval.
    const yesterday = new Date(now.getTime() - 20 * 60 * 60_000);
    assert.equal(checkDue(yesterday, 30, now), true);
  });
});

describe("checkExpired", () => {
  const now = new Date("2026-03-10T23:00:00Z");
  const asked = new Date(now.getTime() - 5 * 60_000);

  it("is not expired when there is no prompt outstanding", () => {
    assert.equal(checkExpired(null, null, 120, now), false);
  });

  it("is not expired once they answered after being asked", () => {
    const answered = new Date(asked.getTime() + 10_000);
    assert.equal(checkExpired(asked, answered, 120, now), false);
  });

  it("ignores an answer that predates the question", () => {
    // Yesterday's confirmation must not clear today's check.
    const stale = new Date(asked.getTime() - 60_000);
    assert.equal(checkExpired(asked, stale, 120, now), true);
  });

  it("is not expired while still inside the answer window", () => {
    const justAsked = new Date(now.getTime() - 30_000);
    assert.equal(checkExpired(justAsked, null, 120, now), false);
  });

  it("expires exactly on the timeout", () => {
    const onTheDot = new Date(now.getTime() - 120_000);
    assert.equal(checkExpired(onTheDot, null, 120, now), true);
  });
});

describe("confirmationSecondsLeft", () => {
  const now = new Date("2026-03-10T23:00:00Z");
  const secondsAgo = (seconds: number) => new Date(now.getTime() - seconds * 1000);

  it("is null when nobody was asked", () => {
    assert.equal(confirmationSecondsLeft(null, null, 120, now), null);
  });

  it("counts down from the prompt", () => {
    assert.equal(confirmationSecondsLeft(secondsAgo(30), null, 120, now), 90);
  });

  it("is null once answered", () => {
    const asked = secondsAgo(30);
    assert.equal(confirmationSecondsLeft(asked, secondsAgo(10), 120, now), null);
  });

  it("ignores an answer that predates the question", () => {
    assert.equal(confirmationSecondsLeft(secondsAgo(30), secondsAgo(60), 120, now), 90);
  });

  it("is null once the window has run out", () => {
    assert.equal(confirmationSecondsLeft(secondsAgo(120), null, 120, now), null);
  });
});

describe("activityCheckAction", () => {
  const now = new Date("2026-03-10T23:00:00Z");
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

  it("disconnects on a question left unanswered with no live timer", () => {
    // The restart backstop. It is also what fired every minute when a stale
    // question from an earlier stretch was never cleared.
    const state = { lastPromptedAt: minutesAgo(90), lastConfirmedAt: null, missedChecks: 0 };
    assert.equal(activityCheckAction(state, config, now, false), "disconnect");
  });

  it("does not disconnect right after a status change", () => {
    // A status change stamps both with the same instant, which buries the old
    // unanswered question: the next one is simply one interval away.
    const changed = minutesAgo(1);
    const state = { lastPromptedAt: changed, lastConfirmedAt: changed, missedChecks: 0 };
    assert.equal(activityCheckAction(state, config, now, false), "skip");
  });

  it("asks once the configured interval has passed since the status change", () => {
    const changed = minutesAgo(30);
    const state = { lastPromptedAt: changed, lastConfirmedAt: changed, missedChecks: 0 };
    assert.equal(activityCheckAction(state, config, now, false), "prompt");
    const shorter = { ...config, recheckIntervalMinutes: 45 };
    assert.equal(activityCheckAction(state, shorter, now, false), "skip");
  });

  it("waits while the answer window is still open", () => {
    const state = { lastPromptedAt: new Date(now.getTime() - 30_000), lastConfirmedAt: null, missedChecks: 0 };
    assert.equal(activityCheckAction(state, config, now, false), "wait");
  });

  it("leaves an expired question to the live timer when there is one", () => {
    const state = { lastPromptedAt: minutesAgo(5), lastConfirmedAt: null, missedChecks: 0 };
    assert.equal(activityCheckAction(state, config, now, true), "wait");
  });

  it("retries a miss on the interval instead of disconnecting", () => {
    const state = { lastPromptedAt: minutesAgo(10), lastConfirmedAt: null, missedChecks: 1 };
    assert.equal(activityCheckAction(state, config, now, false), "skip");
    const due = { ...state, lastPromptedAt: minutesAgo(30) };
    assert.equal(activityCheckAction(due, config, now, false), "prompt");
  });
});

describe("sessionCheckAction", () => {
  const rules = { confirmationTimeoutSeconds: 120, recheckIntervalMinutes: 30 };
  const start = new Date("2026-11-30T02:00:00Z");
  const end = new Date("2026-11-30T04:00:00Z");
  const minutes = (n: number) => new Date(end.getTime() + n * 60_000);
  // Switching to Working stamps both timestamps with the same instant.
  const fresh = { sessionEndsAt: end, lastPromptedAt: start, lastConfirmedAt: start, missedChecks: 0 };

  it("never asks an open-ended session, however long it runs", () => {
    const state = { ...fresh, sessionEndsAt: null };
    assert.equal(sessionCheckAction(state, rules, minutes(60 * 24), false), "skip");
  });

  it("does not ask before the declared end", () => {
    assert.equal(sessionCheckAction(fresh, rules, minutes(-1), false), "skip");
  });

  it("asks once the declared end has passed", () => {
    assert.equal(sessionCheckAction(fresh, rules, end, false), "prompt");
  });

  it("waits inside the answer window, then closes", () => {
    const asked = { ...fresh, lastPromptedAt: minutes(0) };
    assert.equal(sessionCheckAction(asked, rules, minutes(1), false), "wait");
    assert.equal(sessionCheckAction(asked, rules, minutes(3), false), "close");
  });

  it("leaves an expired question to a live timer that is still going to resolve it", () => {
    const asked = { ...fresh, lastPromptedAt: minutes(0) };
    assert.equal(sessionCheckAction(asked, rules, minutes(3), true), "wait");
  });

  it("is quiet again once answered", () => {
    const answered = { ...fresh, lastPromptedAt: minutes(0), lastConfirmedAt: minutes(1) };
    assert.equal(sessionCheckAction(answered, rules, minutes(90), false), "skip");
  });

  it("asks about a later end after keeping on", () => {
    const extended = {
      sessionEndsAt: minutes(61),
      lastPromptedAt: minutes(0),
      lastConfirmedAt: minutes(1),
      missedChecks: 0,
    };
    assert.equal(sessionCheckAction(extended, rules, minutes(30), false), "skip");
    assert.equal(sessionCheckAction(extended, rules, minutes(61), false), "prompt");
  });

  it("gives an unreachable freelancer one grace interval before trying again", () => {
    const missed = { ...fresh, lastPromptedAt: minutes(0), missedChecks: 1 };
    assert.equal(sessionCheckAction(missed, rules, minutes(10), false), "skip");
    assert.equal(sessionCheckAction(missed, rules, minutes(30), false), "prompt");
  });
});
