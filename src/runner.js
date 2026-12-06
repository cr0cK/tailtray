import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const OVERRIDE_VARIABLE = 'TAILTRAY_TIMEOUT_SECONDS';
const COMMAND = 'tailscale';
const READ_CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

/**
 * Runs `tailscale` commands without a shell, each with its own time limit, and kills every one
 * still running on destroy(). The command is found on PATH once, when the runner is created, which
 * is when the extension is enabled. run() never rejects: its result is {missing, timedOut,
 * exitCode, stdout, stderr}, where missing means `tailscale` was not on PATH and timedOut that
 * the time limit killed the process. start() is run() with a handle, {result, kill()}, to kill
 * the one command before its time limit. stream() runs one that keeps going and reads its
 * output as it comes.
 *
 * The environment variable TAILTRAY_TIMEOUT_SECONDS replaces every time limit; the headless
 * tests lower it to see a sleeping command killed.
 */
export class CommandRunner {
    constructor() {
        this._processes = new Map();
        this._cancellable = new Gio.Cancellable();
        this._executable = GLib.find_program_in_path(COMMAND);
        const override = Number(GLib.getenv(OVERRIDE_VARIABLE));
        this._override = Number.isFinite(override) && override > 0 ? override : null;
    }

    run(args, timeoutSeconds) {
        return this.start(args, timeoutSeconds).result;
    }

    start(args, timeoutSeconds) {
        const result = {missing: false, timedOut: false, exitCode: -1, stdout: '', stderr: ''};
        const process = this._spawn(args, result, Gio.SubprocessFlags.STDERR_PIPE);
        if (process === null)
            return {result: Promise.resolve(result), kill() {}};

        const entry = {timeoutId: 0};
        this._processes.set(process, entry);
        const limitMs = Math.round((this._override ?? timeoutSeconds) * 1000);
        entry.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, limitMs, () => {
            entry.timeoutId = 0;
            result.timedOut = true;
            process.force_exit();
            return GLib.SOURCE_REMOVE;
        });

        const promise = new Promise(resolve => {
            process.communicate_utf8_async(null, this._cancellable, (subprocess, asyncResult) => {
                this._processes.delete(subprocess);
                if (entry.timeoutId) {
                    GLib.Source.remove(entry.timeoutId);
                    entry.timeoutId = 0;
                }
                try {
                    const [, stdout, stderr] = subprocess.communicate_utf8_finish(asyncResult);
                    result.stdout = stdout ?? '';
                    result.stderr = stderr ?? '';
                    result.exitCode = subprocess.get_if_exited() ? subprocess.get_exit_status() : -1;
                } catch (error) {
                    result.stderr = error.message;
                }
                resolve(result);
            });
        });
        return {result: promise, kill: () => this._kill(process)};
    }

    /**
     * Runs a command that keeps going, with no time limit, and passes its output to onText as it
     * arrives, read asynchronously in chunks and cut after the last newline: onText gets whole
     * lines only. Returns {result, kill()} like start(); result resolves once the command has
     * ended, killed or not, and destroy() kills it too.
     */
    stream(args, onText) {
        const result = {missing: false, timedOut: false, exitCode: -1, stdout: '', stderr: ''};
        const process = this._spawn(args, result, Gio.SubprocessFlags.STDERR_SILENCE);
        if (process === null)
            return {result: Promise.resolve(result), kill() {}};

        this._processes.set(process, {timeoutId: 0});
        const stdout = process.get_stdout_pipe();
        const decoder = new TextDecoder();
        // The bytes after the last newline. GJS's TextDecoder has no `stream` option, but a newline
        // byte never sits inside a UTF-8 character, so decoding up to one never splits a character.
        let pending = new Uint8Array(0);
        const promise = new Promise(resolve => {
            // Waiting is not cancellable: a cancelled runner has killed the process already.
            const finish = () => process.wait_async(null, (subprocess, asyncResult) => {
                this._processes.delete(subprocess);
                try {
                    subprocess.wait_finish(asyncResult);
                    result.exitCode = subprocess.get_if_exited() ? subprocess.get_exit_status() : -1;
                } catch (error) {
                    result.stderr = error.message;
                }
                resolve(result);
            });
            const read = () => stdout.read_bytes_async(
                READ_CHUNK_BYTES, GLib.PRIORITY_DEFAULT, this._cancellable, (stream, asyncResult) => {
                    let bytes;
                    try {
                        bytes = stream.read_bytes_finish(asyncResult);
                    } catch (error) {
                        result.stderr = error.message;
                        process.force_exit();
                        finish();
                        return;
                    }
                    if (bytes.get_size() === 0) {
                        finish();
                        return;
                    }
                    const chunk = bytes.toArray();
                    const joined = new Uint8Array(pending.length + chunk.length);
                    joined.set(pending);
                    joined.set(chunk, pending.length);
                    const end = joined.lastIndexOf(NEWLINE) + 1;
                    pending = joined.slice(end);
                    if (end > 0)
                        onText(decoder.decode(joined.subarray(0, end)));
                    read();
                });
            read();
        });
        return {result: promise, kill: () => this._kill(process)};
    }

    // Starts the command with stdout piped and the given stderr flag, or returns null with
    // `result` saying why it did not start.
    _spawn(args, result, stderrFlag) {
        if (this._cancellable.is_cancelled())
            return null;
        if (this._executable === null) {
            result.missing = true;
            return null;
        }
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | stderrFlag,
        });
        try {
            return launcher.spawnv([this._executable, ...args]);
        } catch (error) {
            // The file went away since the extension was enabled.
            result.missing = error.matches(GLib.SpawnError, GLib.SpawnError.NOENT);
            result.stderr = error.message;
            return null;
        }
    }

    // Kills one running command; its result is still delivered.
    _kill(process) {
        const entry = this._processes.get(process);
        if (!entry)
            return;
        if (entry.timeoutId)
            GLib.Source.remove(entry.timeoutId);
        entry.timeoutId = 0;
        process.force_exit();
    }

    /** Kills every running command; their results are still delivered, and callers ignore them. */
    destroy() {
        this._cancellable.cancel();
        for (const [process, entry] of this._processes) {
            if (entry.timeoutId)
                GLib.Source.remove(entry.timeoutId);
            entry.timeoutId = 0;
            process.force_exit();
        }
        this._processes.clear();
    }
}
