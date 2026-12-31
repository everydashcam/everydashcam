import { readFile } from "node:fs/promises";

import { type Page, expect } from "@playwright/test";

import { loadTrip, openExport, SAMPLE_NOGPS, waitForMetadata } from "./_fixtures.js";

/** Exercise the assignment dialog and the actual GPX download in both editions. */
export async function verifyGpxReplacement(page: Page, sampleDir = SAMPLE_NOGPS): Promise<void> {
    await loadTrip(page, sampleDir);
    await waitForMetadata(page);
    const { start, recordingName } = await page.evaluate(() => {
        const trip = window.__everydashcam.state.trips[0]!;
        return {
            start: trip.timeline.segments[0]!.wallStart,
            recordingName: Object.values(trip.frames[0]!.channels)[0]!.file.name,
        };
    });
    const input = page.locator("#file-input");
    const modal = page.locator("#gpx-assignment-modal");
    const select = modal.getByRole("combobox");
    const apply = page.locator("#gpx-assignment-apply");
    const existingPoints = [10, 10.00005];
    const replacementPoints = [11, 11.00005, 11.0001];

    const gpx = (filename: string, points: readonly number[], longitude = 20) => {
        const track = points
            .map(
                (lat, i) =>
                    `<trkpt lat="${lat}" lon="${longitude}"><time>${new Date((start + i * 0.75) * 1000).toISOString()}</time></trkpt>`,
            )
            .join("");
        return {
            name: filename,
            mimeType: "application/gpx+xml",
            buffer: Buffer.from(`<gpx><trk><trkseg>${track}</trkseg></trk></gpx>`),
        };
    };
    const tripLatitudes = () =>
        page.evaluate(() => window.__everydashcam.state.trips[0]!.records.map((record) => record.lat));

    await input.setInputFiles(gpx("wrong-route.gpx", existingPoints));
    await expect(modal).toBeVisible();
    await select.selectOption({ index: 1 });
    await apply.click();
    await expect(modal).toBeHidden();
    await expect.poll(tripLatitudes).toEqual(existingPoints);
    await waitForMetadata(page);

    const gpsOffset = () => page.evaluate(() => window.__everydashcam.state.trips[0]!.gpsOffsetSec);
    await page.locator("#gps-sync-pill").click();
    const offsetInput = page.locator("#gps-sync-offset-input");
    await offsetInput.fill("0.5");
    await offsetInput.press("Enter");
    await page.locator("#gps-sync-close").click();
    await expect.poll(gpsOffset).toBe(0.5);
    await expect(page.locator("#gps-sync-pill")).toHaveClass(/is-shifted/);

    await input.setInputFiles(gpx("right-route.gpx", replacementPoints));
    await expect(modal).toBeVisible();
    const destination = select.locator("option").nth(1);
    await expect(destination, "a manually assigned track can be replaced").toBeEnabled();
    await expect(destination).toContainText("replace assigned GPX");
    await expect(destination).toContainText("time uncertain");
    await expect(select).toHaveValue("");
    await expect(apply).toBeDisabled();
    await select.selectOption({ index: 1 });
    await page.locator("#gpx-assignment-skip").click();
    await expect(modal).toBeHidden();
    await expect.poll(tripLatitudes).toEqual(existingPoints);
    await expect.poll(gpsOffset).toBe(0.5);

    await input.setInputFiles(gpx("no-fix.gpx", [0], 0));
    await expect(modal).toBeVisible();
    await expect(destination).toBeDisabled();
    await expect(apply).toBeDisabled();
    await page.locator("#gpx-assignment-skip").click();
    await expect(modal).toBeHidden();
    await expect.poll(tripLatitudes).toEqual(existingPoints);

    await input.setInputFiles(gpx("right-route.gpx", replacementPoints));
    await expect(modal).toBeVisible();
    await select.selectOption({ index: 1 });
    await expect(apply).toHaveText("Apply changes");
    await apply.click();
    await expect(modal).toBeHidden();
    await expect.poll(tripLatitudes).toEqual(replacementPoints);
    await waitForMetadata(page);
    await expect.poll(gpsOffset).toBe(0);
    await expect(page.locator("#gps-sync-pill")).not.toHaveClass(/is-shifted/);

    await openExport(page);
    await page.locator('.export-panel__seg-btn[data-mode="gpx"]').click();
    const download = page.waitForEvent("download");
    await page.locator("#export-panel-save-btn").click();
    const exported = await readFile((await (await download).path())!, "utf8");
    const exportedPoints = await page.evaluate((text) => {
        const document = new DOMParser().parseFromString(text, "application/xml");
        return Array.from(document.querySelectorAll("trkpt"), (point) => [
            Number(point.getAttribute("lat")),
            Date.parse(point.querySelector("time")!.textContent ?? "") / 1000,
        ]);
    }, exported);
    expect(exportedPoints).toEqual(replacementPoints.map((lat, i) => [lat, start + i * 0.75]));

    // The same-name sidecar hits the same time buckets as the manual GPX.
    // Its points are thinned away, but the parser attribution must protect it.
    await page.locator("#export-panel-close").click();
    const sidecarName = recordingName.replace(/\.mp4$/i, ".gpx");
    await input.setInputFiles([gpx(sidecarName, [12, 12.00005, 12.0001]), gpx("another-route.gpx", [13, 13.00005])]);
    await expect(modal).toBeVisible();
    const extractors = await page.evaluate(
        () => Object.values(window.__everydashcam.state.trips[0]!.frames[0]!.channels)[0]!.appliedExtractors,
    );
    expect(extractors).toContain("gpx");
    await expect.poll(tripLatitudes).toEqual(replacementPoints);
    await expect(destination).toBeDisabled();
    await expect(apply).toBeDisabled();
    await page.locator("#gpx-assignment-skip").click();
    await expect(modal).toBeHidden();
    await waitForMetadata(page);
}
