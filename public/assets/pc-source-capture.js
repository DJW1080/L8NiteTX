// Interleave 160 ms of 48 kHz stereo PCM. The node's output stays silent.
class PCSourceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(7680 * 2);
    this.used = 0;
    this.port.onmessage = ({ data }) => {
      this.version = data;
      this.used = 0;
    };
  }

  process(inputs) {
    const [left, right = left] = inputs[0];
    if (left && this.version) {
      for (let i = 0; i < left.length; i++) {
        this.frame[this.used++] = Math.round(Math.max(-1, Math.min(1, left[i])) * 32767);
        this.frame[this.used++] = Math.round(Math.max(-1, Math.min(1, right[i])) * 32767);
        if (this.used === this.frame.length) {
          const pcm = this.frame.buffer;
          this.port.postMessage({ version: this.version, pcm }, [pcm]);
          this.frame = new Int16Array(7680 * 2);
          this.used = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pc-source-capture', PCSourceCapture);
