import axios from "axios";

const API_URL = "http://localhost:5000/api";
const analyticsId = import.meta.env.VITE_ANALYTICS_ID;

export async function getNotes() {
  const res = await axios.get(`${API_URL}/notes`, { headers: { "x-analytics": analyticsId } });
  return res.data;
}

export async function getNote(id) {
  const res = await axios.get(`${API_URL}/notes/${id}`);
  return res.data;
}

export async function addNote(text) {
  const res = await axios.post(`${API_URL}/notes`, { text });
  return res.data;
}
