from fastapi import FastAPI
from transformers import pipeline

app = FastAPI()
classifier = pipeline("sentiment-analysis")


@app.get("/")
def home():
    return {"status": "ok"}


@app.get("/mood")
def mood(text: str):
    return classifier(text)[0]
