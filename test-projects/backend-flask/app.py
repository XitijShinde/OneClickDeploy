import os

from flask import Flask, jsonify, request
from flask_cors import CORS

DB = os.getenv("DATABASE_URL")

app = Flask(__name__)

# The deployed frontend's address is set as an environment variable, so the
# allowed origin is never hardcoded.
CORS(app, origins=[os.getenv("FRONTEND_URL", "http://localhost:5173")])

NOTES = [{"id": 1, "text": "Notes are kept in memory for this demo."}]


@app.get("/")
def health():
    return jsonify({"ok": True, "service": "notes-api", "database": bool(DB)})


@app.get("/api/notes")
def list_notes():
    return jsonify(NOTES)


@app.post("/api/notes")
def add_note():
    text = (request.get_json(silent=True) or {}).get("text", "")
    note = {"id": len(NOTES) + 1, "text": str(text)[:200]}
    NOTES.append(note)
    return jsonify(note), 201


if __name__ == "__main__":
    # Only used when running locally. Render starts this with gunicorn instead.
    app.run(host="0.0.0.0", port=int(os.getenv("PORT", "5000")))
