# Healthcheck for the tts service (mounted into the container by compose.yaml).
# Synthesizes one word for real: /api/model-info kept answering 200 while every
# synthesis request failed, so checking that endpoint proved nothing.
# A file rather than an inline `python3 -c`: nerdctl compose joins a CMD-form
# healthcheck with spaces, which loses the quoting around multi-line code.
import json
import urllib.request

body = json.dumps({
    "text": "Okay.",
    "voice_mode": "predefined",
    "predefined_voice_id": "Emily.wav",
    "output_format": "wav",
    "split_text": False,
}).encode()
req = urllib.request.Request(
    "http://127.0.0.1:8004/tts",
    data=body,
    headers={"Content-Type": "application/json"},
)
# Any HTTP error raises; a 200 that is not a WAV fails the assert.
assert urllib.request.urlopen(req, timeout=25).read(4) == b"RIFF"
