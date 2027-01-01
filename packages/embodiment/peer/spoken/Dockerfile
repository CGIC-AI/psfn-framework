# The engine and the voice that say the spoken line. Nothing of it ships: only the sound and its cues do.
FROM python:3.12-slim
RUN pip install --no-cache-dir "piper-tts[alignment]==1.9.3" numpy
# The voice of Piper that was trained from scratch on LJ Speech, as it was on 31 December 2026.
ARG VOICES=https://huggingface.co/rhasspy/piper-voices/resolve/8d2c956a41f53fda9e69322732b123196795ab29/en/en_US/ljspeech/high/en_US-ljspeech-high.onnx
ADD --checksum=sha256:5d4f08ba6a2a48c44592eed3ce56bf85e9de3dd4e20df90541ae68a8310c029a ${VOICES} /voice/voice.onnx
ADD ${VOICES}.json /voice/voice.onnx.json
COPY speak.py /speak.py
ENTRYPOINT ["python", "-I", "/speak.py"]
