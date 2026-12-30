import numpy as np


def predict(values):
    return "setosa" if float(np.mean(values)) < 3 else "virginica"
