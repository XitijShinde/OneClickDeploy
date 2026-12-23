import os
import sqlite3

from flask import Flask, jsonify

app = Flask(__name__)
DB_PATH = os.path.join(os.path.dirname(__file__), "data.db")


@app.get("/")
def home():
    return jsonify(status="ok")


@app.get("/users")
def users():
    with sqlite3.connect(DB_PATH) as db:
        rows = db.execute("SELECT id, name FROM users").fetchall()
    return jsonify([{"id": row[0], "name": row[1]} for row in rows])
