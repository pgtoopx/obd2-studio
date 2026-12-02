FROM python:3.12-slim

WORKDIR /app

COPY . /app

RUN mkdir -p /app/data /app/logs

ENV PYTHONUNBUFFERED=1 \
    OBD_WEB_PORT=8080 \
    OBD_DB_PATH=/app/data/obd_studio.db \
    OBD_LOGS_DIR=/app/logs

EXPOSE 8080

CMD ["python", "server.py"]
