import os

import google.generativeai as genai
import streamlit as st

st.title("Ask Gemini")
question = st.text_input("Your question")

if question:
    genai.configure(api_key=os.environ.get("GEMINI_API_KEY"))
    model = genai.GenerativeModel("gemini-1.5-flash")
    st.write(model.generate_content(question).text)
