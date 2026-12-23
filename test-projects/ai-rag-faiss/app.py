import os

from flask import Flask, jsonify, request
from langchain_community.vectorstores import FAISS
from langchain_openai import ChatOpenAI, OpenAIEmbeddings

app = Flask(__name__)
INDEX_DIR = os.path.join(os.path.dirname(__file__), "faiss_index")


def store():
    # Built once on a laptop with build_index.py and uploaded with the code.
    return FAISS.load_local(INDEX_DIR, OpenAIEmbeddings(), allow_dangerous_deserialization=True)


@app.get("/")
def home():
    return jsonify(status="ok")


@app.post("/ask")
def ask():
    question = (request.get_json(silent=True) or {}).get("question", "")
    docs = store().similarity_search(question, k=3)
    context = "\n".join(doc.page_content for doc in docs)
    answer = ChatOpenAI(model="gpt-4o-mini").invoke(f"Answer from this context:\n{context}\n\nQuestion: {question}")
    return jsonify(answer=answer.content)
