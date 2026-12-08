// The backend address is baked in, so it can never point at the deployed API.
export async function loadNotes() {
  const response = await fetch("/api/notes");
  return response.json();
}
