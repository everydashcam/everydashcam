import {
    QUIET_THEN_LOUD,
    audioContexts,
    audioState,
    checkAutoVolume,
    failFirstProcessor,
    highestPeak,
    installAudioProbe,
    latestPeak,
    play,
    toggleAutoVolume,
} from "./_auto-volume.js";
import { DESKTOP, MOBILE, expect, gotoApp, loadTrip, pausePlayback, presetLocalStorage, test } from "./_fixtures.js";

const ENABLED = { "everydashcam:auto-volume": "1" };

test.use({ viewerMap: "route-only" });

test.beforeEach(async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    await installAudioProbe(page);
});

test("evens out a quiet and a loud clip without clipping", async ({ page }) => {
    await presetLocalStorage(page);
    await gotoApp(page);
    await checkAutoVolume(page);
});

test("enabling automatic volume mid-clip respects a low volume from the first sample", async ({ page }) => {
    await presetLocalStorage(page, { preferences: { "everydashcam:volume": "0.05" } });
    await gotoApp(page);
    await loadTrip(page, QUIET_THEN_LOUD);
    await pausePlayback(page);
    await page.evaluate(() => {
        window.__everydashcam.dom.player.currentTime = 7.4;
    });
    await play(page);
    await page.waitForFunction(() => {
        const { state, dom } = window.__everydashcam;
        return state.active?.frame === 1 && dom.player.currentTime > 0.5;
    });
    await toggleAutoVolume(page);
    await expect.poll(() => highestPeak(page), "audio reaches the output").toBeGreaterThan(0.005);
    // The analyser retains the initial transient even after the volume settles.
    expect(await highestPeak(page)).toBeLessThanOrEqual(0.05);
});

test("a stored choice applies on the next visit, and turning it off restores the recorded level", async ({ page }) => {
    await presetLocalStorage(page, { preferences: ENABLED });
    await gotoApp(page);
    await loadTrip(page, QUIET_THEN_LOUD);
    await pausePlayback(page);
    await play(page);
    await expect(page.locator("#auto-volume-status")).toBeVisible();
    await expect.poll(() => latestPeak(page), "the quiet clip is boosted").toBeGreaterThan(0.04);

    await toggleAutoVolume(page);
    await expect(page.locator("#auto-volume-status")).toBeHidden();
    await expect.poll(() => latestPeak(page)).toBeLessThan(0.03);
    expect(await latestPeak(page), "sound keeps playing").toBeGreaterThan(0.01);
});

test("pauses save audio work and playback resumes with or without leveling @webkit-ui", async ({ page }) => {
    await presetLocalStorage(page);
    await gotoApp(page);
    await loadTrip(page, QUIET_THEN_LOUD);
    await pausePlayback(page);
    await toggleAutoVolume(page);
    await expect.poll(() => audioState(page)).toBe("suspended");
    await play(page);
    await expect.poll(() => latestPeak(page), "resumed with leveling").toBeGreaterThan(0.03);
    await pausePlayback(page);
    await expect.poll(() => audioState(page)).toBe("suspended");
    await toggleAutoVolume(page);
    await play(page);
    await expect.poll(() => audioState(page)).toBe("running");
    await expect.poll(() => latestPeak(page), "resumed in bypass").toBeGreaterThan(0.01);
    expect(await latestPeak(page)).toBeLessThan(0.03);
    // Simulate an interruption while an adopted element is playing in bypass.
    await page.evaluate(() => window.__audioProbe.context!.suspend());
    await expect.poll(() => audioState(page)).toBe("running");
    await pausePlayback(page);
    await expect.poll(() => audioState(page)).toBe("suspended");
    expect(await audioContexts(page)).toBe(1);
});

test("the user's volume and mute still apply", async ({ page }) => {
    await presetLocalStorage(page, { preferences: { ...ENABLED, "everydashcam:volume": "0.25" } });
    await gotoApp(page);
    await loadTrip(page, QUIET_THEN_LOUD);
    await pausePlayback(page);
    await play(page);
    await page.waitForTimeout(4000);
    const peak = await latestPeak(page);
    expect(peak, "a quarter of the boosted level").toBeGreaterThan(0.008);
    expect(peak).toBeLessThan(0.04);
    await page.locator("#player-mute").click();
    await expect.poll(() => latestPeak(page), "mute is silent").toBe(0);
    await expect.poll(() => audioState(page)).toBe("suspended");
    await page.locator("#player-mute").click();
    await expect.poll(() => latestPeak(page), "unmute wakes the audio context").toBeGreaterThan(0.005);
});

test("hovering the status text opens the volume popover", async ({ page }) => {
    await presetLocalStorage(page);
    await gotoApp(page);
    await loadTrip(page, QUIET_THEN_LOUD);
    await toggleAutoVolume(page);
    const popover = page.locator("#player-volume-popover");
    await page.mouse.move(700, 200);
    await expect(popover).toBeHidden();

    const status = page.locator("#auto-volume-status");
    await expect(status).toHaveText("Volume level is auto-adjusting");
    await status.hover();
    await expect(popover).toBeVisible();
    // The pointer has time to cross the bar and stay on the popover.
    await page.locator("#player-volume").hover();
    await page.waitForTimeout(900);
    await expect(popover).toBeVisible();
    await page.mouse.move(700, 200);
    await expect(popover).toBeHidden();
});

test("the phone overflow menu carries the switch", async ({ page }) => {
    await page.setViewportSize(MOBILE);
    await presetLocalStorage(page);
    await gotoApp(page);
    await loadTrip(page, QUIET_THEN_LOUD);
    await page.locator("#player-overflow").click();
    const toggle = page.locator("#player-overflow-menu [data-auto-volume-toggle]");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => audioContexts(page)).toBe(1);
});

test.describe("audio worklet failures", () => {
    test.use({ tolerateConsole: [/auto-volume/] });

    test("a processor failure bypasses the leveler and a retry restores it @webkit-ui", async ({ page }) => {
        await failFirstProcessor(page);
        await presetLocalStorage(page);
        await gotoApp(page);
        await loadTrip(page, QUIET_THEN_LOUD);
        await pausePlayback(page);
        await toggleAutoVolume(page);
        await expect(page.locator("#auto-volume-status")).toBeVisible();
        await play(page);
        await expect(page.locator("#toast-container")).toContainText("Couldn't turn on automatic volume");
        await expect(page.locator("#auto-volume-status")).toBeHidden();
        await expect.poll(() => latestPeak(page), "the original sound continues").toBeGreaterThan(0.01);
        await toggleAutoVolume(page);
        await expect(page.locator("#auto-volume-status")).toBeVisible();
        await expect.poll(() => latestPeak(page), "a new processor boosts quiet audio").toBeGreaterThan(0.04);
        expect(await audioContexts(page)).toBe(1);
    });

    test("a failed start keeps native sound and says so", async ({ page }) => {
        // Playwright does not intercept worklet module requests.
        await page.addInitScript(() => {
            AudioWorklet.prototype.addModule = () => Promise.reject(new Error("module unavailable"));
        });
        await presetLocalStorage(page);
        await gotoApp(page);
        await loadTrip(page, QUIET_THEN_LOUD);
        await toggleAutoVolume(page);
        await expect(page.locator("#toast-container")).toContainText("Couldn't turn on automatic volume");
        await expect(page.locator("#player-volume-popover [data-auto-volume-toggle]")).toHaveAttribute(
            "aria-pressed",
            "false",
        );
        expect(await page.evaluate(() => window.__everydashcam.dom.player.volume)).toBe(1);
    });
});
