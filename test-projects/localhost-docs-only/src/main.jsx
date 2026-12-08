import { createRoot } from "react-dom/client";

const API_URL = import.meta.env.VITE_API_URL;

createRoot(document.getElementById("root")).render(<a href={`${API_URL}/api`}>API</a>);
