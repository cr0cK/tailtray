/**
 * Refreshes on Tailscale's own change notifications instead of polling at a short interval.
 *
 * `tailscale debug watch-ipn` subscribes to the local IPN bus and prints one notification per
 * change, each as indented JSON ending with a `}` line. A notification that can change what the
 * menu shows asks for a refresh, which re-runs the usual commands; the content itself is never
 * used. With `--initial` the first notification arrives as soon as the watcher is connected,
 * which is how a working watcher is told from one that fails. `--peer-patches` (the default of
 * the versions that have it) sends a peer going online or offline as a narrow patch rather than
 * a whole node; it also makes an older CLI, whose watcher prints whole network maps, fail at
 * once, so it is never watched and the refresh interval stays in force.
 */
export const WATCH_ARGS = ['debug', 'watch-ipn', '--initial', '--peer-patches'];

// A burst of notifications gives one refresh: the first waits this long for the others...
export const DEBOUNCE_MS = 500;
// ...and a flood never refreshes more than once in this time, so the watcher never runs the
// commands more often than polling at the default 10-second interval did.
export const MIN_GAP_MS = 10000;
// A watcher that fails is started again after 5 s, then twice as late each time up to 5 minutes;
// one that ran this long is started again after 5 s.
export const RETRY_FIRST_MS = 5000;
export const RETRY_MAX_MS = 300000;
export const RAN_LONG_MS = 60000;
// The fallback poll while the watcher works: the refresh interval times this, at least a minute.
export const WATCHED_FACTOR = 6;
export const WATCHED_MIN_SECONDS = 60;
// Past this size a notification is not parsed: it is a set of whole nodes, which always refreshes.
const MAX_PARSED_LENGTH = 256 * 1024;

// The fields of a notification that can change the menu: the backend state, the preferences
// (connect, exit node, settings), login, the self node (key expiry, serve and funnel), the peer
// set, and the health warnings. Engine statistics, file transfers and the like are ignored.
const REFRESH_FIELDS = [
    'ErrMessage', 'LoginFinished', 'State', 'Prefs', 'BrowseToURL', 'SelfChange',
    'PeersChanged', 'PeersRemoved', 'UserProfiles', 'Health',
];

/**
 * The seconds until the next scheduled refresh: the refresh interval, or while the watcher
 * reports changes, a slower fallback that still updates the relative times and anything the
 * notifications miss.
 */
export function pollSeconds(intervalSeconds, watching) {
    return watching ? Math.max(WATCHED_MIN_SECONDS, intervalSeconds * WATCHED_FACTOR) : intervalSeconds;
}

/**
 * Whether a notification, its JSON text, calls for a refresh. Text that is not JSON does: a
 * missed change costs more than one refresh. A peer patch counts only when it changes a peer's
 * `Online`; its endpoints, relay and last-seen time alone change nothing shown.
 */
export function wantsRefresh(text) {
    let notification;
    try {
        notification = JSON.parse(text);
    } catch {
        return true;
    }
    if (notification === null || typeof notification !== 'object')
        return true;
    if (REFRESH_FIELDS.some(field => notification[field] !== undefined && notification[field] !== null))
        return true;
    const patches = notification.PeerChangedPatch;
    return Array.isArray(patches) && patches.some(patch => patch?.Online !== undefined);
}

/**
 * Splits the watcher's output into notifications. feed() takes text as it arrives, in any
 * pieces, and returns one boolean per notification it completed: whether it calls for a refresh.
 */
export class NotificationReader {
    constructor() {
        this._partial = '';
        this._text = '';
        this._oversized = false;
    }

    feed(text) {
        const lines = (this._partial + text).split('\n');
        this._partial = lines.pop();
        return lines.map(line => this._line(line)).filter(done => done !== null);
    }

    // Returns null inside a notification, and whether it refreshes on its last line: `}` alone
    // for indented JSON, or a whole object on one line.
    _line(line) {
        if (!this._oversized) {
            this._text += `${line}\n`;
            if (this._text.length > MAX_PARSED_LENGTH) {
                this._oversized = true;
                this._text = '';
            }
        }
        if (line !== '}' && !(line.startsWith('{') && line.endsWith('}')))
            return null;
        const refresh = this._oversized || wantsRefresh(this._text);
        this._text = '';
        this._oversized = false;
        return refresh;
    }
}

/**
 * Keeps one watcher running for the life of an enable, and turns its notifications into
 * refresh requests. Like the engine it owns no GNOME API: deps are stream(args, onText) ->
 * {result: Promise, kill()}, setTimer(milliseconds, callback) -> handle, clearTimer(handle),
 * now() -> milliseconds of a monotonic clock, and onRefresh(), which asks the engine for a refresh.
 *
 * `watching` is true from the watcher's first notification until it ends. A watcher that ends
 * after it was watching asks for a refresh, which also brings the refresh interval back; one
 * that never got there (an older or missing CLI, a stopped daemon) asks for nothing. Either is
 * started again later, never in a loop.
 */
export class Watcher {
    constructor(deps) {
        this._deps = deps;
        this._destroyed = false;
        this._run = null;
        this._watching = false;
        this._startedMs = 0;
        this._retryMs = RETRY_FIRST_MS;
        this._retryTimer = null;
        this._refreshTimer = null;
        this._lastRefreshMs = null;
    }

    get watching() {
        return this._watching;
    }

    start() {
        if (this._destroyed || this._run)
            return;
        const run = {reader: new NotificationReader(), handle: null};
        this._run = run;
        this._startedMs = this._deps.now();
        run.handle = this._deps.stream(WATCH_ARGS, text => this._feed(run, text));
        run.handle.result.then(() => {
            if (!this._destroyed && this._run === run)
                this._ended();
        });
    }

    destroy() {
        this._destroyed = true;
        this._clear('_retryTimer');
        this._clear('_refreshTimer');
        this._run?.handle?.kill();
        this._run = null;
        this._watching = false;
    }

    _feed(run, text) {
        if (this._destroyed || this._run !== run)
            return;
        for (const refresh of run.reader.feed(text)) {
            // The first notification is the one --initial sends on connecting. It refreshes too:
            // the state may have changed between the last read and the subscription.
            this._watching = true;
            if (refresh)
                this._schedule();
        }
    }

    _ended() {
        const wasWatching = this._watching;
        this._run = null;
        this._watching = false;
        if (this._deps.now() - this._startedMs >= RAN_LONG_MS)
            this._retryMs = RETRY_FIRST_MS;
        this._retryTimer = this._deps.setTimer(this._retryMs, () => {
            this._retryTimer = null;
            this.start();
        });
        this._retryMs = Math.min(this._retryMs * 2, RETRY_MAX_MS);
        if (wasWatching) {
            this._clear('_refreshTimer');
            this._deps.onRefresh();
        }
    }

    _schedule() {
        if (this._refreshTimer !== null)
            return;
        const now = this._deps.now();
        const gap = this._lastRefreshMs === null ? 0 : this._lastRefreshMs + MIN_GAP_MS - now;
        this._refreshTimer = this._deps.setTimer(Math.max(DEBOUNCE_MS, gap), () => {
            this._refreshTimer = null;
            this._lastRefreshMs = this._deps.now();
            this._deps.onRefresh();
        });
    }

    _clear(name) {
        if (this[name] !== null) {
            this._deps.clearTimer(this[name]);
            this[name] = null;
        }
    }
}
