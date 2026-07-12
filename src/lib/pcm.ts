// PCM 工具（M4 流式听写）：解码后的音频重采样到 16kHz 单声道 Int16，供实时识别接口。
// 纯函数，与 WebAudio 解耦（content script 里 decodeAudioData 产出 Float32 通道数组后交给这里）。

export const TARGET_SAMPLE_RATE = 16000

/**
 * 多声道 Float32 → 16kHz 单声道 Int16（线性插值重采样 + 声道平均 + 限幅）。
 * 转写场景对音质不敏感，线性插值足够。
 */
export function toPcm16kMono(channels: Float32Array[], inputRate: number): Int16Array {
  if (!channels.length || !channels[0].length) return new Int16Array(0)
  const inLen = channels[0].length
  const outLen = Math.floor((inLen * TARGET_SAMPLE_RATE) / inputRate)
  const out = new Int16Array(outLen)
  const ratio = inputRate / TARGET_SAMPLE_RATE
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio
    const i0 = Math.floor(pos)
    const i1 = Math.min(i0 + 1, inLen - 1)
    const frac = pos - i0
    let sample = 0
    for (const ch of channels) {
      sample += ch[i0] + (ch[i1] - ch[i0]) * frac
    }
    sample /= channels.length
    // 限幅到 [-1,1] 再量化
    if (sample > 1) sample = 1
    else if (sample < -1) sample = -1
    out[i] = Math.round(sample * 0x7fff)
  }
  return out
}

/** Int16Array → 定长二进制分片（字节），最后一片可短 */
export function* pcmChunks(pcm: Int16Array, samplesPerChunk: number): Generator<Uint8Array> {
  for (let i = 0; i < pcm.length; i += samplesPerChunk) {
    const slice = pcm.subarray(i, Math.min(i + samplesPerChunk, pcm.length))
    yield new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)
  }
}
