/* PCM capture worklet — forwards Float32 mic frames (~100 ms batches) to the
   main thread; resample + PCM16 quantize happens in app.js before the
   WebSocket send. Runs at the capture AudioContext's native rate. */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunks = [];
    this._len = 0;
    this._batch = 2400; // ~100 ms @ 24 kHz (50 ms @ 48 kHz — still fine)
  }

  process(inputs) {
    const ch = inputs && inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      this._chunks.push(new Float32Array(ch));
      this._len += ch.length;
      if (this._len >= this._batch) {
        const out = new Float32Array(this._len);
        let o = 0;
        for (const c of this._chunks) {
          out.set(c, o);
          o += c.length;
        }
        this._chunks = [];
        this._len = 0;
        this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}

registerProcessor("pcm-capture", PcmCaptureProcessor);
