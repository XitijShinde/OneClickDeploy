import os

import joblib
from fastapi import FastAPI
from pydantic import BaseModel

# Loaded from next to this file, so it works wherever the app runs.
MODEL_PATH = os.path.join(os.path.dirname(__file__), "model.pkl")
model = joblib.load(MODEL_PATH)
SPECIES = ["setosa", "versicolor", "virginica"]

app = FastAPI()


class Flower(BaseModel):
    sepal_length: float
    sepal_width: float
    petal_length: float
    petal_width: float


@app.get("/")
def home():
    return {"status": "ok", "message": "POST a flower to /predict"}


@app.post("/predict")
def predict(flower: Flower):
    row = [[flower.sepal_length, flower.sepal_width, flower.petal_length, flower.petal_width]]
    return {"species": SPECIES[int(model.predict(row)[0])]}
