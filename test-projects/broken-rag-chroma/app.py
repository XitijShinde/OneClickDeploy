import chromadb
from flask import Flask, jsonify, request
from sentence_transformers import SentenceTransformer

app = Flask(__name__)
client = chromadb.PersistentClient(path="./chroma_db")
notes = client.get_or_create_collection("notes")
embedder = SentenceTransformer("all-MiniLM-L6-v2")


@app.post("/notes")
def add_note():
    text = request.get_json()["text"]
    notes.add(ids=[str(notes.count())], documents=[text], embeddings=[embedder.encode(text).tolist()])
    return jsonify(saved=True)


@app.get("/search")
def search():
    query = request.args.get("q", "")
    found = notes.query(query_embeddings=[embedder.encode(query).tolist()], n_results=3)
    return jsonify(found["documents"])
