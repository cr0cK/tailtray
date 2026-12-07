import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
    DEBOUNCE_MS, MIN_GAP_MS, NotificationReader, pollSeconds, RAN_LONG_MS, RETRY_FIRST_MS,
    RETRY_MAX_MS, wantsRefresh, Watcher, WATCH_ARGS,
} from '../src/watch.js';

// A notification as `tailscale debug watch-ipn` prints it: indented with tabs, then a newline.
const printed = notification => `${JSON.stringify(notification, null, '\t')}\n`;
const INITIAL = printed({Version: '1.0', SessionID: 'S', ErrMessage: null, State: 6, Prefs: {}});
const PREFS = printed({Version: '1.0', ErrMessage: null, LoginFinished: null, State: null, Prefs: {WantRunning: false}});
const ENDPOINTS = printed({Version: '1.0', ErrMessage: null, State: null, Prefs: null,
    PeerChangedPatch: [{NodeID: 7, Endpoints: ['192.0.2.1:41641'], DERPRegion: 3}]});
const ONLINE = printed({Version: '1.0', PeerChangedPatch: [{NodeID: 7, Online: false, LastSeen: '2026-01-01T00:00:00Z'}]});

test('the watcher asks for the initial state and narrow peer patches', () => {
    assert.deepEqual(WATCH_ARGS, ['debug', 'watch-ipn', '--initial', '--peer-patches']);
});

test('the fallback poll is the interval times six, at least a minute, while watching', () => {
    assert.equal(pollSeconds(5, true), 60);
    assert.equal(pollSeconds(10, true), 60);
    assert.equal(pollSeconds(30, true), 180);
    assert.equal(pollSeconds(60, true), 360);
    assert.equal(pollSeconds(10, false), 10);
    assert.equal(pollSeconds(60, false), 60);
});

test('which notifications call for a refresh', () => {
    for (const field of ['ErrMessage', 'LoginFinished', 'State', 'Prefs', 'BrowseToURL', 'SelfChange',
        'PeersChanged', 'PeersRemoved', 'UserProfiles', 'Health'])
        assert.equal(wantsRefresh(JSON.stringify({Version: '1', [field]: {}})), true, field);
    assert.equal(wantsRefresh(JSON.stringify({Version: '1', State: 0})), true, 'State 0 is NoState');
    // Null fields are how Go prints the absent ones.
    assert.equal(wantsRefresh(JSON.stringify({Version: '1', ErrMessage: null, State: null, Prefs: null})), false);
    for (const field of ['Engine', 'FilesWaiting', 'IncomingFiles', 'OutgoingFiles', 'DriveShares',
        'ClientVersion', 'SuggestedExitNode', 'PeerState', 'Policy'])
        assert.equal(wantsRefresh(JSON.stringify({Version: '1', [field]: {}})), false, field);
    assert.equal(wantsRefresh(ENDPOINTS), false, 'endpoints and relay only');
    assert.equal(wantsRefresh(printed({PeerChangedPatch: [{NodeID: 1, LastSeen: 'x'}]})), false, 'last seen only');
    assert.equal(wantsRefresh(ONLINE), true, 'a peer goes offline');
    assert.equal(wantsRefresh(printed({PeerChangedPatch: [{NodeID: 1}, {NodeID: 2, Online: true}]})), true);
    assert.equal(wantsRefresh('not json'), true, 'unreadable text refreshes');
    assert.equal(wantsRefresh('[1]'), false, 'an array has none of the fields');
    assert.equal(wantsRefresh('3'), true);
});

test('the reader splits indented notifications arriving in any pieces', () => {
    const reader = new NotificationReader();
    const text = INITIAL + ENDPOINTS + PREFS;
    const results = [];
    for (let i = 0; i < text.length; i += 7)
        results.push(...reader.feed(text.slice(i, i + 7)));
    assert.deepEqual(results, [true, false, true]);
    assert.deepEqual(reader.feed(''), []);
});

test('the reader takes a notification on one line too', () => {
    const reader = new NotificationReader();
    assert.deepEqual(reader.feed('{"State": 2}\n{"Engine": {}}\n'), [true, false]);
    assert.deepEqual(reader.feed('{"State"'), []);
    assert.deepEqual(reader.feed(': 2}\n'), [true]);
});

test('a notification too big to parse refreshes, and the next one is read normally', () => {
    const reader = new NotificationReader();
    const big = printed({Version: '1', Engine: {Blob: 'x'.repeat(300 * 1024)}});
    assert.deepEqual(reader.feed(big + ENDPOINTS), [true, false]);
});

/** A watcher whose process and timers the test drives by hand. */
function setup() {
    const timers = [];
    const runs = [];
    let nextId = 1;
    const env = {now: 1_000_000, refreshes: 0};
    const watcher = new Watcher({
        stream: (args, onText) => {
            let end;
            const run = {
                args,
                onText,
                killed: false,
                result: new Promise(resolve => {
                    end = resolve;
                }),
                kill() {
                    run.killed = true;
                },
            };
            run.end = () => end({exitCode: 1});
            runs.push(run);
            return run;
        },
        setTimer: (ms, callback) => {
            const timer = {id: nextId++, ms, at: env.now + ms};
            timer.callback = () => {
                timers.splice(timers.indexOf(timer), 1);
                callback();
            };
            timers.push(timer);
            return timer.id;
        },
        clearTimer: id => {
            const index = timers.findIndex(timer => timer.id === id);
            if (index >= 0)
                timers.splice(index, 1);
        },
        now: () => env.now,
        onRefresh: () => env.refreshes++,
    });
    const tick = () => new Promise(resolve => setImmediate(resolve));
    /** Moves the clock forward and fires the timers due by then, in order. */
    const advance = ms => {
        const until = env.now + ms;
        for (;;) {
            const due = timers.filter(timer => timer.at <= until).sort((a, b) => a.at - b.at)[0];
            if (!due)
                break;
            env.now = due.at;
            due.callback();
        }
        env.now = until;
    };
    const current = () => runs[runs.length - 1];
    const end = async () => {
        current().end();
        await tick();
    };
    return {watcher, env, timers, runs, advance, current, end, tick};
}

test('the first notification marks the watcher as watching and refreshes after the debounce', () => {
    const {watcher, env, runs, advance, current} = setup();
    watcher.start();
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].args, WATCH_ARGS);
    assert.equal(watcher.watching, false);
    current().onText(INITIAL);
    assert.equal(watcher.watching, true);
    // The state may have changed between the enable's refresh and the subscription.
    advance(DEBOUNCE_MS - 1);
    assert.equal(env.refreshes, 0);
    advance(1);
    assert.equal(env.refreshes, 1);
});

test('a first notification that changes nothing shown marks the watcher as watching only', () => {
    const {watcher, env, timers, current} = setup();
    watcher.start();
    current().onText(printed({Version: '1.0', Engine: {RBytes: 1}}));
    assert.equal(watcher.watching, true);
    assert.equal(timers.length, 0);
    assert.equal(env.refreshes, 0);
});

test('a burst of notifications gives one refresh after the debounce', () => {
    const {watcher, env, advance, current} = setup();
    watcher.start();
    current().onText(INITIAL);
    current().onText(PREFS);
    advance(DEBOUNCE_MS - 1);
    current().onText(PREFS + ONLINE);
    assert.equal(env.refreshes, 0);
    advance(1);
    assert.equal(env.refreshes, 1);
    advance(60_000);
    assert.equal(env.refreshes, 1);
});

test('a notification that changes nothing shown asks for nothing', () => {
    const {watcher, env, timers, advance, current} = setup();
    watcher.start();
    current().onText(INITIAL);
    advance(DEBOUNCE_MS);
    assert.equal(env.refreshes, 1);
    current().onText(ENDPOINTS + ENDPOINTS);
    assert.equal(timers.length, 0);
    assert.equal(env.refreshes, 1);
});

test('a flood refreshes at most once every 10 seconds, the old default polling', () => {
    const {watcher, env, advance, current} = setup();
    assert.equal(MIN_GAP_MS, 10_000);
    watcher.start();
    current().onText(INITIAL);
    for (let ms = 0; ms < 30_000; ms += 100) {
        current().onText(ONLINE);
        advance(100);
    }
    // The first after the debounce, then one per gap: at 0.5, 10.5 and 20.5 s.
    assert.equal(env.refreshes, 3);
    current().onText(ONLINE);
    advance(MIN_GAP_MS);
    assert.equal(env.refreshes, 4);
});

test('a change after a quiet gap refreshes after the debounce only', () => {
    const {watcher, env, advance, current} = setup();
    watcher.start();
    current().onText(INITIAL);
    advance(DEBOUNCE_MS);
    advance(MIN_GAP_MS);
    current().onText(PREFS);
    advance(DEBOUNCE_MS);
    assert.equal(env.refreshes, 2);
});

test('a watcher that never connected asks for nothing, and retries with a growing delay', async () => {
    const {watcher, env, runs, timers, advance, end} = setup();
    watcher.start();
    const delays = [];
    for (let i = 0; i < 9; i++) {
        await end();
        assert.equal(watcher.watching, false);
        assert.equal(timers.length, 1, 'one retry timer');
        delays.push(timers[0].ms);
        advance(timers[0].ms);
        assert.equal(runs.length, i + 2);
    }
    assert.deepEqual(delays, [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000]);
    assert.equal(env.refreshes, 0);
});

test('a watcher that ends while watching asks for a refresh and is started again', async () => {
    const {watcher, env, runs, timers, advance, current, end} = setup();
    watcher.start();
    current().onText(INITIAL);
    current().onText(PREFS);
    await end();
    assert.equal(watcher.watching, false);
    assert.equal(env.refreshes, 1, 'once, at once');
    assert.deepEqual(timers.map(timer => timer.ms), [RETRY_FIRST_MS], 'the debounced refresh is dropped');
    advance(RETRY_FIRST_MS);
    assert.equal(runs.length, 2);
    // Its output no longer counts.
    runs[0].onText(PREFS);
    assert.equal(timers.length, 0);
    current().onText(INITIAL);
    assert.equal(watcher.watching, true);
    assert.equal(env.refreshes, 1);
    advance(DEBOUNCE_MS);
    assert.equal(env.refreshes, 2, 'the new watcher refreshes on connecting');
});

test('the retry delay starts over after a watcher that ran long', async () => {
    const {watcher, timers, advance, current, end} = setup();
    watcher.start();
    await end();
    advance(timers[0].ms);
    await end();
    assert.equal(timers[0].ms, 2 * RETRY_FIRST_MS);
    advance(timers[0].ms);
    current().onText(INITIAL);
    advance(RAN_LONG_MS);
    await end();
    assert.equal(timers[0].ms, RETRY_FIRST_MS);
    assert.ok(RETRY_MAX_MS > RETRY_FIRST_MS);
});

test('destroy kills the watcher, clears its timers, and ignores what comes after', async () => {
    const {watcher, env, runs, timers, current, tick} = setup();
    watcher.start();
    current().onText(INITIAL + PREFS);
    assert.equal(timers.length, 1);
    watcher.destroy();
    assert.equal(runs[0].killed, true);
    assert.equal(timers.length, 0);
    assert.equal(watcher.watching, false);
    runs[0].onText(PREFS);
    runs[0].end();
    await tick();
    assert.equal(timers.length, 0);
    assert.equal(env.refreshes, 0);
    watcher.start();
    assert.equal(runs.length, 1, 'a destroyed watcher never starts again');
});

test('start does nothing while a watcher runs', () => {
    const {watcher, runs} = setup();
    watcher.start();
    watcher.start();
    assert.equal(runs.length, 1);
});
