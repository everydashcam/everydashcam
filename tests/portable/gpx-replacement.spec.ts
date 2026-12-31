import { presetLocalStorage } from "../e2e/_fixtures.js";
import { verifyGpxReplacement } from "../e2e/_gpx-replacement.js";
import { openPortable, test } from "./_fixtures.js";

test("replaces a manually assigned GPX on a file origin", async ({ page }, info) => {
    await presetLocalStorage(page);
    await openPortable(page, info.outputPath("gpx-replacement"));
    await verifyGpxReplacement(page);
});
