/* dockGeometry.js
 *
 * Pure geometry used by DockManager's screen-edge invariant. Keeping the
 * arithmetic free of Clutter imports lets the exact failure mode be covered
 * without a compositor: the dock is wrong whenever its painted bottom edge
 * leaves a different gap from the configured monitor-edge margin.
 */

const GEOMETRY_EPSILON = 0.5;

export function dockTargetY(monitor, height, margin) {
    return monitor.y + monitor.height - height - margin;
}

export function dockGeometryStatus(monitor, expectedHeight, margin,
    actualY, actualHeight) {
    const expectedY = dockTargetY(monitor, expectedHeight, margin);
    const expectedBottom = monitor.y + monitor.height - margin;
    const actualBottom = actualY + actualHeight;

    return {
        expectedY,
        expectedHeight,
        actualY,
        actualHeight,
        expectedGap: margin,
        actualGap: monitor.y + monitor.height - actualBottom,
        drifted: Math.abs(actualY - expectedY) > GEOMETRY_EPSILON ||
            Math.abs(actualHeight - expectedHeight) > GEOMETRY_EPSILON ||
            Math.abs(actualBottom - expectedBottom) > GEOMETRY_EPSILON,
    };
}

// Entries are ordered by resting centre. Dividers have zero growth width:
// they follow their neighbours without enlarging. Fit the entire Gaussian
// into the available space before computing offsets to keep all gaps intact.
export function fitMagnification(entries, pointerX, amount, range, available) {
    let requested = 0;
    for (const entry of entries) {
        const distance = pointerX - entry.restingCenterX;
        entry.growth = entry.width > 0
            ? (amount - 1) * Math.exp(-(distance * distance) / (2 * range * range))
            : 0;
        requested += entry.width * entry.growth;
    }
    const totalExtra = Math.min(requested, Math.max(0, available));
    const factor = requested > 0 ? totalExtra / requested : 0;
    let offset = -totalExtra / 2;
    for (const entry of entries) {
        const growth = entry.growth * factor;
        const extra = entry.width * growth;
        entry.scale = 1 + growth;
        entry.translation = offset + extra / 2;
        offset += extra;
    }
    return { entries, totalExtra };
}
