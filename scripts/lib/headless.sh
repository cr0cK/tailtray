#!/usr/bin/env bash
# Shared by scripts/screenshots.sh and scripts/verify.sh: runs the checkout in a headless GNOME
# Shell on a private D-Bus session, with scripts/fake-tailscale first on PATH, and drives it
# through org.gnome.Shell.Eval and org.gnome.Shell.Screenshot. Nothing here touches the real
# settings, the real tailnet, or the running desktop session.
#
# Usage, at the top of a script:
#   source "$(dirname "$0")/lib/headless.sh"
#   headless_reexec "$@"      # packs, then re-runs the script inside dbus-run-session
#   headless_boot             # starts the shell with the extension enabled
# and everything below this line in the script runs inside the session.

HL_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
HL_UUID=tailtray@cr0ck.github.io
HL_SCHEMA=org.gnome.shell.extensions.tailtray
HL_SHELL_PID=
# The size of the virtual monitor; a scenario sets it before shell_restart for a bigger screen.
HL_MONITOR=${HL_MONITOR:-1280x1200}
# The extension instance, as a JavaScript expression for shell_eval.
HL_EXT="Main.extensionManager.lookup('$HL_UUID').stateObj"
# Eval has Main, Gio, GLib, and global, but not St or Clutter.
HL_PRELUDE="const St = imports.gi.St; const Clutter = imports.gi.Clutter;"

headless_reexec() {
    [[ ${HL_INSIDE:-} == 1 ]] && return 0
    local command
    for command in gnome-shell dbus-run-session gdbus glib-compile-schemas unzip python3; do
        if ! command -v "$command" >/dev/null; then
            echo "Missing $command."
            exit 1
        fi
    done
    make -C "$HL_ROOT" pack >/dev/null || { make -C "$HL_ROOT" pack; exit 1; }

    # Exported before the bus starts: services it activates, such as the preferences window,
    # inherit its environment, so they too stay away from the real settings and tailnet.
    WORK=$(mktemp -d)
    export WORK HL_INSIDE=1 XDG_DATA_HOME=$WORK/data XDG_CONFIG_HOME=$WORK/config
    export XDG_CACHE_HOME=$WORK/cache
    export GSETTINGS_BACKEND=keyfile GTK_A11Y=none
    export GSETTINGS_SCHEMA_DIR=$XDG_DATA_HOME/gnome-shell/extensions/$HL_UUID/schemas
    # The display name stays short: the Wayland socket path must fit in 108 bytes.
    export WAYLAND_DISPLAY=tailtray-hl-$$
    # The fake tailscale comes first on PATH, so no run reaches the real tailnet.
    export TAILTRAY_FAKE_DIR=$WORK/fake
    mkdir -p "$WORK/bin" "$TAILTRAY_FAKE_DIR"
    ln -s "$HL_ROOT/scripts/fake-tailscale" "$WORK/bin/tailscale"
    export PATH=$WORK/bin:$PATH
    exec dbus-run-session -- "$0" "$@"
}

headless_cleanup() {
    if [[ -n $HL_SHELL_PID ]]; then
        kill "$HL_SHELL_PID" 2>/dev/null && wait "$HL_SHELL_PID" 2>/dev/null
    fi
    rm -rf "$WORK"
}

# Puts the fixtures in the fake's directory: the state is Running, nothing sleeps or fails, and
# the call log is empty. A scenario then changes what it needs with fake_state, fake_set and the
# KEY.sleep and KEY.fail files described in scripts/fake-tailscale.
fake_reset() {
    rm -f "$TAILTRAY_FAKE_DIR"/*
    cp "$HL_ROOT/tests/fixtures/status-running.json" "$TAILTRAY_FAKE_DIR/status.json"
    cp "$HL_ROOT/tests/fixtures/get.json" "$TAILTRAY_FAKE_DIR/get.json"
    cp "$HL_ROOT/tests/fixtures/switch-list.json" "$TAILTRAY_FAKE_DIR/switch.json"
    : >"$TAILTRAY_FAKE_DIR/calls.log"
}

# fake_state running|stopped|connecting|needs-login|needs-approval
fake_state() {
    cp "$HL_ROOT/tests/fixtures/status-$1.json" "$TAILTRAY_FAKE_DIR/status.json"
}

# fake_set KEY.sleep 3: writes a control file of the fake.
fake_set() {
    printf '%s\n' "$2" >"$TAILTRAY_FAKE_DIR/$1"
}

fake_unset() {
    rm -f "$TAILTRAY_FAKE_DIR/$1"
}

# fake_notify JSON: the fake's `debug watch-ipn` prints this notification, indented with tabs as
# the real CLI prints it.
fake_notify() {
    python3 -c 'import json, sys; print(json.dumps(json.loads(sys.argv[1]), indent="\t"))' "$1" \
        >>"$TAILTRAY_FAKE_DIR/watch.events"
}

# The commands the fake received, one line per call: "<key> <args>".
fake_calls() {
    python3 -c '
import json, sys
for line in open(sys.argv[1]):
    call = json.loads(line)
    print(call["key"], " ".join(call["args"]))
' "$TAILTRAY_FAKE_DIR/calls.log"
}

# The number of calls with a given key, such as status or switch-list.
fake_count() {
    fake_calls | awk -v key="$1" '$1 == key' | wc -l
}

# fake_serve: puts what `serve status --json` prints in the fake's directory, from the fixture
# without an argument or from the JSON text given.
fake_serve() {
    if (($# == 0)); then
        cp "$HL_ROOT/tests/fixtures/serve.json" "$TAILTRAY_FAKE_DIR/serve.json"
    else
        printf '%s\n' "$1" >"$TAILTRAY_FAKE_DIR/serve.json"
    fi
}

# fake_shares N [TARGET]: N background Web shares of this device, on https ports 8001 and up, each
# with the target http://127.0.0.1:<port>, or TARGET when given.
fake_shares() {
    python3 - "$TAILTRAY_FAKE_DIR" "$1" "${2:-}" <<'PY'
import json, sys
directory, count, target = sys.argv[1], int(sys.argv[2]), sys.argv[3]
status = json.load(open(directory + '/status.json'))
host = status['Self']['DNSName'].rstrip('.')
config = {'TCP': {}, 'Web': {}}
for i in range(count):
    port = 8001 + i
    config['TCP'][str(port)] = {'HTTPS': True}
    config['Web']['%s:%d' % (host, port)] = {'Handlers': {'/': {'Proxy': target or 'http://127.0.0.1:%d' % port}}}
open(directory + '/serve.json', 'w').write(json.dumps(config))
PY
}

# Replaces the peers of the fake by the six devices and the Mullvad node, plus $1 bulk devices
# (every third offline), with last seen times that are relative to now.
fake_devices() {
    python3 - "$TAILTRAY_FAKE_DIR/status.json" "${1:-0}" <<'PY'
import datetime, json, sys
path, extra = sys.argv[1], int(sys.argv[2])
d = json.load(open(path))
now = datetime.datetime.now(datetime.timezone.utc)
def seen(days):
    return (now - datetime.timedelta(days=days)).strftime('%Y-%m-%dT%H:%M:%SZ')
def peer(n, name, os, online, days=0, **more):
    return {'ID': 'nDEV%s' % n, 'HostName': name, 'DNSName': '%s.tail1234.ts.net.' % name, 'OS': os,
            'TailscaleIPs': ['100.64.1.%s' % n, 'fd7a:115c:a1e0::%s' % n], 'Online': online,
            'ExitNode': False, 'ExitNodeOption': False, 'LastSeen': seen(days), **more}
peers = [peer(1, 'home-router', 'linux', True), peer(2, 'laptop', 'macOS', True),
         peer(3, 'paris-vps', 'linux', True), peer(4, 'phone', 'iOS', True),
         peer(5, 'nas', 'linux', False, 3), peer(6, 'tokyo-vps', 'linux', False, 65),
         peer(7, 'mullvad-fr', 'linux', True, ExitNodeOption=True,
              Location={'Country': 'France', 'CountryCode': 'FR', 'City': 'Paris'})]
for i in range(extra):
    peers.append(peer(100 + i, 'bulk-%03d' % i, 'linux', i % 3 != 0, 1))
d['Peer'] = {'nodekey:' + p['ID']: p for p in peers}
open(path, 'w').write(json.dumps(d))
PY
}
# What the fake prints for a ping of 100.64.1.$1: a pong from $2 via $3 in $4.
fake_pong() {
    fake_set "ping.100.64.1.$1.out" "pong from $2 (100.64.1.$1) via $3 in $4"
}
headless_boot() {
    trap headless_cleanup EXIT
    local extensions=$XDG_DATA_HOME/gnome-shell/extensions
    mkdir -p "$extensions/$HL_UUID" "$extensions/unsafe@tailtray"
    unzip -q "$HL_ROOT/dist/$HL_UUID.shell-extension.zip" -d "$extensions/$HL_UUID"
    glib-compile-schemas "$GSETTINGS_SCHEMA_DIR"
    fake_reset

    # Eval and Screenshot refuse callers outside unsafe mode; this throwaway extension enables it.
    cat >"$extensions/unsafe@tailtray/metadata.json" <<'JSON'
{"uuid": "unsafe@tailtray", "name": "Unsafe mode", "description": "Headless runs only",
 "shell-version": ["49", "50", "51"]}
JSON
    cat >"$extensions/unsafe@tailtray/extension.js" <<'JS'
export default class {
    enable() { global.context.unsafe_mode = true; }
    disable() {}
}
JS

    gsettings set org.gnome.shell enabled-extensions "['$HL_UUID', 'unsafe@tailtray']"
    gsettings set org.gnome.shell disable-user-extensions false
    gsettings set org.gnome.shell welcome-dialog-last-shown-version "'999'"
    gsettings set org.gnome.desktop.interface color-scheme "'prefer-dark'"

    shell_start
}

shell_start() {
    gnome-shell --headless --wayland --no-x11 --wayland-display="$WAYLAND_DISPLAY" \
        --virtual-monitor "$HL_MONITOR" >>"$WORK/shell.log" 2>&1 &
    HL_SHELL_PID=$!
    wait_for "Main.extensionManager.lookup('$HL_UUID')?.state === 1"
    wait_for "Main.layoutManager._startingUp === false"
    pointer_create
    # The unsafe-mode helper makes the Shell announce it; keep that banner out of screenshots.
    shell_eval "Main.messageTray.getSources().forEach(source => source.destroy()); 'ok'" >/dev/null
    wait_for "!Main.messageTray._banner"
}

# Creates the virtual pointer, and moves it twice: the first motion of a new device lands at an
# edge of the screen. Doing it before any menu opens matters, since a device that appears while
# a menu is open closes it.
pointer_create() {
    shell_eval "globalThis.__pointer = global.stage.context.get_backend().get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE); 'ok'" >/dev/null
    local _
    for _ in 1 2; do
        shell_eval "globalThis.__pointer.notify_absolute_motion(GLib.get_monotonic_time(), 640, 400); 'ok'" >/dev/null
        sleep 0.3
    done
}

# Stops the shell and starts it again on the same settings, as a GNOME Shell restart does.
shell_restart() {
    kill "$HL_SHELL_PID" 2>/dev/null
    wait "$HL_SHELL_PID" 2>/dev/null || true
    HL_SHELL_PID=
    shell_start
}

# Runs JavaScript in the shell and prints its result. Strings come back without their quotes.
shell_eval() {
    local reply
    reply=$(gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.gnome.Shell.Eval "$HL_PRELUDE $1" 2>/dev/null) || return 1
    [[ $reply == "(true, "* ]] || return 1
    if [[ $reply == "(true, '"* ]]; then
        reply=${reply#(true, \'}
        reply=${reply%\')}
        reply=${reply//\\\'/\'}
    else
        # A result with an apostrophe comes back double-quoted, its double quotes escaped.
        reply=${reply#(true, \"}
        reply=${reply%\")}
        reply=${reply//\\\"/\"}
    fi
    reply=${reply#\"}
    printf '%s\n' "${reply%\"}"
}

# Polls a JavaScript condition until it reads true, for up to $2 seconds (20 by default).
wait_for() {
    for _ in $(seq $((${2:-20} * 5))); do
        [[ $(shell_eval "$1" || true) == true ]] && return 0
        sleep 0.2
    done
    echo "Timed out waiting for: $1"
    tail -20 "$WORK/shell.log"
    # A wait that timed out fails the run, even when the caller does not look at its status.
    HL_FAILURES=$((HL_FAILURES + 1))
    return 1
}

# Disables then enables the extension, so it starts a new instance on the current settings.
ext_reload() {
    shell_eval "Main.extensionManager.disableExtension('$HL_UUID')" >/dev/null
    shell_eval "Main.extensionManager.enableExtension('$HL_UUID')" >/dev/null
    wait_for "Main.extensionManager.lookup('$HL_UUID')?.state === 1"
}

menu_open() {
    shell_eval "$HL_EXT._indicator.menu.open()" >/dev/null
    wait_for "$HL_EXT._indicator.menu.isOpen && !$HL_EXT._indicator.menu.actor.get_transition('opacity')"
    sleep 0.3
}

menu_close() {
    shell_eval "$HL_EXT._indicator.menu.close()" >/dev/null
    wait_for "!$HL_EXT._indicator.menu.isOpen"
}

# Waits until the extension's model satisfies a JavaScript condition on `m`.
wait_model() {
    wait_for "(m => $1)($HL_EXT._engine.model)" "${2:-20}"
}

# Captures the whole screen into $1.
screenshot() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \
        --method org.gnome.Shell.Screenshot.Screenshot false false "$1" >/dev/null
}

# Captures the panel strip and the open menu into $1: from the menu's left edge, less a margin,
# to the screen's right edge, and down to the menu's bottom edge, plus a margin.
menu_shot() {
    local area left bottom width
    area=$(shell_eval "const a = $HL_EXT._indicator.menu.actor;
        const [x, y] = a.get_transformed_position(); const [, h] = a.get_transformed_size();
        [Math.max(0, Math.floor(x) - 24), Math.min(global.stage.height, Math.ceil(y + h) + 24),
         global.stage.width].join(' ')")
    read -r left bottom width <<<"$area"
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \
        --method org.gnome.Shell.Screenshot.ScreenshotArea "$left" 0 $((width - left)) "$bottom" false \
        "$1" >/dev/null
}

# Captures the panel icon into $1: a strip at the top right of the screen.
panel_shot() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \
        --method org.gnome.Shell.Screenshot.ScreenshotArea 960 0 320 36 false "$1" >/dev/null
}

# Fails when the shell logged a JavaScript error or warning.
assert_log_clean() {
    if grep -E 'JS (ERROR|WARNING)' "$WORK/shell.log"; then
        echo "The shell logged JavaScript errors."
        return 1
    fi
}

# Moves a real pointer to a point and clicks. The motion is its own step: a click sent with it
# lands on the old position.
pointer_click_at() {
    shell_eval "globalThis.__pointer.notify_absolute_motion(GLib.get_monotonic_time(), $1, $2); 'moved'" \
        >/dev/null
    sleep 0.4
    shell_eval "(() => {
        const t = GLib.get_monotonic_time();
        globalThis.__pointer.notify_button(t, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
        globalThis.__pointer.notify_button(t + 2000, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
        return 'clicked';
    })()" >/dev/null
    sleep 0.3
}

# Clicks the centre of an actor, given as a JavaScript expression.
pointer_click() {
    local centre
    centre=$(shell_eval "(() => {
        const [x, y] = ($1).get_transformed_position();
        const [w, h] = ($1).get_transformed_size();
        return [x + w / 2, y + h / 2].join(' ');
    })()")
    pointer_click_at $centre
}

# Scrolls the wheel by $3 notches (down by default, up with "up") at a point.
pointer_scroll_at() {
    local direction=DOWN
    [[ ${4:-} == up ]] && direction=UP
    shell_eval "globalThis.__pointer.notify_absolute_motion(GLib.get_monotonic_time(), $1, $2); 'moved'" \
        >/dev/null
    sleep 0.4
    local _
    for _ in $(seq "$3"); do
        shell_eval "globalThis.__pointer.notify_discrete_scroll(GLib.get_monotonic_time(),
            Clutter.ScrollDirection.$direction, Clutter.ScrollSource.WHEEL);
            'scrolled'" >/dev/null
        sleep 0.1
    done
    sleep 0.4
}

# Scrolls the wheel over the centre of an actor, given as a JavaScript expression.
pointer_scroll() {
    local centre
    centre=$(shell_eval "(() => {
        const [x, y] = ($1).get_transformed_position();
        const [w, h] = ($1).get_transformed_size();
        return [x + w / 2, y + h / 2].join(' ');
    })()")
    pointer_scroll_at $centre "${2:-3}" "${3:-down}"
}

# Moves the pointer away from the menu, so no row shows a hover highlight in a screenshot.
pointer_park() {
    shell_eval "globalThis.__pointer.notify_absolute_motion(GLib.get_monotonic_time(), 40, 400); 'ok'" \
        >/dev/null
    sleep 0.3
}

# The text of every visible label of the menu, in order, separated by |.
menu_texts() {
    shell_eval "(() => {
        const out = [];
        const walk = actor => {
            if (!actor.visible)
                return;
            if (actor instanceof St.Label)
                out.push(actor.text);
            actor.get_children().forEach(walk);
        };
        walk($HL_EXT._indicator.menu.box);
        return out.join('|');
    })()"
}

# The clipboard text, read back through St.Clipboard.
clipboard_text() {
    shell_eval "St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD,
        (_clipboard, text) => { globalThis.__clip = text; }); 'requested'" >/dev/null
    sleep 0.4
    shell_eval "globalThis.__clip"
}

# The result of a scenario, as one line, and how many failed.
HL_FAILURES=0
check() {
    local description=$1
    shift
    if "$@"; then
        echo "PASS  $description"
    else
        echo "FAIL  $description"
        HL_FAILURES=$((HL_FAILURES + 1))
    fi
}
