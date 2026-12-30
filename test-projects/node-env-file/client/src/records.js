export async function loadRecords() {
  const response = await fetch(`/record/`);
  return response.json();
}

export const removeRecord = (id) =>
  fetch(`/record/${id}`, { method: "DELETE" });
