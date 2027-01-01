let audio: AudioContext | undefined

// 只在本机的完成操作成功后播放短促提示，浏览器禁止音频时不影响任务保存。
export function playDone(volume: number, kind = 0) {
  if (!volume || typeof AudioContext==='undefined') return
  try {
    audio ??= new AudioContext()
    if(audio.state==='suspended') void audio.resume().catch(()=>{})
    const now=audio.currentTime
    const tone=audio.createOscillator(), gain=audio.createGain()
    const [start, end, length] = [[950, 1320, .14], [1320, 1980, .18], [660, 880, .24]][kind] ?? [950, 1320, .14]
    tone.frequency.setValueAtTime(start, now)
    tone.frequency.exponentialRampToValueAtTime(end, now + .045)
    gain.gain.setValueAtTime(0,now)
    gain.gain.linearRampToValueAtTime(.0012*volume,now+.004)
    gain.gain.exponentialRampToValueAtTime(.0001,now + length)
    tone.connect(gain).connect(audio.destination)
    tone.start(now)
    tone.stop(now + length + .01)
  } catch { /* 无音频输出设备时保持静默。 */ }
}
