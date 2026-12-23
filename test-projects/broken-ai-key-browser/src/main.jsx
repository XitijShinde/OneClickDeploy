import React from "react";
import { createRoot } from "react-dom/client";
import { ask } from "./chat.js";

function App() {
  const [reply, setReply] = React.useState("");
  return <button onClick={async () => setReply(await ask("Hello"))}>{reply || "Say hello"}</button>;
}

createRoot(document.getElementById("root")).render(<App />);
