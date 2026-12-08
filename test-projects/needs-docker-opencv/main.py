import cv2
import pytesseract
from fastapi import FastAPI

api = FastAPI()


@api.get("/")
def health():
    return {"ok": True, "opencv": cv2.__version__}


@api.post("/read-text")
def read_text(path: str):
    image = cv2.imread(path)
    return {"text": pytesseract.image_to_string(image)}
