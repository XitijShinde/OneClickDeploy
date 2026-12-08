// Old address: http://localhost:4000/api
export async function api() {
  const response = await fetch("http://localhost:5000/api/items");
  return response.json();
}
