import { DESKTOP, gotoApp, presetLocalStorage, test } from "./_fixtures.js";
import { verifyGpxReplacement } from "./_gpx-replacement.js";

test.use({ viewerMap: "route-only" });

test("replaces a manually assigned GPX without reimporting the recording", async ({ page }) => {
    await presetLocalStorage(page, { lang: "en" });
    await page.setViewportSize(DESKTOP);
    await gotoApp(page);
    await verifyGpxReplacement(page);
});
