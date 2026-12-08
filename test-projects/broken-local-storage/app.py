import sqlite3

from flask import Flask, jsonify

app = Flask(__name__)


def connection():
    return sqlite3.connect("notes.db")


@app.get("/api/notes")
def list_notes():
    rows = connection().execute("select id, text from notes").fetchall()
    return jsonify([{"id": row[0], "text": row[1]} for row in rows])
