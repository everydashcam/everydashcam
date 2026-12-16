// Audio-thread entry point of the automatic playback level. Keep the leveler the
// only import: an AudioWorkletGlobalScope has neither DOM nor network.

import { Leveler } from "./leveler.js";

// TypeScript's DOM library does not describe the worklet scope.
declare const sampleRate: number;
declare class AudioWorkletProcessor {}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

const CHANNELS = 2;

class LevelerProcessor extends AudioWorkletProcessor {
    private readonly leveler = new Leveler(sampleRate, CHANNELS);
    private silence = new Float32Array(0);

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const output = outputs[0]!;
        const frames = output[0]!.length;
        // An input without an active source arrives with no channels.
        let input = inputs[0]!;
        if (input.length < CHANNELS) {
            if (this.silence.length !== frames) this.silence = new Float32Array(frames);
            input = new Array<Float32Array>(CHANNELS).fill(this.silence);
        }
        this.leveler.process(input, output);
        return true;
    }
}

registerProcessor("everydashcam-leveler", LevelerProcessor);
