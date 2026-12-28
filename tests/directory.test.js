#!/usr/bin/env -S gjs -m
// Exercise real GIO enumerations in a temporary folder. No Shell required.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { listDirectory, sameEntry } from '../modules/utils.js';

const path = GLib.dir_make_tmp('macos-dock-test-XXXXXX');
const files = [];
function add(name) {
    const file = GLib.build_filenamev([path, name]);
    GLib.file_set_contents(file, 'test');
    files.push(file);
    return file;
}

function list(options) {
    return new Promise(resolve =>
        listDirectory(path, (entries, partials) => resolve({ entries, partials }), options));
}

let passed = 0;
function check(condition, name) {
    if (!condition)
        throw new Error(name);
    print(`  ok   ${name}`);
    passed++;
}

const preview = { limit: 3, preview: true };
try {
    check((await list(preview)).entries.length === 0, 'empty folder');

    const first = add('a.zip.part');
    const second = add('b.mp4.CRDOWNLOAD');
    const pending = await list(preview);
    check(!pending.entries.length && pending.partials.size === 2,
        'partial files alone do not replace the folder icon');
    const fan = await list({ limit: 15 });
    check(fan.entries.every(e => e.partial) && fan.entries.map(e => e.name).sort().join() === 'a.zip,b.mp4',
        'the fan retains downloads and displays their final names');

    // More than two enumeration batches, with timestamp ties.
    for (let i = 120; i > 0; i--)
        add(`item-${i}.txt`);
    const full = await list();
    const pile = await list(preview);
    const limited = await list({ limit: 15 });
    check(full.entries.length === 122 && full.entries.slice(-2).every(e => e.partial),
        'the full list keeps every file and puts downloads last');
    check(pile.entries.length === 3 && pile.entries.every((e, i) => sameEntry(e, full.entries[i])),
        'preview matches the full ordering and icon metadata');
    check(limited.entries.length === 15 && limited.entries.every((e, i) => sameEntry(e, full.entries[i])),
        'fan matches the first fifteen entries of the full list');
    check(pile.partials.size === 2 && pile.partials.has(first) && pile.partials.has(second),
        'downloads outside the visible window are still tracked');

    const entry = pile.entries[0];
    check(!sameEntry(entry, { ...entry, thumbnailValid: !entry.thumbnailValid }) &&
        !sameEntry(entry, { ...entry, modified: entry.modified + 1 }),
        'new thumbnails and file changes invalidate cached items');

    const cancellable = new Gio.Cancellable();
    let delivered = false;
    listDirectory(path, () => { delivered = true; }, { ...preview, cancellable });
    cancellable.cancel();
    await list();
    check(!delivered, 'a cancelled enumeration does not deliver stale results');
} finally {
    for (const file of files)
        GLib.unlink(file);
    GLib.rmdir(path);
}
print(`\n${passed} tests passed`);
