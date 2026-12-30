from fastapi import FastAPI
from model.prediction import predict

app = FastAPI(title="Flower API")


@app.get("/")
def home():
    return {"ok": True}


@app.post("/predict")
def predict_flower(values: list[float]):
    return {"flower": predict(values)}
