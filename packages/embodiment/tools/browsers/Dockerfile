# Playwright's own image with a loudspeaker that nobody hears: without any, Firefox never starts the clock of its sound.
FROM mcr.microsoft.com/playwright:v1.61.1-noble
RUN apt-get update && apt-get install -y --no-install-recommends pulseaudio && rm -rf /var/lib/apt/lists/*
COPY start.sh /usr/local/bin/start.sh
# No graphics card of the machine is used, so that every machine draws alike.
ENV HOME=/tmp TMPDIR=/tmp XDG_RUNTIME_DIR=/tmp/runtime LIBGL_ALWAYS_SOFTWARE=1
ENTRYPOINT ["sh", "/usr/local/bin/start.sh"]
