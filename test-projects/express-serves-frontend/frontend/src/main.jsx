import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

fetch("/api/products").then((response) => response.json()).then(console.log);

createRoot(document.getElementById("root")).render(<BrowserRouter><h1>Shop</h1></BrowserRouter>);
