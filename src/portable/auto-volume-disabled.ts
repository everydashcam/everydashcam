// Portable builds replace ui/auto-volume.ts at this boundary: Chromium loads an
// audio worklet on a file: page only from a data: URL, which the portable
// script-src keeps out. Sound plays natively and the switch stays hidden.
import type * as AutoVolume from "../ui/auto-volume.js";

export const initAutoVolume: typeof AutoVolume.initAutoVolume = () => {};
export const resetAutoVolumeForTrip: typeof AutoVolume.resetAutoVolumeForTrip = () => {};
export const isAutoVolumeSupported: typeof AutoVolume.isAutoVolumeSupported = () => false;
export const isAutoVolumeEnabled: typeof AutoVolume.isAutoVolumeEnabled = () => false;
export const isAutoVolumeActive: typeof AutoVolume.isAutoVolumeActive = () => false;
export const setAutoVolumeEnabled: typeof AutoVolume.setAutoVolumeEnabled = () => {};
export const subscribeAutoVolume: typeof AutoVolume.subscribeAutoVolume = () => () => {};
export const routeElementAudio: typeof AutoVolume.routeElementAudio = (v, level) => {
    v.volume = level;
};
