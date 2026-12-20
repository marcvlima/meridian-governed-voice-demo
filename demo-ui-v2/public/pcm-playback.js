/* PCM playback worklet — continuous jitter-buffered speaker output.
   The main thread posts Float32Array chunks (mono, at the AudioContext's
   sample rate); the processor drains one FIFO into the output stream so
   back-to-back chunks render with zero gap regardless of JS-side scheduling
   jitter. After an underrun it re-buffers ~100 ms before resuming. */
class PcmPlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._queue = [];
    this._queued = 0;          // samples buffered across the whole queue
    this._offset = 0;          // read offset inside queue[0]
    this._starved = false;     // ran dry mid-render → re-buffer before resuming
    this._speaking = false;
    this._idleBlocks = 0;
    this._prebuffer = 2400;    // ~100 ms @ 24 kHz
    this._maxBuffer = 24000 * 5; // 5 s safety cap — drop oldest beyond it
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d === "clear") {
        this._queue = [];
        this._queued = 0;
        this._offset = 0;
        this._starved = false;
        this._setSpeaking(false);
      } else if (d instanceof Float32Array && d.length) {
        this._queue.push(d);
        this._queued += d.length;
        while (this._queued > this._maxBuffer) {
          const head = this._queue.shift();
          this._queued -= head.length - this._offset;
          this._offset = 0;
        }
      }
    };
  }

  _setSpeaking(s) {
    if (s !== this._speaking) {
      this._speaking = s;
      this.port.postMessage({ type: "speaking", value: s });
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    let wrote = 0;
    if (!this._starved || this._queued >= this._prebuffer) {
      this._starved = false;
      while (wrote < out.length && this._queue.length) {
        const head = this._queue[0];
        const n = Math.min(out.length - wrote, head.length - this._offset);
        out.set(head.subarray(this._offset, this._offset + n), wrote);
        this._offset += n;
        wrote += n;
        this._queued -= n;
        if (this._offset >= head.length) {
          this._queue.shift();
          this._offset = 0;
        }
      }
      if (!this._queue.length) this._starved = true;
    }
    if (wrote < out.length) out.fill(0, wrote);
    if (wrote > 0) {
      this._idleBlocks = 0;
      this._setSpeaking(true);
    } else if (++this._idleBlocks >= 30) {
      // ~160 ms of silence before declaring idle — micro-underruns between
      // streamed chunks don't flap the speaking indicator.
      this._setSpeaking(false);
    }
    return true;
  }
}

registerProcessor("pcm-playback", PcmPlaybackProcessor);
