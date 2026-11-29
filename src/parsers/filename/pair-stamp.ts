import { RX_BLACKVUE } from "./_patterns.js";
import type { VendorFile } from "../types.js";
import type { FilenameTechnique } from "./types.js";

// Name stamp that every channel of one recording repeats exactly. Two channels
// whose stamps differ are different recordings even when they start inside one
// snap window, so groupTrips must not play them as one synchronized moment.
// Only families whose channels share the stamp to the second belong here: an
// INNOVV K3 pair can differ by a second in its names.

// BlackVue names F/R/I of one recording with one date and time. The mode letter
// stays out: a protected event copy carries the stamp of the loop clip it
// copies and still pairs with that loop clip's other channels.
const blackvuePairStamp: FilenameTechnique<string> = {
    id: "blackvue-pair-stamp",
    extract(file: VendorFile): string | null {
        const match = file.file.name.match(RX_BLACKVUE);
        return match ? `${match[1]}_${match[2]}` : null;
    },
};

export const FILENAME_PAIR_STAMP: readonly FilenameTechnique<string>[] = [blackvuePairStamp];
