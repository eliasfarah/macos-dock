#!/usr/bin/env -S gjs -m
// All signals and bus ownership are confined to a private test bus.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import { LauncherEntryWatcher } from '../modules/launcherEntry.js';

// GJS may already have cached the desktop bus before importing this module.
// Start a fresh interpreter so the watcher only sees our test publishers.
if (ARGV[0] !== '--isolated') {
    const test = Gio.File.new_for_uri(import.meta.url).get_path();
    const child = Gio.Subprocess.new(['env', 'GIO_USE_VFS=local', 'dbus-run-session', '--', 'gjs', '-m', test, '--isolated'],
        Gio.SubprocessFlags.NONE);
    System.exit(child.wait_check(null) ? 0 : 1);
}

const id = 'example.desktop';
let updates = 0;
let bounces = 0;
const watcher = new LauncherEntryWatcher((_id, _entry, attention) => {
    updates++;
    if (attention)
        bounces++;
});

function publisher() {
    return Gio.DBusConnection.new_for_address_sync(GLib.getenv('DBUS_SESSION_BUS_ADDRESS'),
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
        Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null);
}

function send(conn, fields) {
    const props = {};
    for (const [key, [type, value]] of Object.entries(fields))
        props[key] = new GLib.Variant(type, value);
    conn.emit_signal(null, '/test', 'com.canonical.Unity.LauncherEntry', 'Update',
        new GLib.Variant('(sa{sv})', ['application://' + id, props]));
}

let passed = 0;
async function check(name, condition) {
    const deadline = GLib.get_monotonic_time() + 2000000;
    while (!condition()) {
        if (GLib.get_monotonic_time() > deadline)
            throw new Error(name);
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
    }
    passed++;
    print('  ok   ' + name);
}

const current = () => watcher.entries.get(id);
try {
    watcher.enable();
    const first = publisher();
    send(first, { progress: ['d', 0.4], count: ['x', 7] });
    send(first, { 'progress-visible': ['b', true], 'count-visible': ['b', true] });
    await check('separate values and flags yield one visible update',
        () => current()?.progress === 0.4 && current().count === 7 && updates === 1);
    send(first, { urgent: ['b', true] });
    send(first, { urgent: ['b', true] });
    send(first, { progress: ['d', NaN], count: ['s', 'bad'] });
    send(first, { progress: ['d', 1.4] });
    await check('ignores duplicates and invalid fields, clamps progress and bounces once',
        () => current()?.progress === 1 && current().count === 7 && updates === 3 && bounces === 1);
    send(first, { 'progress-visible': ['b', false], count: ['i', 0], urgent: ['b', false] });
    await check('zero count and hidden progress clear the icon', () => !current());
    send(first, { count: ['i', 102], urgent: ['b', true] });
    await check('a second alert can bounce and the count retains visibility',
        () => current()?.count === 102 && current().progress === -1 && bounces === 2);
    const second = publisher();
    send(second, { 'progress-visible': ['b', true] });
    await check('another sender starts with clean properties',
        () => current()?.count === -1 && current().progress === 0 && !current().urgent);
    second.close_sync(null);
    await check('restoring the older sender does not replay its alert',
        () => current()?.count === 102 && bounces === 2);
    first.close_sync(null);
    await check('disconnect clears stale icon state', () => !current());
} finally {
    watcher.disable();
}
print(`\n${passed} tests passed`);
