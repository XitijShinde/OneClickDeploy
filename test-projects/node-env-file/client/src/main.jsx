import { createRoot } from "react-dom/client";
import { loadRecords } from "./records.js";

loadRecords().then(console.log);
createRoot(document.getElementById("root")).render(<h1>Records</h1>);
