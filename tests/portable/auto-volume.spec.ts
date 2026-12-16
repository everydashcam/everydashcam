import { QUIET_THEN_LOUD, audioContexts, installAudioProbe, play } from "../e2e/_auto-volume.js";
import { expect } from "@playwright/test";
import { loadTrip, pausePlayback, presetLocalStorage } from "../e2e/_fixtures.js";
import { openPortable, test } from "./_fixtures.js";

test("a file URL hides automatic volume and keeps native sound", async ({ page }, info) => {
    await installAudioProbe(page);
    await presetLocalStorage(page, {
        preferences: { "everydashcam:auto-volume": "1", "everydashcam:volume": "0.4" },
    });
    await openPortable(page, info.outputPath("auto-volume"));
    await loadTrip(page, QUIET_THEN_LOUD);
    await pausePlayback(page);
    await play(page);
    await page.locator("#player-mute").hover();
    await expect(page.locator("#player-volume")).toBeVisible();
    await expect(page.locator("#player-volume-popover [data-auto-volume-toggle]")).toBeHidden();
    await expect(page.locator("#auto-volume-status")).toBeHidden();
    expect(await audioContexts(page)).toBe(0);
    expect(await page.evaluate(() => window.__everydashcam.dom.player.volume)).toBeCloseTo(0.4);
});
