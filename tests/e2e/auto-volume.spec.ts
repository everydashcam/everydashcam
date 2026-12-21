import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseAudioSource } from "./_cameras.js";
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
import {
    DESKTOP,
    MOBILE,
    expect,
    gotoApp,
    loadTrip,
    openTripWithRecording,
    pausePlayback,
    presetLocalStorage,
    test,
} from "./_fixtures.js";

const ENABLED = { "everydashcam:auto-volume": "1" };

function toneFile(name: string, level: "quiet" | "loud") {
    const file = level === "quiet" ? "20260101_120000.mp4" : "20260101_120008.mp4";
    return { name, mimeType: "video/mp4", buffer: readFileSync(join(QUIET_THEN_LOUD, file)) };
}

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

test("a new trip does not inherit attenuation from a loud trip", async ({ page }) => {
    await presetLocalStorage(page, { preferences: ENABLED });
    await gotoApp(page);
    const quiet = "20260102_120000.mp4";
    const loud = "20260101_120008.mp4";
    await page.locator("#file-input").setInputFiles([toneFile(loud, "loud"), toneFile(quiet, "quiet")]);
    await expect(page.locator("li.trip:not(.unindexed-note)")).toHaveCount(2);
    await openTripWithRecording(page, loud);
    await pausePlayback(page);
    await play(page);
    await expect.poll(() => latestPeak(page)).toBeGreaterThan(0.1);
    await expect.poll(() => latestPeak(page), "the loud recording settles").toBeLessThan(0.2);
    await openTripWithRecording(page, quiet);
    await pausePlayback(page);
    await expect.poll(() => audioState(page)).toBe("suspended");
    await play(page);
    await page.waitForFunction(() => window.__everydashcam.dom.player.currentTime > 0.6);
    const peak = await latestPeak(page);
    expect(peak, "the quiet recording starts at its own level").toBeGreaterThan(0.015);
    expect(peak).toBeLessThan(0.04);
    expect(await audioContexts(page)).toBe(1);
});

test("switching audio to a second camera routes it through the same context", async ({ page }) => {
    await presetLocalStorage(page, { preferences: ENABLED });
    await gotoApp(page);
    const front = "NO20260101-120000-000001F.MP4";
    await page
        .locator("#file-input")
        .setInputFiles([toneFile(front, "quiet"), toneFile("NO20260101-120000-000001B.MP4", "loud")]);
    await page.locator("#missing-70mai-gps-dismiss").click();
    await openTripWithRecording(page, front);
    await pausePlayback(page);
    await play(page);
    await expect.poll(() => latestPeak(page)).toBeGreaterThan(0.01);
    expect(await latestPeak(page), "the quiet front camera is heard").toBeLessThan(0.1);
    await chooseAudioSource(page, "rear");
    await expect.poll(() => latestPeak(page), "the louder rear camera is heard").toBeGreaterThan(0.1);
    await expect(page.locator(".video-tile.active video:not(.preload-slot)")).toHaveJSProperty("muted", true);
    await chooseAudioSource(page, "front");
    await expect.poll(() => latestPeak(page)).toBeLessThan(0.05);
    expect(await latestPeak(page), "the front camera is audible again").toBeGreaterThan(0);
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

test("the volume badge keeps the mute control and keyboard toggle usable", async ({ page }) => {
    await presetLocalStorage(page);
    await gotoApp(page);
    await loadTrip(page, QUIET_THEN_LOUD);
    await pausePlayback(page);
    const mute = page.locator("#player-mute");
    const toggle = page.locator("#player-volume-popover [data-auto-volume-toggle]");
    await mute.focus();
    await page.keyboard.press("Tab");
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Space");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#player-play")).toHaveAttribute("data-paused", "true");
    await expect(mute.locator("#auto-volume-status")).toBeVisible();
    await expect(mute).toHaveAccessibleDescription("Automatic volume is on");
    await page.keyboard.press("Enter");
    await expect(mute.locator("#auto-volume-status")).toBeHidden();
    await expect(mute).not.toHaveAttribute("aria-description");
    await page.mouse.move(700, 200);
    await page.locator("#player-play").focus();
    await expect(page.locator("#player-volume-popover")).toBeHidden();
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
        await expect(page.locator("#toast-container")).toContainText("Automatic volume is off.");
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
        await expect(page.locator("#toast-container")).toContainText("Automatic volume is off.");
        await expect(page.locator("#player-volume-popover [data-auto-volume-toggle]")).toHaveAttribute(
            "aria-pressed",
            "false",
        );
        expect(await page.evaluate(() => window.__everydashcam.dom.player.volume)).toBe(1);
    });
});
