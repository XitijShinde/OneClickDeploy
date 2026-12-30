import numpy as np
from flask import Flask, jsonify, request
import pickle

app = Flask(__name__)
model = pickle.load(open('model.pkl', 'rb'))


@app.route('/predict', methods=['POST'])
def predict():
    values = np.array([list(request.get_json().values())])
    return jsonify(float(model.predict(values)[0]))


if __name__ == "__main__":
    app.run(debug=True)
