import pandas as pd
import pickle
from sklearn.linear_model import LinearRegression

data = pd.read_csv('hiring.csv')
model = LinearRegression().fit(data[['experience']], data['salary'])
pickle.dump(model, open('model.pkl', 'wb'))
