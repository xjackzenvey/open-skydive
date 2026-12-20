"""Requires dashscope 2.1.7, PyAudio, Pillow and python-dotenv."""

import base64
import io
import os
import time
from getpass import getpass
from pathlib import Path
from threading import Event

import pyaudio
from dotenv import load_dotenv
from dashscope.audio.qwen_omni import MultiModality, OmniRealtimeCallback, OmniRealtimeConversation
from PIL import ImageGrab


class Live(OmniRealtimeCallback):
    def __init__(self, speaker):
        self.speaker = speaker
        self.stopped = Event()

    def on_close(self, close_status_code, close_msg):
        self.stopped.set()

    def on_event(self, event):
        kind = event["type"]
        if kind == "error":
            print("Qwen 错误", event.get("error", {}).get("message", "请求失败"))
            self.stopped.set()
        elif kind == "response.audio.delta":
            self.speaker.write(base64.b64decode(event["delta"]))
        elif kind == "conversation.item.input_audio_transcription.completed":
            print("我", event["transcript"])
        elif kind == "response.audio_transcript.done":
            print("小云", event["transcript"])


def screen_frame():
    image = ImageGrab.grab().convert("RGB")
    image.thumbnail((1280, 720))
    jpeg = io.BytesIO()
    image.save(jpeg, "JPEG", quality=80)
    return base64.b64encode(jpeg.getvalue()).decode("ascii")


def main():
    load_dotenv(Path(__file__).resolve().parents[1] / ".env")
    key = os.getenv("DASHSCOPE_API_KEY") or getpass("DASHSCOPE_API_KEY（输入隐藏）: ").strip()
    if not key:
        return
    input("按回车开始向千问发送主屏画面和麦克风音频，Ctrl+C 退出。")
    audio = pyaudio.PyAudio()
    connected = False
    try:
        speaker = audio.open(format=pyaudio.paInt16, channels=1, rate=24000, output=True)
        callback = Live(speaker)
        conv = OmniRealtimeConversation(
            model="qwen3.8-omni-flash-realtime",
            url="wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime",
            api_key=key,
            callback=callback,
        )
        conv.connect()
        connected = True
        conv.update_session(
            output_modalities=[MultiModality.AUDIO, MultiModality.TEXT],
            voice="Tina",
            instructions="你是桌面助手小云。根据最新屏幕画面和用户语音简短回答。你只能观察，无法操作电脑。",
        )
        mic = audio.open(format=pyaudio.paInt16, channels=1, rate=16000, input=True)
        next_frame = 0
        while not callback.stopped.is_set():
            pcm = mic.read(1600, exception_on_overflow=False)
            conv.append_audio(base64.b64encode(pcm).decode("ascii"))
            if time.monotonic() >= next_frame:
                conv.append_video(screen_frame())
                next_frame = time.monotonic() + 1
    except KeyboardInterrupt:
        pass
    finally:
        try:
            if connected:
                conv.close()
        finally:
            audio.terminate()


if __name__ == "__main__":
    main()
