// Audio-thread entry point of the automatic playback level. Keep the leveler the
// only import: an AudioWorkletGlobalScope has neither DOM nor network.

import { Leveler } from "./leveler.js";

// TypeScript's DOM library does not describe the worklet scope.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
    readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

const CHANNELS = 2;

class LevelerProcessor extends AudioWorkletProcessor {
    private readonly leveler = new Leveler(sampleRate, CHANNELS);
    private silence: Float32Array[] = [];
    private isStopped = false;

    constructor() {
        super();
        this.port.onmessage = ({ data }) => {
            if (data === "stop") this.isStopped = true;
        };
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        // Disconnect alone leaves a processor returning true alive. Only a
        // retired node may stop permanently, never a gap between clips.
        if (this.isStopped) return false;
        const output = outputs[0]!;
        const frames = output[0]!.length;
        // An input without an active source arrives with no channels.
        let input = inputs[0]!;
        if (input.length < CHANNELS) {
            if (this.silence[0]?.length !== frames) {
                this.silence = new Array<Float32Array>(CHANNELS).fill(new Float32Array(frames));
            }
            input = this.silence;
        }
        this.leveler.process(input, output);
        return true;
    }
}

registerProcessor("everydashcam-leveler", LevelerProcessor);
