import { RX_70MAI, RX_70MAI_PREFIX_MODE, RX_BLACKVUE, RX_VUEROID, RX_VUEROID_PATH_MODE } from "./_patterns.js";
import type { VendorFile } from "../types.js";
import type { FilenameTechnique } from "./types.js";

// Whether a clip is an incident the camera recorded while parked. Its
// RecordingMode stays "event", so event filters find it; trip grouping reads
// this flag to keep it in the parking session instead of the drive before it.

// BlackVue I: Parking Impact in the file-naming table.
const blackvueParkingImpact: FilenameTechnique<boolean> = {
    id: "blackvue-parking-impact",
    extract(file: VendorFile): boolean | null {
        const match = file.file.name.match(RX_BLACKVUE);
        return match?.[3]?.toUpperCase() === "I" ? true : null;
    },
};

// 70mai PA: a g-sensor or motion capture that fired while parked (the A810
// files these under Parking/).
const mai70ParkedCapture: FilenameTechnique<boolean> = {
    id: "70mai-parked-capture",
    extract(file: VendorFile): boolean | null {
        if (!RX_70MAI.test(file.file.name)) return null;
        return file.file.name.match(RX_70MAI_PREFIX_MODE)?.[1]?.toUpperCase() === "PA" ? true : null;
    },
};

// Vueroid pevent/: the documented card folder for parked-impact recordings.
const vueroidParkedImpact: FilenameTechnique<boolean> = {
    id: "vueroid-parked-impact",
    extract(file: VendorFile): boolean | null {
        if (!RX_VUEROID.test(file.file.name)) return null;
        return file.relativePath.match(RX_VUEROID_PATH_MODE)?.[1]?.toLowerCase() === "pevent" ? true : null;
    },
};

export const FILENAME_PARKED_INCIDENT: readonly FilenameTechnique<boolean>[] = [
    blackvueParkingImpact,
    mai70ParkedCapture,
    vueroidParkedImpact,
];
