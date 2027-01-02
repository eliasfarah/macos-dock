#!/usr/bin/env -S gjs -m
/* tests/dockGeometry.test.js
 *
 * Regression coverage for the dock-to-monitor margin invariant.
 */

import { dockGeometryStatus, dockTargetY, fitMagnification } from '../modules/dockGeometry.js';

let failures = 0;
let run = 0;

function test(name, fn) {
    run += 1;
    try {
        fn();
        print(`  ok   ${name}`);
    } catch (error) {
        failures += 1;
        print(`  FAIL ${name}\n         ${error.message}`);
    }
}

function assertEqual(actual, expected, message) {
    if (actual !== expected)
        throw new Error(`${message ?? 'mismatch'}: expected ${expected}, actual ${actual}`);
}

const PRIMARY = { x: 0, y: 0, width: 1600, height: 900 };

print('dock geometry');

test('target position leaves the configured gap below the dock', () => {
    assertEqual(dockTargetY(PRIMARY, 68, 6), 826);
    const status = dockGeometryStatus(PRIMARY, 68, 6, 826, 68);
    assertEqual(status.actualGap, 6);
    assertEqual(status.drifted, false);
});

test('a dock that slipped down and became flush is detected', () => {
    const status = dockGeometryStatus(PRIMARY, 68, 6, 832, 68);
    assertEqual(status.actualGap, 0);
    assertEqual(status.drifted, true);
});

test('monitor offsets are part of the target instead of assuming y zero', () => {
    const monitor = { x: 1920, y: 240, width: 2560, height: 1440 };
    assertEqual(dockTargetY(monitor, 80, 12), 1588);
    assertEqual(dockGeometryStatus(monitor, 80, 12, 1588, 80).drifted, false);
});

test('an unexpected painted height cannot consume the margin silently', () => {
    const status = dockGeometryStatus(PRIMARY, 68, 6, 826, 74);
    assertEqual(status.actualGap, 0);
    assertEqual(status.drifted, true);
});

test('magnification keeps the row centred and moves the divider with the gap', () => {
    const left = { restingCenterX: 25, width: 50 };
    const divider = { restingCenterX: 55, width: 0 };
    const right = { restingCenterX: 85, width: 50 };
    const { totalExtra } = fitMagnification([left, divider, right], 25, 2, 40, 500);
    assertEqual(left.scale, 2);
    assertEqual(divider.scale, 1);
    assertEqual(divider.translation, 50 - totalExtra / 2);
    assertEqual(Math.round(right.translation + 25 * (right.scale - 1)), Math.round(totalExtra / 2));
});

test('a crowded dock fits its growth into the remaining monitor width', () => {
    const entries = [25, 85].map(restingCenterX => ({ restingCenterX, width: 50 }));
    const { totalExtra } = fitMagnification(entries, 55, 2.5, 400, 20);
    assertEqual(totalExtra, 20);
    assertEqual(entries[0].scale, 1.2);
    assertEqual(entries[1].scale, 1.2);
    assertEqual(entries[0].translation, -5);
    assertEqual(entries[1].translation, 5);
});

test('a full dock and a scale of one both return resting positions', () => {
    for (const [amount, available] of [[2, -1], [1, 400]]) {
        const entry = { restingCenterX: 20, width: 40 };
        assertEqual(fitMagnification([entry], 20, amount, 100, available).totalExtra, 0);
        assertEqual(entry.scale, 1);
        assertEqual(entry.translation, 0);
    }
});

print(`\n${run - failures}/${run} tests passed`);
if (failures > 0)
    imports.system.exit(1);
