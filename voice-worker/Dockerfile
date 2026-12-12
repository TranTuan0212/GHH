FROM python:3.11-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    bzip2 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY voice_engine.py server.py download_models.py ./
COPY models/ ./models/

RUN mkdir -p /app/data/voiceprints

ENV VOICE_WORKER_HOST=0.0.0.0
ENV VOICE_WORKER_PORT=4010
ENV VOICE_ASR_THREADS=2
ENV VOICE_MAX_WORKERS=6

EXPOSE 4010
CMD ["python", "server.py"]
