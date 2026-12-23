import os

from flask import Flask, jsonify, request
from groq import Groq

app = Flask(__name__)


def groq_client():
    # Read when a message arrives, so the server can start before the key is set.
    return Groq(api_key=os.environ["GROQ_API_KEY"])


@app.get("/")
def home():
    return jsonify(status="ok", message="POST a message to /chat")


@app.post("/chat")
def chat():
    message = (request.get_json(silent=True) or {}).get("message", "")
    if not message:
        return jsonify(error="Send a message."), 400
    reply = groq_client().chat.completions.create(
        model="llama-3.1-8b-instant",
        messages=[{"role": "user", "content": message}],
    )
    return jsonify(reply=reply.choices[0].message.content)
