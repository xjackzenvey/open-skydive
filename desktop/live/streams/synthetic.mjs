import { spawn } from 'node:child_process'
import { join } from 'node:path'

// Only the fixed script is passed on the command line. User text stays on stdin.
const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
  $voice = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1
  if ($voice -and $text -match '[\u3400-\u9fff]') { $s.SelectVoice($voice.VoiceInfo.Name) }
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $pcm = New-Object System.IO.MemoryStream
  $s.SetOutputToAudioStream($pcm, $format)
  $s.Speak($text)
  $pcm.WriteTo([Console]::OpenStandardOutput())
} finally { $s.Dispose() }
`

// Production input mode for Windows users who want to send a spoken command
// without opening a microphone. The audio stays in memory until transmission.
export function synthesize(
  text,
  signal,
  { platform = process.platform, systemRoot = process.env.SystemRoot, launch = spawn } = {},
) {
  if (platform !== 'win32' || text.length > 300) throw Error('模拟语音仅支持 Windows，最多 300 个字符')
  return new Promise((resolve, reject) => {
    const exe = join(systemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = launch(
      exe,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      {
        windowsHide: true,
        signal,
        timeout: 20000,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    )
    const chunks = []
    const fail = () => reject(Error('模拟语音生成失败，请检查 Windows 语音包或缩短指令'))
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.on('close', (code) => {
      const pcm = Buffer.concat(chunks)
      if (code !== 0 || !pcm.length || pcm.length > 32000 * 60) fail()
      else resolve(pcm)
    })
    child.stdin.end(Buffer.from(text).toString('base64'))
  })
}
