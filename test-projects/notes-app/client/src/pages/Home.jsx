import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { getNotes, addNote } from "../api";
import { backupPath } from "../utils/backup";

export default function Home() {
  const [notes, setNotes] = useState([]);
  const [text, setText] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    getNotes().then(setNotes).catch(() => setError("Could not reach the server."));
  }, []);

  async function handleAdd(e) {
    e.preventDefault();
    if (!text.trim()) return;
    const note = await addNote(text);
    setNotes([note, ...notes]);
    setText("");
  }

  return (
    <main style={{ padding: 16 }}>
      <form onSubmit={handleAdd}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Write a note" />
        <button>Add</button>
      </form>
      {error && <p style={{ color: "crimson" }}>{error}</p>}
      <ul>
        {notes.map((n) => (
          <li key={n.id}>
            <Link to={`/notes/${n.id}`}>{n.text}</Link>
          </li>
        ))}
      </ul>
      <small>Backups go to {backupPath("notes.json")}</small>
    </main>
  );
}
