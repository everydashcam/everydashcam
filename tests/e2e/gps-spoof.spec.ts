// End-to-end user flow for GPS spoofing repair: prompt after ingest settles,
// toggle in the trip list, merging a split drive across a spoofed middle clip,
// grouping an unplaced fake-dated clip under "Incorrect GPS data", dotted map
// gap overlay + spoofed map note, and restoring original clocks when turned off.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
    DESKTOP,
    expect,
    gotoApp,
    openExport,
    pausePlayback,
    presetLocalStorage,
    REPO_ROOT,
    test,
} from "./_fixtures.js";
import { roadPoint, withMvhdCreationTime } from "./_trip-library.js";

const VIDEO = path.join(REPO_ROOT, "tests/testdata/dashcam-viewer-corpus/MOV_0581.mp4");
const createdDirs: string[] = [];

test.afterAll(() => {
    for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function nmeaLine(body: string): string {
    let sum = 0;
    for (const ch of body) sum ^= ch.charCodeAt(0);
    return `$${body}*${sum.toString(16).toUpperCase().padStart(2, "0")}`;
}

function nmeaCoordinate(value: number, degreeDigits: number): string {
    const degrees = Math.floor(Math.abs(value));
    const minutes = (Math.abs(value) - degrees) * 60;
    return `${String(degrees).padStart(degreeDigits, "0")}${minutes.toFixed(4).padStart(7, "0")}`;
}

function nmeaSegment(startMs: number, startEastM: number, seconds: number, fakeLat?: number, fakeLon?: number): string {
    const lines: string[] = [];
    for (let s = 0; s < seconds; s++) {
        const [lon, lat] =
            fakeLat !== undefined && fakeLon !== undefined ? [fakeLon, fakeLat] : roadPoint(startEastM + s * 12, 0);
        const t = new Date(startMs + s * 1000);
        const pad = (value: number) => String(value).padStart(2, "0");
        const hms = `${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}${pad(t.getUTCSeconds())}.000`;
        const dmy = `${pad(t.getUTCDate())}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCFullYear() % 100)}`;
        lines.push(
            nmeaLine(`GPRMC,${hms},A,${nmeaCoordinate(lat, 2)},N,${nmeaCoordinate(lon, 3)},E,23.33,90.00,${dmy},,,A`),
        );
    }
    return `${lines.join("\r\n")}\r\n`;
}

function writeSpoofedLibrary(spoofYear: number): string {
    const dir = mkdtempSync(path.join(tmpdir(), "everydashcam-gps-spoof-"));
    createdDirs.push(dir);
    const realBase = Date.UTC(2026, 9, 20, 10, 0, 0);
    const spoofMid = Date.UTC(spoofYear, 2, 8, 14, 0, 0);
    const spoofUnplaced = Date.UTC(spoofYear, 2, 8, 16, 0, 0);

    // 10:00:00 and 10:00:40 are 38 s apart (> default 30 s trip split), bridged by
    // the 10:00:20 clip (18 s gap on each side) whose filename kept the real time
    // while its GPS & mvhd lied.
    const realA = "2026_1020_100000_000001F";
    writeFileSync(path.join(dir, `${realA}.MP4`), withMvhdCreationTime(VIDEO, new Date(realBase).toISOString()));
    writeFileSync(path.join(dir, `${realA}.nmea`), nmeaSegment(realBase, 0, 2));

    const spoofMiddle = "2026_1020_100020_000002F";
    writeFileSync(path.join(dir, `${spoofMiddle}.MP4`), withMvhdCreationTime(VIDEO, new Date(spoofMid).toISOString()));
    writeFileSync(path.join(dir, `${spoofMiddle}.nmea`), nmeaSegment(spoofMid, 0, 2, 40.5, 30.5));

    const realB = "2026_1020_100040_000003F";
    writeFileSync(
        path.join(dir, `${realB}.MP4`),
        withMvhdCreationTime(VIDEO, new Date(realBase + 40_000).toISOString()),
    );
    writeFileSync(path.join(dir, `${realB}.nmea`), nmeaSegment(realBase + 40_000, 2000, 2));

    const unplaced = `${spoofYear}_0308_160000_000900F`;
    writeFileSync(
        path.join(dir, `${unplaced}.MP4`),
        withMvhdCreationTime(VIDEO, new Date(spoofUnplaced).toISOString()),
    );
    writeFileSync(path.join(dir, `${unplaced}.nmea`), nmeaSegment(spoofUnplaced, 0, 2, 40.5, 30.5));

    return dir;
}

test.use({ viewport: DESKTOP, viewerMap: "route-only", reducedMotion: "reduce" });

test("repairs a split drive, isolates an unplaced fake-dated clip, and updates the trip map", async ({ page }) => {
    const spoofYear = new Date().getUTCFullYear() + 2;
    const dir = writeSpoofedLibrary(spoofYear);

    await presetLocalStorage(page);
    await gotoApp(page, "en");
    await page.locator("#folder-input").setInputFiles(dir);
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(4, { timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.__everydashcam.state.recordingAnalysisProgress)).toBeNull();

    // Prompt and toggle appear once ingest settles.
    const toggle = page.locator("#gps-spoof-toggle");
    await expect(toggle).toBeVisible({ timeout: 10_000 });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    const repairButton = page.getByRole("button", { name: "Fix trips" });
    await expect(repairButton).toBeVisible();

    // Turning repair on via the prompt merges the split drive and moves the
    // unplaced fake-dated clip into the "Incorrect GPS data" bucket.
    await repairButton.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveAttribute("aria-busy", "false", { timeout: 15_000 });
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(2);

    const spoofedSection = page.locator("li.trip-group", { hasText: "Incorrect GPS data" });
    await expect(spoofedSection).toBeVisible();
    await expect(spoofedSection.locator("li.trip")).toHaveCount(1);
    await expect(spoofedSection).not.toContainText(String(spoofYear));

    // Trip map shows the spoofed-off note and renders the dotted gap join.
    await expect(page.locator("#trip-map-state")).toBeVisible();
    await expect(page.locator("#trip-map-spoof-note")).toBeVisible();
    await expect(page.locator("#trip-map-spoof-note")).toContainText("1 trip isn't shown on the map");
    await expect
        .poll(() =>
            page.evaluate(() => {
                const map = window.__everydashcam.state.tripMap;
                if (!map?.getLayer("trip-map-gaps-core")) return 0;
                return map.queryRenderedFeatures({ layers: ["trip-map-gaps-core"] }).length;
            }),
        )
        .toBeGreaterThan(0);

    // Opening the unplaced fake-dated trip hides the fake year in export mode and on the range ruler.
    await spoofedSection.locator("li.trip").first().click();
    await expect(page.locator(".range-ruler-label").first()).toBeVisible();
    await expect(page.locator(".range-ruler-label").first()).not.toContainText("|");
    await openExport(page, false);
    await expect(page.locator("#top-panel")).toBeVisible();
    await expect(page.locator("#top-panel-trip-name")).toContainText("Incorrect GPS data");
    await expect(page.locator("#top-panel-trip-name")).not.toContainText(String(spoofYear));
    await page.locator("#export-panel-close").click();

    // Turning repair off restores the original clocks and hides the spoof note.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(4);
    await expect(page.locator("#trip-map-spoof-note")).toBeHidden();
});

test("places a fake-named spoofed clip back into its drive and shows estimated metrics in the player", async ({
    page,
}) => {
    const spoofYear = new Date().getUTCFullYear() + 2;
    const dir = mkdtempSync(path.join(tmpdir(), "everydashcam-gps-spoof-placed-"));
    createdDirs.push(dir);
    const realBase = Date.UTC(2026, 9, 20, 10, 0, 0);
    const spoofMid = Date.UTC(spoofYear, 2, 8, 14, 0, 0);

    // Three sequential loop clips: clip 2 has a spoofed filename and GPS clock in
    // spoofYear, linked to clip 1 (000001) and clip 3 (000003) by file sequence.
    const c1 = "2026_1020_100000_000001F";
    writeFileSync(path.join(dir, `${c1}.MP4`), withMvhdCreationTime(VIDEO, new Date(realBase).toISOString()));
    writeFileSync(path.join(dir, `${c1}.nmea`), nmeaSegment(realBase, 0, 2));

    const c2 = `${spoofYear}_0308_140000_000002F`;
    writeFileSync(path.join(dir, `${c2}.MP4`), withMvhdCreationTime(VIDEO, new Date(spoofMid).toISOString()));
    writeFileSync(path.join(dir, `${c2}.nmea`), nmeaSegment(spoofMid, 0, 2, 40.5, 30.5));

    const c3 = "2026_1020_100008_000003F";
    writeFileSync(path.join(dir, `${c3}.MP4`), withMvhdCreationTime(VIDEO, new Date(realBase + 8_000).toISOString()));
    writeFileSync(path.join(dir, `${c3}.nmea`), nmeaSegment(realBase + 8_000, 120, 2));

    await presetLocalStorage(page);
    await gotoApp(page, "en");
    await page.locator("#folder-input").setInputFiles(dir);
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(2, { timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.__everydashcam.state.recordingAnalysisProgress)).toBeNull();

    const repairButton = page.getByRole("button", { name: "Fix trips" });
    await expect(repairButton).toBeVisible({ timeout: 10_000 });
    await repairButton.click();

    const toggle = page.locator("#gps-spoof-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveAttribute("aria-busy", "false", { timeout: 15_000 });
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(1);

    // Open the repaired trip, pause playback, expand its clip list, and check
    // the placed clip's struck-through fake clock + estimated time.
    const tripCard = page.locator("li.trip:not(.unindexed-note)").first();
    await tripCard.click();
    await expect(page.locator("#player-readout")).toBeVisible();
    await pausePlayback(page);
    await tripCard.locator(".trip-chevron").click();
    await expect(tripCard.locator(".file-spoof-time")).toHaveCount(1);
    await expect(tripCard.locator(".file-spoof-time__estimate")).toContainText("≈");

    // Clicking the placed middle clip seeks into the middle spoof span, showing
    // the estimated speed and approximate clock in the player readout.
    await tripCard.locator('[data-action="play-file"]').nth(1).click();
    await expect.poll(() => page.evaluate(() => window.__everydashcam.state.active?.frame)).toBe(1);
    await pausePlayback(page);
    await expect(page.locator("#player-readout")).toHaveClass(/is-gps-estimate/);
    await expect(page.locator("#readout-fix-label")).toHaveText("Wrong GPS, estimated");
    await expect(page.locator("#pm-time")).toContainText("≈");
    await expect(page.locator("#pm-speed")).toContainText("≈");
});

test("places a fake-named spoofed clip via real frame decoding through the frame-extract worker", async ({ page }) => {
    const spoofYear = new Date().getUTCFullYear() + 2;
    const dir = mkdtempSync(path.join(tmpdir(), "everydashcam-gps-spoof-picture-"));
    createdDirs.push(dir);
    const realBase = Date.UTC(2026, 9, 20, 10, 0, 0);
    const spoofStart = Date.UTC(spoofYear, 2, 8, 14, 0, 0);

    // No shared file sequence and no trailing fake clock on the normal clip:
    // the only way to link clip 2 after clip 1 is real frame continuity in the worker.
    const normal = "2026_1020_100000_F";
    writeFileSync(path.join(dir, `${normal}.MP4`), withMvhdCreationTime(VIDEO, new Date(realBase).toISOString()));
    writeFileSync(path.join(dir, `${normal}.nmea`), nmeaSegment(realBase, 0, 2));

    const spoofed = `${spoofYear}_0308_140000_F`;
    writeFileSync(path.join(dir, `${spoofed}.MP4`), withMvhdCreationTime(VIDEO, new Date(spoofStart).toISOString()));
    writeFileSync(path.join(dir, `${spoofed}.nmea`), nmeaSegment(spoofStart, 0, 2, 40.5, 30.5));

    await presetLocalStorage(page);
    await gotoApp(page, "en");
    await page.locator("#folder-input").setInputFiles(dir);
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(2, { timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => window.__everydashcam.state.recordingAnalysisProgress)).toBeNull();

    const repairButton = page.getByRole("button", { name: "Fix trips" });
    await expect(repairButton).toBeVisible({ timeout: 10_000 });
    await repairButton.click();

    const toggle = page.locator("#gps-spoof-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveAttribute("aria-busy", "false", { timeout: 15_000 });
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(1);
});
